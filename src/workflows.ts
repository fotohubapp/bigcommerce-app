/**
 * Orchestration layer: BigCommerce catalog -> commerce-bridge jobs -> drafts.
 *
 * Every workflow follows the same shape:
 *   1. resolve the target products (explicit ids or a filter query),
 *   2. build rich per-item context (see product-context.ts),
 *   3. preflight the cost and gate on the credit balance,
 *   4. chunk into <=500-item jobs (the bridge contract cap),
 *   5. persist a JobRecord per chunk so progress survives a restart,
 *   6. return a JobHandle with poll / onProgress / retryFailed / cancel /
 *      waitForCompletion / collectDrafts.
 *
 * Nothing here writes to a product — results land in the draft store and wait
 * for merchant approval.
 */

import { BigCommerceClient } from "./bc-client";
import {
  CommerceBridgeClient,
  MAX_ITEMS_PER_JOB,
  stableIdempotencyKey,
} from "./bridge-client";
import { DraftStore } from "./draft-store";
import { ProductContextBuilder } from "./product-context";
import {
  BCProduct,
  CreateJobResponse,
  DEFAULT_IMAGE_MODEL,
  DraftRecord,
  EstimateResponse,
  IMAGE_MODELS,
  InsufficientCreditsError,
  JobItem,
  JobItemInput,
  JobKind,
  JobOptions,
  JobRecord,
  JobState,
  ProductContext,
  ProductQuery,
} from "./types";

/** Job kinds that need an existing product photo as their input. */
const IMAGE_INPUT_KINDS = new Set<JobKind>([
  "image_edit",
  "bg_remove",
  "bg_replace",
  "upscale",
  "recolor",
]);

const TERMINAL_STATUSES = new Set([
  "completed",
  "completed_with_errors",
  "failed",
  "cancelled",
]);

/** Products fetched per catalog round-trip when resolving a filter. */
const RESOLVE_PAGE_SIZE = 250;
/** Hard cap on how many products one workflow call may touch. */
export const MAX_PRODUCTS_PER_WORKFLOW = 5000;

export interface JobHandle {
  jobId: string;
  kind: JobKind;
  estimatedCredits: number;
  totalItems: number;
  /** Fetch the current job state once. */
  poll(): Promise<JobState>;
  /**
   * Poll until the job reaches a terminal state, invoking the callback on
   * every state change. Resolves with the final state.
   */
  onProgress(
    callback: (state: JobState) => void,
    options?: { intervalMs?: number; timeoutMs?: number }
  ): Promise<JobState>;
  /** Poll to completion without a per-change callback. */
  waitForCompletion(options?: {
    intervalMs?: number;
    timeoutMs?: number;
  }): Promise<JobState>;
  /** Requeue failed items only. */
  retryFailed(): Promise<{ requeued: number }>;
  cancel(): Promise<void>;
  /** All job items (paged through automatically). */
  items(status?: JobItem["status"]): Promise<JobItem[]>;
  /** Store every completed item as a pending draft for merchant review. */
  collectDrafts(): Promise<DraftRecord[]>;
}

/** Result of a multi-chunk batch submission. */
export interface BatchHandle {
  batchId: string;
  kind: JobKind;
  handles: JobHandle[];
  totalItems: number;
  estimatedCredits: number;
  /** Aggregate state across every chunk. */
  poll(): Promise<{
    status: JobState["status"];
    total_items: number;
    done_items: number;
    failed_items: number;
    spent_credits: number;
    chunks: Array<JobState | null>;
  }>;
  retryFailed(): Promise<{ requeued: number }>;
  cancel(): Promise<void>;
  collectDrafts(): Promise<DraftRecord[]>;
}

/** Persistence hook so job records survive process restarts. */
export interface JobRecordStore {
  listJobs(): JobRecord[];
  saveJob(record: JobRecord): void;
  updateJob(jobId: string, patch: Partial<JobRecord>): void;
  getJob(jobId: string): JobRecord | undefined;
}

export interface WorkflowConfig {
  bc: BigCommerceClient;
  bridge: CommerceBridgeClient;
  /** Bridge connection id for this store. */
  connectionId: string;
  drafts?: DraftStore;
  /** Persist job records (dashboard, resume-after-restart). */
  jobStore?: JobRecordStore;
  /** Store currency for the copywriter context. */
  currency?: string;
  logger?: (level: "debug" | "warn" | "error", message: string, meta?: unknown) => void;
}

export interface CommonJobOptions extends JobOptions {
  model?: string;
  presetSlug?: string;
  /** Override the auto-picked source image per product id. */
  sourceImageUrls?: Record<number, string>;
  idempotencyKey?: string;
  /** Skip the preflight estimate (not recommended). */
  skipPreflight?: boolean;
  /** Discriminator so a deliberate repeat is not deduped by idempotency. */
  idempotencySalt?: string;
  /** Attribution when a scheduler created the job. */
  scheduleId?: string;
  /** Max items per bridge job. Defaults to the contract cap (500). */
  chunkSize?: number;
}

export type ImageJobOptions = CommonJobOptions;
export type DescriptionJobOptions = CommonJobOptions;

/** Either an explicit id list or a catalog filter. */
export interface ProductSelector {
  productIds?: number[];
  filter?: ProductQuery;
  /** Cap when resolving a filter. Default 1000. */
  cap?: number;
}

export interface PreflightResult {
  estimate: EstimateResponse;
  message: string;
  /** Credits per item as quoted by the bridge. */
  creditsPerItem: number;
}

export class Workflows {
  private readonly bc: BigCommerceClient;
  private readonly bridge: CommerceBridgeClient;
  private readonly connectionId: string;
  private readonly drafts: DraftStore;
  private readonly jobStore: JobRecordStore | undefined;
  private readonly currency: string | undefined;
  private readonly logger: WorkflowConfig["logger"];
  /** Cached category/brand lookups — one catalog fetch per process, not per job. */
  private contextBuilder: ProductContextBuilder | null = null;
  private contextBuilderAt = 0;

  constructor(config: WorkflowConfig) {
    this.bc = config.bc;
    this.bridge = config.bridge;
    this.connectionId = config.connectionId;
    this.drafts = config.drafts ?? new DraftStore({ bc: config.bc });
    this.jobStore = config.jobStore;
    this.currency = config.currency;
    this.logger = config.logger;
  }

  /* ---------------------------------------------------------------- */
  /* Context building                                                  */
  /* ---------------------------------------------------------------- */

  /** Category paths + brand names, cached for 10 minutes. */
  private async getContextBuilder(): Promise<ProductContextBuilder> {
    const fresh = Date.now() - this.contextBuilderAt < 10 * 60 * 1000;
    if (this.contextBuilder && fresh) return this.contextBuilder;
    try {
      const [{ byId }, brands] = await Promise.all([
        this.bc.getCategoryTree(),
        this.bc.getBrands().catch(() => []),
      ]);
      this.contextBuilder = ProductContextBuilder.fromCatalog(byId, brands, {
        ...(this.currency ? { currency: this.currency } : {}),
      });
    } catch (err) {
      // Degrade gracefully: context without resolved names still works.
      this.log("warn", "could not load category/brand names for context", {
        error: err instanceof Error ? err.message : String(err),
      });
      this.contextBuilder = new ProductContextBuilder(
        this.currency ? { currency: this.currency } : {}
      );
    }
    this.contextBuilderAt = Date.now();
    return this.contextBuilder;
  }

  private buildItem(
    product: BCProduct,
    context: ProductContext,
    options: { needsSourceImage: boolean; sourceImageUrls?: Record<number, string> }
  ): JobItemInput {
    let sourceImageUrl: string | undefined;
    if (options.needsSourceImage) {
      sourceImageUrl =
        options.sourceImageUrls?.[product.id] ??
        ProductContextBuilder.pickSourceImage(product);
    }
    return {
      external_id: String(product.id),
      ...(product.sku ? { sku: product.sku } : {}),
      ...(sourceImageUrl ? { source_image_url: sourceImageUrl } : {}),
      product_context: context,
    };
  }

  /* ---------------------------------------------------------------- */
  /* Product resolution                                               */
  /* ---------------------------------------------------------------- */

  /** Resolve a selector into products, with the fields the workflows need. */
  async resolveProducts(selector: ProductSelector): Promise<BCProduct[]> {
    const cap = Math.min(MAX_PRODUCTS_PER_WORKFLOW, Math.max(1, selector.cap ?? 1000));

    if (selector.productIds && selector.productIds.length > 0) {
      const ids = [...new Set(selector.productIds)].slice(0, cap);
      const products = await this.bc.getProductsByIds(ids);
      if (products.length === 0) throw new Error("None of the selected products exist");
      return products;
    }

    if (!selector.filter) throw new Error("No products selected");
    const products: BCProduct[] = [];
    for await (const product of this.bc.iterateProducts(
      { ...selector.filter, limit: RESOLVE_PAGE_SIZE },
      { maxItems: cap }
    )) {
      products.push(product);
    }
    if (products.length === 0) throw new Error("No products match the current filters");
    return products;
  }

  /* ---------------------------------------------------------------- */
  /* Cost preflight                                                    */
  /* ---------------------------------------------------------------- */

  /**
   * Estimate a job before submission. Throws InsufficientCreditsError with a
   * clear message when the balance cannot cover it.
   */
  async preflight(
    kind: JobKind,
    numItems: number,
    options: JobOptions = {},
    model?: string
  ): Promise<PreflightResult> {
    const estimate = await this.bridge.estimate({
      kind,
      ...(model ? { model } : {}),
      num_items: numItems,
      options,
    });
    const numImages = options.num_images ?? 1;
    const message = `${numItems} products x ${numImages} images = ${estimate.total_credits} credits (you have ${estimate.available_credits})`;
    if (!estimate.sufficient) {
      throw new InsufficientCreditsError(
        estimate.total_credits,
        estimate.available_credits,
        estimate
      );
    }
    return { estimate, message, creditsPerItem: estimate.credits_per_item };
  }

  /** Local cost projection when the bridge estimate is unavailable. */
  static projectCredits(
    kind: JobKind,
    numItems: number,
    options: { model?: string; num_images?: number } = {}
  ): number {
    const model = IMAGE_MODELS.find((m) => m.id === (options.model ?? DEFAULT_IMAGE_MODEL));
    const perImage = model?.creditsPerImage ?? 2;
    if (kind === "description" || kind === "alt_text") return numItems * 1;
    const images = Math.max(1, Math.min(4, options.num_images ?? 1));
    const multiplier = kind === "complete_listing" ? images + 1 : images;
    return Math.round(numItems * perImage * multiplier * 10) / 10;
  }

  /* ---------------------------------------------------------------- */
  /* Core submission                                                   */
  /* ---------------------------------------------------------------- */

  /**
   * Shared path for every workflow: resolve -> context -> preflight -> chunk ->
   * submit -> persist. Returns a BatchHandle (one JobHandle per chunk).
   */
  private async submit(
    kind: JobKind,
    selector: ProductSelector,
    options: CommonJobOptions
  ): Promise<BatchHandle> {
    const {
      model,
      presetSlug,
      sourceImageUrls,
      idempotencyKey,
      idempotencySalt,
      skipPreflight,
      scheduleId,
      chunkSize,
      ...jobOptions
    } = options;

    const effectiveModel =
      kind === "description" || kind === "alt_text"
        ? undefined
        : (model ?? DEFAULT_IMAGE_MODEL);
    if (effectiveModel && !IMAGE_MODELS.some((m) => m.id === effectiveModel)) {
      throw new Error(`Unknown model: ${effectiveModel}`);
    }

    const products = await this.resolveProducts(selector);
    const builder = await this.getContextBuilder();
    const needsSourceImage = IMAGE_INPUT_KINDS.has(kind);

    const items: JobItemInput[] = [];
    const skipped: number[] = [];
    for (const product of products) {
      const item = this.buildItem(product, builder.build(product), {
        needsSourceImage,
        ...(sourceImageUrls ? { sourceImageUrls } : {}),
      });
      // An edit/upscale job without a source photo would fail on the bridge.
      if (needsSourceImage && !item.source_image_url) {
        skipped.push(product.id);
        continue;
      }
      items.push(item);
    }
    if (items.length === 0) {
      throw new Error(
        needsSourceImage
          ? "None of the selected products have a photo to work from"
          : "No products selected"
      );
    }
    if (skipped.length > 0) {
      this.log("warn", "skipped products without a source image", {
        count: skipped.length,
      });
    }

    if (!skipPreflight) {
      await this.preflight(kind, items.length, jobOptions, effectiveModel);
    }

    const size = Math.min(MAX_ITEMS_PER_JOB, Math.max(1, chunkSize ?? MAX_ITEMS_PER_JOB));
    const chunks: JobItemInput[][] = [];
    for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));

    const batchId = `batch_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const handles: JobHandle[] = [];
    let estimatedCredits = 0;

    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index];
      if (!chunk) continue;
      const key =
        chunks.length === 1 && idempotencyKey
          ? idempotencyKey
          : stableIdempotencyKey({
              connectionId: this.connectionId,
              kind,
              ...(effectiveModel ? { model: effectiveModel } : {}),
              ...(presetSlug ? { presetSlug } : {}),
              options: jobOptions,
              externalIds: chunk.map((i) => i.external_id),
              ...(idempotencySalt ? { salt: idempotencySalt } : {}),
            });

      const created = await this.bridge.createJob({
        connection_id: this.connectionId,
        kind,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(presetSlug ? { preset_slug: presetSlug } : {}),
        options: jobOptions,
        items: chunk,
        idempotency_key: key,
      });

      estimatedCredits += created.estimated_credits ?? 0;
      const productIds = chunk.map((i) => Number(i.external_id));
      this.persistRecord({
        jobId: created.job_id,
        kind,
        createdAt: new Date().toISOString(),
        productIds,
        estimatedCredits: created.estimated_credits,
        totalItems: chunk.length,
        lastStatus: created.status,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(presetSlug ? { presetSlug } : {}),
        options: jobOptions,
        idempotencyKey: key,
        batchId,
        chunkIndex: index,
        chunkCount: chunks.length,
        ...(scheduleId ? { scheduleId } : {}),
      });
      handles.push(this.makeHandle(created, kind, chunk.length));
    }

    return this.makeBatchHandle(batchId, kind, handles, items.length, estimatedCredits);
  }

  /* ---------------------------------------------------------------- */
  /* Public workflows                                                  */
  /* ---------------------------------------------------------------- */

  /** Generate brand-new product photos from the product context. */
  async bulkImages(
    selector: ProductSelector,
    options: ImageJobOptions = {}
  ): Promise<BatchHandle> {
    return this.submit("image_generate", selector, options);
  }

  /** Background removal on the existing product photo. */
  async bulkBackgroundRemoval(
    selector: ProductSelector,
    options: ImageJobOptions = {}
  ): Promise<BatchHandle> {
    return this.submit("bg_remove", selector, options);
  }

  /** Replace the background with a preset scene. */
  async bulkBackgroundReplace(
    selector: ProductSelector,
    options: ImageJobOptions = {}
  ): Promise<BatchHandle> {
    return this.submit("bg_replace", selector, options);
  }

  /** Upscale the existing product photos. */
  async bulkUpscale(
    selector: ProductSelector,
    options: ImageJobOptions = {}
  ): Promise<BatchHandle> {
    return this.submit("upscale", selector, options);
  }

  /** Recolor a product/target object in the existing photo. */
  async bulkRecolor(
    selector: ProductSelector,
    options: ImageJobOptions = {}
  ): Promise<BatchHandle> {
    return this.submit("recolor", selector, options);
  }

  /** Edit the existing photo with a free-form instruction/preset. */
  async bulkImageEdit(
    selector: ProductSelector,
    options: ImageJobOptions = {}
  ): Promise<BatchHandle> {
    return this.submit("image_edit", selector, options);
  }

  /** Generate descriptions / SEO copy in bulk. */
  async bulkDescriptions(
    selector: ProductSelector,
    options: DescriptionJobOptions = {}
  ): Promise<BatchHandle> {
    return this.submit("description", selector, options);
  }

  /** Generate alt text for accessibility + image SEO. */
  async bulkAltText(
    selector: ProductSelector,
    options: DescriptionJobOptions = {}
  ): Promise<BatchHandle> {
    return this.submit("alt_text", selector, options);
  }

  /** Complete listing: images + full copy in one job. */
  async completeListing(
    selector: ProductSelector,
    options: ImageJobOptions = {}
  ): Promise<BatchHandle> {
    return this.submit("complete_listing", selector, options);
  }

  /** Generic entry point used by the REST layer. */
  async runJob(
    kind: JobKind,
    selector: ProductSelector,
    options: CommonJobOptions = {}
  ): Promise<BatchHandle> {
    return this.submit(kind, selector, options);
  }

  /* ---------------------------------------------------------------- */
  /* Resume / rehydrate                                               */
  /* ---------------------------------------------------------------- */

  /** Rehydrate a handle for a previously submitted job (survives restarts). */
  handleForJob(jobId: string, kind: JobKind, estimatedCredits = 0): JobHandle {
    const record = this.jobStore?.getJob(jobId);
    return this.makeHandle(
      {
        job_id: jobId,
        status: record?.lastStatus === "unknown" ? "queued" : (record?.lastStatus ?? "queued"),
        total_items: record?.totalItems ?? 0,
        estimated_credits: record?.estimatedCredits ?? estimatedCredits,
      },
      kind,
      record?.totalItems ?? 0
    );
  }

  /** Rehydrate every chunk of a batch. */
  batchForId(batchId: string): BatchHandle | null {
    const records = (this.jobStore?.listJobs() ?? []).filter((r) => r.batchId === batchId);
    if (records.length === 0) return null;
    const sorted = [...records].sort((a, b) => (a.chunkIndex ?? 0) - (b.chunkIndex ?? 0));
    const first = sorted[0];
    if (!first) return null;
    const handles = sorted.map((r) =>
      this.makeHandle(
        {
          job_id: r.jobId,
          status: r.lastStatus === "unknown" ? "queued" : (r.lastStatus ?? "queued"),
          total_items: r.totalItems ?? 0,
          estimated_credits: r.estimatedCredits ?? 0,
        },
        r.kind,
        r.totalItems ?? 0
      )
    );
    return this.makeBatchHandle(
      batchId,
      first.kind,
      handles,
      sorted.reduce((sum, r) => sum + (r.totalItems ?? 0), 0),
      sorted.reduce((sum, r) => sum + (r.estimatedCredits ?? 0), 0)
    );
  }

  /**
   * Resume after a restart: refresh every non-terminal persisted job and
   * collect drafts for any that finished while the process was down.
   */
  async resumePendingJobs(
    options: { collectDrafts?: boolean; limit?: number } = {}
  ): Promise<
    Array<{ job_id: string; status: string; collected?: number; error?: string }>
  > {
    const records = (this.jobStore?.listJobs() ?? [])
      .filter((r) => !TERMINAL_STATUSES.has(r.lastStatus ?? "") || !r.draftsCollected)
      .slice(0, options.limit ?? 25);
    const out: Array<{
      job_id: string;
      status: string;
      collected?: number;
      error?: string;
    }> = [];

    for (const record of records) {
      try {
        const state = await this.bridge.getJob(record.jobId);
        this.jobStore?.updateJob(record.jobId, {
          lastStatus: state.status,
          doneItems: state.done_items,
          failedItems: state.failed_items,
          spentCredits: state.spent_credits,
          updatedAt: new Date().toISOString(),
        });
        const entry: { job_id: string; status: string; collected?: number } = {
          job_id: record.jobId,
          status: state.status,
        };
        if (
          (options.collectDrafts ?? true) &&
          TERMINAL_STATUSES.has(state.status) &&
          !record.draftsCollected
        ) {
          const drafts = await this.collectDraftsForJob(record.jobId, record.kind);
          entry.collected = drafts.length;
          this.jobStore?.updateJob(record.jobId, { draftsCollected: true });
        }
        out.push(entry);
      } catch (err) {
        out.push({
          job_id: record.jobId,
          status: "error",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return out;
  }

  /** Collect completed items of a job into pending drafts (idempotent). */
  async collectDraftsForJob(jobId: string, kind: JobKind): Promise<DraftRecord[]> {
    const items = await this.bridge.getAllJobItems(jobId);
    const collected: DraftRecord[] = [];
    for (const item of items) {
      if (item.status !== "completed" || !item.result) continue;
      const hasContent =
        (item.result.image_urls && item.result.image_urls.length > 0) ||
        Boolean(item.result.text);
      if (!hasContent) continue;
      try {
        collected.push(await this.drafts.createDraftFromItem(jobId, kind, item));
      } catch (err) {
        this.log("warn", "could not store draft for item", {
          item: item.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return collected;
  }

  /* ---------------------------------------------------------------- */
  /* Internals                                                         */
  /* ---------------------------------------------------------------- */

  private persistRecord(record: JobRecord): void {
    try {
      this.jobStore?.saveJob(record);
    } catch (err) {
      this.log("warn", "could not persist job record", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private makeHandle(
    created: CreateJobResponse,
    kind: JobKind,
    totalItems: number
  ): JobHandle {
    const bridge = this.bridge;
    const jobStore = this.jobStore;
    const jobId = created.job_id;
    const self = this;

    const syncRecord = (state: JobState): void => {
      try {
        jobStore?.updateJob(jobId, {
          lastStatus: state.status,
          doneItems: state.done_items,
          failedItems: state.failed_items,
          spentCredits: state.spent_credits,
          updatedAt: new Date().toISOString(),
        });
      } catch {
        /* persistence is best effort */
      }
    };

    const handle: JobHandle = {
      jobId,
      kind,
      estimatedCredits: created.estimated_credits ?? 0,
      totalItems: created.total_items ?? totalItems,

      async poll() {
        const state = await bridge.getJob(jobId);
        syncRecord(state);
        return state;
      },

      async onProgress(callback, options = {}) {
        const intervalMs = options.intervalMs ?? 3000;
        const timeoutMs = options.timeoutMs ?? 60 * 60 * 1000;
        const deadline = Date.now() + timeoutMs;
        let lastSerialized = "";
        for (;;) {
          const state = await bridge.getJob(jobId);
          syncRecord(state);
          const serialized = JSON.stringify(state);
          if (serialized !== lastSerialized) {
            lastSerialized = serialized;
            callback(state);
          }
          if (TERMINAL_STATUSES.has(state.status)) return state;
          if (Date.now() > deadline) {
            throw new Error(`Job ${jobId} timed out after ${timeoutMs}ms`);
          }
          await new Promise((resolve) => setTimeout(resolve, intervalMs));
        }
      },

      waitForCompletion(options = {}) {
        return handle.onProgress(() => undefined, options);
      },

      retryFailed: () => bridge.retryFailed(jobId),

      cancel: async () => {
        await bridge.cancelJob(jobId);
        jobStore?.updateJob(jobId, { lastStatus: "cancelled" });
      },

      items: (status) =>
        status ? bridge.getAllJobItems(jobId, 100, status) : bridge.getAllJobItems(jobId),

      async collectDrafts() {
        const drafts = await self.collectDraftsForJob(jobId, kind);
        jobStore?.updateJob(jobId, { draftsCollected: true });
        return drafts;
      },
    };
    return handle;
  }

  private makeBatchHandle(
    batchId: string,
    kind: JobKind,
    handles: JobHandle[],
    totalItems: number,
    estimatedCredits: number
  ): BatchHandle {
    const bridge = this.bridge;
    return {
      batchId,
      kind,
      handles,
      totalItems,
      estimatedCredits,

      async poll() {
        const states = await bridge.getJobs(handles.map((h) => h.jobId));
        const aggregate = {
          total_items: 0,
          done_items: 0,
          failed_items: 0,
          spent_credits: 0,
        };
        for (const state of states) {
          if (!state) continue;
          aggregate.total_items += state.total_items ?? 0;
          aggregate.done_items += state.done_items ?? 0;
          aggregate.failed_items += state.failed_items ?? 0;
          aggregate.spent_credits += state.spent_credits ?? 0;
        }
        return {
          status: aggregateStatus(states),
          ...aggregate,
          total_items: aggregate.total_items || totalItems,
          chunks: states,
        };
      },

      async retryFailed() {
        let requeued = 0;
        for (const handle of handles) {
          const res = await handle.retryFailed().catch(() => ({ requeued: 0 }));
          requeued += res.requeued;
        }
        return { requeued };
      },

      async cancel() {
        for (const handle of handles) {
          await handle.cancel().catch(() => undefined);
        }
      },

      async collectDrafts() {
        const all: DraftRecord[] = [];
        for (const handle of handles) all.push(...(await handle.collectDrafts()));
        return all;
      },
    };
  }

  private log(
    level: "debug" | "warn" | "error",
    message: string,
    meta?: unknown
  ): void {
    if (this.logger) this.logger(level, message, meta);
  }
}

/** Worst-case rollup of chunk statuses. */
function aggregateStatus(states: Array<JobState | null>): JobState["status"] {
  const present = states.filter((s): s is JobState => Boolean(s));
  if (present.length === 0) return "queued";
  if (present.some((s) => s.status === "processing")) return "processing";
  if (present.some((s) => s.status === "queued")) return "processing";
  if (present.some((s) => s.status === "awaiting_credits")) return "awaiting_credits";
  if (present.every((s) => s.status === "cancelled")) return "cancelled";
  if (present.every((s) => s.status === "failed")) return "failed";
  if (present.some((s) => s.status === "failed" || s.status === "completed_with_errors")) {
    return "completed_with_errors";
  }
  return "completed";
}
