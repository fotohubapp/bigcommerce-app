/**
 * Draft-first write-back store.
 *
 * Source of truth: BigCommerce product metafields (namespace "fotohub", key
 * "draft_{bridge_item_id}"). That keeps drafts with the product, survives a
 * server rebuild and needs no external database.
 *
 * Fast listing: a local JSON index mirrors the metafields so the review UI can
 * paginate/filter/count without one API call per product. The index is a cache
 * — `reindex()` rebuilds it from BigCommerce at any time, and every read path
 * still verifies against the metafield before writing.
 *
 * Approve is transactional: mark `applying` -> write to BigCommerce -> mark
 * `approved`. If the write throws mid-way the draft is left as `apply_failed`
 * with the partial result recorded and the created images rolled back, so a
 * retry never doubles up images.
 *
 * Nothing here touches a live product except approveDraft/bulkApprove.
 */

import { randomUUID } from "crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { BigCommerceClient, FOTOHUB_NAMESPACE } from "./bc-client";
import { WriteBack } from "./writeback";
import {
  BCMetafield,
  BigCommerceApiError,
  BulkApproveOutcome,
  DraftIndexEntry,
  DraftListPage,
  DraftListQuery,
  DraftRecord,
  DraftRef,
  DraftStatus,
  ItemResult,
  JobItem,
  JobKind,
  WriteBackFailedError,
  WriteBackOptions,
  WriteBackResult,
} from "./types";

const DRAFT_KEY_PREFIX = "draft_";
const INDEX_MAGIC = "fhbc-draft-index-1";
const LOCK_STALE_MS = 30_000;
const DEFAULT_RETENTION_DAYS = 30;
const ALL_STATUSES: DraftStatus[] = [
  "pending",
  "approved",
  "rejected",
  "applying",
  "apply_failed",
];

export interface ApplyResult {
  product_id: number;
  applied_images: number;
  applied_fields: string[];
  /** Full write-back detail (metafields, variants, warnings). */
  detail?: WriteBackResult;
}

interface IndexFile {
  magic: string;
  updated_at: string;
  entries: DraftIndexEntry[];
}

/**
 * Cross-process advisory lock via an exclusive lock file. Stale locks (older
 * than LOCK_STALE_MS) are broken so a crashed process cannot wedge the index.
 */
class FileLock {
  private readonly lockPath: string;
  private token: string | null = null;

  constructor(targetPath: string) {
    this.lockPath = `${targetPath}.lock`;
  }

  async acquire(timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const token = randomUUID();
    for (;;) {
      try {
        mkdirSync(dirname(this.lockPath), { recursive: true });
        // "wx" fails when the file already exists — that is the mutex.
        writeFileSync(this.lockPath, `${token}\n${Date.now()}`, { flag: "wx", mode: 0o600 });
        this.token = token;
        return;
      } catch {
        if (this.breakIfStale()) continue;
        if (Date.now() > deadline) {
          throw new Error(`Timed out waiting for draft index lock (${this.lockPath})`);
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
  }

  private breakIfStale(): boolean {
    try {
      const raw = readFileSync(this.lockPath, "utf8");
      const stamp = Number(raw.split("\n")[1] ?? "0");
      if (!Number.isFinite(stamp) || Date.now() - stamp > LOCK_STALE_MS) {
        rmSync(this.lockPath, { force: true });
        return true;
      }
    } catch {
      // The lock vanished between the failed create and this read — retry.
      return true;
    }
    return false;
  }

  release(): void {
    if (!this.token) return;
    try {
      const raw = readFileSync(this.lockPath, "utf8");
      if (raw.split("\n")[0] === this.token) rmSync(this.lockPath, { force: true });
    } catch {
      /* already gone */
    }
    this.token = null;
  }
}

/** JSON-file index with atomic writes and a file lock. */
export class DraftIndex {
  private readonly path: string;
  private cache: IndexFile | null = null;

  constructor(dataDir: string = join(process.cwd(), ".fotohub")) {
    this.path = join(dataDir, "drafts-index.json");
  }

  private load(): IndexFile {
    if (this.cache) return this.cache;
    if (!existsSync(this.path)) {
      this.cache = { magic: INDEX_MAGIC, updated_at: new Date().toISOString(), entries: [] };
      return this.cache;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as IndexFile;
      if (parsed.magic !== INDEX_MAGIC || !Array.isArray(parsed.entries)) {
        throw new Error("bad index");
      }
      this.cache = parsed;
    } catch {
      // Corrupt index is not fatal — the metafields are the source of truth.
      this.cache = { magic: INDEX_MAGIC, updated_at: new Date().toISOString(), entries: [] };
    }
    return this.cache;
  }

  /** Read-only snapshot. */
  entries(): DraftIndexEntry[] {
    return [...this.load().entries];
  }

  /** Mutate under lock, then persist atomically (write temp + rename). */
  async mutate(
    fn: (entries: DraftIndexEntry[]) => DraftIndexEntry[] | void
  ): Promise<DraftIndexEntry[]> {
    const lock = new FileLock(this.path);
    await lock.acquire();
    try {
      // Re-read from disk inside the lock so concurrent writers compose.
      this.cache = null;
      const file = this.load();
      const next = fn(file.entries) ?? file.entries;
      const payload: IndexFile = {
        magic: INDEX_MAGIC,
        updated_at: new Date().toISOString(),
        entries: next,
      };
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
      renameSync(tmp, this.path);
      this.cache = payload;
      return next;
    } finally {
      lock.release();
    }
  }

  /** Insert or replace by (product_id, item_id) — dedupe on bridge item id. */
  async upsert(entry: DraftIndexEntry): Promise<void> {
    await this.mutate((entries) => {
      const index = entries.findIndex(
        (e) => e.item_id === entry.item_id && e.product_id === entry.product_id
      );
      if (index >= 0) entries[index] = { ...entries[index], ...entry };
      else entries.push(entry);
      return entries;
    });
  }

  async remove(productId: number, itemId: string): Promise<void> {
    await this.mutate((entries) =>
      entries.filter((e) => !(e.product_id === productId && e.item_id === itemId))
    );
  }

  async replaceAll(entries: DraftIndexEntry[]): Promise<void> {
    await this.mutate(() => entries);
  }

  find(productId: number, itemId: string): DraftIndexEntry | undefined {
    return this.load().entries.find(
      (e) => e.product_id === productId && e.item_id === itemId
    );
  }

  /** Filter + sort + paginate + count in one pass. */
  query(query: DraftListQuery = {}): DraftListPage {
    let entries = this.load().entries;
    if (query.jobId) entries = entries.filter((e) => e.job_id === query.jobId);
    if (query.productId !== undefined) {
      entries = entries.filter((e) => e.product_id === query.productId);
    }
    if (query.kind) entries = entries.filter((e) => e.kind === query.kind);

    const counts = Object.fromEntries(ALL_STATUSES.map((s) => [s, 0])) as Record<
      DraftStatus,
      number
    >;
    for (const entry of entries) {
      counts[entry.status] = (counts[entry.status] ?? 0) + 1;
    }

    if (query.status && query.status !== "all") {
      entries = entries.filter((e) => e.status === query.status);
    }
    const sorted = [...entries].sort((a, b) => {
      const cmp = a.created_at.localeCompare(b.created_at);
      return query.order === "asc" ? cmp : -cmp;
    });
    const offset = Math.max(0, query.offset ?? 0);
    const limit = Math.min(500, Math.max(1, query.limit ?? 50));
    return {
      drafts: sorted.slice(offset, offset + limit),
      total: sorted.length,
      counts,
    };
  }
}

export interface DraftStoreConfig {
  bc: BigCommerceClient;
  /** Directory for the local index. Default: cwd/.fotohub */
  dataDir?: string;
  writeBack?: WriteBack;
  /** Default write-back options for approvals. */
  writeBackOptions?: WriteBackOptions;
  logger?: (level: "debug" | "warn" | "error", message: string, meta?: unknown) => void;
}

export class DraftStore {
  private readonly bc: BigCommerceClient;
  private readonly writeBack: WriteBack;
  private readonly writeBackOptions: WriteBackOptions;
  private readonly logger: DraftStoreConfig["logger"];
  readonly index: DraftIndex;

  constructor(config: BigCommerceClient | DraftStoreConfig) {
    // Backwards compatible with `new DraftStore(bcClient)`.
    const resolved: DraftStoreConfig =
      config instanceof BigCommerceClient ? { bc: config } : config;
    this.bc = resolved.bc;
    this.index = new DraftIndex(resolved.dataDir);
    this.writeBack = resolved.writeBack ?? new WriteBack({ bc: resolved.bc });
    this.writeBackOptions = resolved.writeBackOptions ?? {};
    this.logger = resolved.logger;
  }

  private draftKey(itemId: string): string {
    // Metafield keys are capped at 64 chars.
    return `${DRAFT_KEY_PREFIX}${itemId}`.slice(0, 64);
  }

  /* ---------------------------------------------------------------- */
  /* Create                                                            */
  /* ---------------------------------------------------------------- */

  /**
   * Store a completed bridge job item as a pending draft on its product.
   * Captures a before-snapshot of the live values for the review UI.
   * Deduped on bridge item id: a redelivered webhook will not create a second
   * draft, and an already-approved draft is never reopened.
   */
  async createDraftFromItem(
    jobId: string,
    kind: JobKind,
    item: JobItem,
    options: { productName?: string } = {}
  ): Promise<DraftRecord> {
    const productId = Number(item.external_id);
    if (!Number.isInteger(productId) || productId <= 0) {
      throw new Error(`Job item external_id is not a product id: ${item.external_id}`);
    }

    // Dedupe: reuse the stored draft when we have already seen this item.
    const existing = await this.getDraft(productId, item.id);
    if (existing) {
      if (existing.draft.status !== "pending") return existing.draft;
      const refreshed: DraftRecord = {
        ...existing.draft,
        ...this.resultToDraftFields(item.result),
        updated_at: new Date().toISOString(),
      };
      await this.persist(productId, existing.key, refreshed, options.productName);
      return refreshed;
    }

    const product = await this.bc.getProduct(productId, ["images"]);

    const draft: DraftRecord = {
      item_id: item.id,
      job_id: jobId,
      kind,
      product_id: productId,
      status: "pending",
      created_at: new Date().toISOString(),
      apply_attempts: 0,
      ...this.resultToDraftFields(item.result),
      before: {
        description: product.description,
        page_title: product.page_title,
        meta_description: product.meta_description,
        meta_keywords: product.meta_keywords,
        search_keywords: product.search_keywords,
        image_urls: (product.images ?? []).map(
          (i) => i.url_standard ?? i.image_file ?? ""
        ),
        image_alts: (product.images ?? []).map((i) => ({
          id: i.id,
          description: i.description ?? "",
        })),
      },
    };

    await this.persist(
      productId,
      this.draftKey(item.id),
      draft,
      options.productName ?? product.name
    );
    return draft;
  }

  /** Map a bridge item result onto the draft's proposal fields. */
  private resultToDraftFields(
    result: ItemResult | undefined
  ): Pick<DraftRecord, "images" | "text"> {
    const images = (result?.image_urls ?? []).map((url, i) => ({
      url,
      ...(result?.text?.alt_text ? { alt_text: result.text.alt_text } : {}),
      sort_order: i,
    }));
    return {
      ...(images.length > 0 ? { images } : {}),
      ...(result?.text ? { text: result.text } : {}),
    };
  }

  /** Write the metafield and mirror the entry into the local index. */
  private async persist(
    productId: number,
    key: string,
    draft: DraftRecord,
    productName?: string
  ): Promise<void> {
    const metafield = await this.bc.setMetafield(
      productId,
      key,
      JSON.stringify(draft),
      FOTOHUB_NAMESPACE,
      `FOTOhub draft (${draft.kind}) from job ${draft.job_id}`
    );
    await this.index.upsert({
      item_id: draft.item_id,
      job_id: draft.job_id,
      product_id: productId,
      metafield_id: metafield.id,
      key,
      kind: draft.kind,
      status: draft.status,
      created_at: draft.created_at,
      ...(draft.updated_at ? { updated_at: draft.updated_at } : {}),
      ...(productName ? { product_name: productName } : {}),
      has_images: Boolean(draft.images && draft.images.length > 0),
      has_text: Boolean(draft.text),
    });
  }

  /* ---------------------------------------------------------------- */
  /* List / read                                                       */
  /* ---------------------------------------------------------------- */

  /** Fast listing straight from the local index (no BigCommerce calls). */
  list(query: DraftListQuery = {}): DraftListPage {
    return this.index.query(query);
  }

  /** List drafts stored on one product, read from BigCommerce. */
  async listDraftsForProduct(
    productId: number,
    status?: DraftStatus
  ): Promise<DraftRef[]> {
    const metafields = await this.bc.listAllMetafields(productId, FOTOHUB_NAMESPACE);
    const refs: DraftRef[] = [];
    for (const mf of metafields) {
      const draft = this.parseDraftMetafield(mf);
      if (!draft) continue;
      if (status && draft.status !== status) continue;
      refs.push({ product_id: productId, metafield_id: mf.id, key: mf.key, draft });
    }
    return refs;
  }

  /** List drafts across a set of products (bounded concurrency via the client). */
  async listDrafts(productIds: number[], status?: DraftStatus): Promise<DraftRef[]> {
    const unique = [...new Set(productIds)];
    const results = await Promise.all(
      unique.map((id) =>
        this.listDraftsForProduct(id, status).catch(() => [] as DraftRef[])
      )
    );
    return results.flat();
  }

  async getDraft(productId: number, itemId: string): Promise<DraftRef | null> {
    // The index gives us the metafield id directly when it is warm.
    const cached = this.index.find(productId, itemId);
    if (cached) {
      const mf = await this.bc.getMetafield(productId, cached.key, FOTOHUB_NAMESPACE);
      const draft = mf ? this.parseDraftMetafield(mf) : null;
      if (mf && draft) {
        return { product_id: productId, metafield_id: mf.id, key: mf.key, draft };
      }
      // Metafield gone — drop the stale index entry.
      await this.index.remove(productId, itemId);
      return null;
    }
    const refs = await this.listDraftsForProduct(productId);
    return refs.find((r) => r.draft.item_id === itemId) ?? null;
  }

  /** Rebuild the local index from BigCommerce for the given products. */
  async reindex(productIds: number[]): Promise<{ indexed: number; products: number }> {
    const unique = [...new Set(productIds)];
    const entries: DraftIndexEntry[] = [];
    // Keep entries for products outside the requested set.
    const untouched = this.index
      .entries()
      .filter((e) => !unique.includes(e.product_id));

    const products = await this.bc.getProductsByIds(unique, {
      include: [],
      includeFields: ["name"],
    });
    const names = new Map(products.map((p) => [p.id, p.name]));

    for (const productId of unique) {
      const refs = await this.listDraftsForProduct(productId).catch(() => []);
      for (const ref of refs) {
        entries.push({
          item_id: ref.draft.item_id,
          job_id: ref.draft.job_id,
          product_id: productId,
          metafield_id: ref.metafield_id,
          key: ref.key,
          kind: ref.draft.kind,
          status: ref.draft.status,
          created_at: ref.draft.created_at,
          ...(ref.draft.updated_at ? { updated_at: ref.draft.updated_at } : {}),
          ...(names.get(productId) ? { product_name: names.get(productId)! } : {}),
          has_images: Boolean(ref.draft.images && ref.draft.images.length > 0),
          has_text: Boolean(ref.draft.text),
        });
      }
    }
    await this.index.replaceAll([...untouched, ...entries]);
    return { indexed: entries.length, products: unique.length };
  }

  /**
   * Rebuild the whole index from the store-wide metafield endpoint — one paged
   * call instead of one per product. Falls back to `reindex()` over the product
   * ids we already know about when the endpoint is unavailable.
   */
  async reindexAll(
    options: { fallbackProductIds?: number[]; resolveNames?: boolean } = {}
  ): Promise<{ indexed: number; products: number; mode: "store" | "per_product" }> {
    const byProduct = await this.bc.collectStoreProductMetafields(FOTOHUB_NAMESPACE);
    if (!byProduct) {
      const ids =
        options.fallbackProductIds ??
        [...new Set(this.index.entries().map((e) => e.product_id))];
      const res = await this.reindex(ids);
      return { ...res, mode: "per_product" };
    }

    const entries: DraftIndexEntry[] = [];
    for (const [productId, metafields] of byProduct) {
      for (const mf of metafields) {
        const draft = this.parseDraftMetafield(mf);
        if (!draft) continue;
        entries.push({
          item_id: draft.item_id,
          job_id: draft.job_id,
          product_id: productId,
          metafield_id: mf.id,
          key: mf.key,
          kind: draft.kind,
          status: draft.status,
          created_at: draft.created_at,
          ...(draft.updated_at ? { updated_at: draft.updated_at } : {}),
          has_images: Boolean(draft.images && draft.images.length > 0),
          has_text: Boolean(draft.text),
        });
      }
    }

    if (options.resolveNames !== false && entries.length > 0) {
      const ids = [...new Set(entries.map((e) => e.product_id))].slice(0, 500);
      try {
        const products = await this.bc.getProductsByIds(ids, {
          include: [],
          includeFields: ["name"],
        });
        const names = new Map(products.map((p) => [p.id, p.name]));
        for (const entry of entries) {
          const name = names.get(entry.product_id);
          if (name) entry.product_name = name;
        }
      } catch (err) {
        this.log("warn", "could not resolve product names for the draft index", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    await this.index.replaceAll(entries);
    return {
      indexed: entries.length,
      products: new Set(entries.map((e) => e.product_id)).size,
      mode: "store",
    };
  }

  private parseDraftMetafield(mf: BCMetafield): DraftRecord | null {
    if (!mf.key.startsWith(DRAFT_KEY_PREFIX)) return null;
    try {
      const parsed = JSON.parse(mf.value) as DraftRecord;
      if (!parsed || typeof parsed !== "object" || !parsed.item_id) return null;
      if (!Number.isInteger(parsed.product_id)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  /* ---------------------------------------------------------------- */
  /* Approve — the ONLY path that writes to the live product           */
  /* ---------------------------------------------------------------- */

  /**
   * Approve one draft transactionally:
   *   1. mark `applying` (so a crash is visible and a concurrent approve bails),
   *   2. write images/text through WriteBack (idempotent by bridge item id),
   *   3. mark `approved` with the recorded result.
   *
   * On failure the created images are rolled back, the text snapshot restored
   * and the draft marked `apply_failed` with the error — safe to retry.
   */
  async approveDraft(
    productId: number,
    itemId: string,
    options: WriteBackOptions = {}
  ): Promise<ApplyResult> {
    const ref = await this.getDraft(productId, itemId);
    if (!ref) throw new Error(`Draft not found: product ${productId}, item ${itemId}`);

    if (ref.draft.status === "approved") {
      // Already applied — return the recorded outcome, do not write again.
      return {
        product_id: productId,
        applied_images: ref.draft.applied?.created_image_ids.length ?? 0,
        applied_fields: ref.draft.applied?.updated_fields ?? [],
        ...(ref.draft.applied ? { detail: ref.draft.applied } : {}),
      };
    }
    if (ref.draft.status === "applying") {
      throw new Error(
        `Draft ${itemId} is already being applied; wait for it to finish or reject it`
      );
    }
    if (ref.draft.status === "rejected") {
      throw new Error(`Draft ${itemId} was rejected and cannot be approved`);
    }

    const attempts = (ref.draft.apply_attempts ?? 0) + 1;
    await this.persist(
      productId,
      ref.key,
      {
        ...ref.draft,
        status: "applying",
        apply_attempts: attempts,
        updated_at: new Date().toISOString(),
      }
    );

    let result: WriteBackResult;
    try {
      result = await this.writeBack.applyDraft(ref.draft, {
        ...this.writeBackOptions,
        ...options,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.log("error", "draft apply failed", { productId, itemId, detail });

      // Roll back whatever the failed write already put on the product, so a
      // retry cannot duplicate images. The partial result travels on the error
      // (the idempotency marker is only written on success, so reading it here
      // would find nothing).
      const partial =
        err instanceof WriteBackFailedError
          ? err.partial
          : await this.writeBack.getAppliedMarker(productId, itemId).catch(() => null);
      let rollbackNote = "";
      if (partial && hasSomethingToRollBack(partial)) {
        try {
          const rolled = await this.writeBack.rollback(ref.draft, partial);
          rollbackNote = ` (rolled back ${rolled.removed_images.length} image(s), ${rolled.restored_fields.length} field(s))`;
          if (rolled.warnings.length > 0) {
            this.log("warn", "partial rollback", { productId, itemId, warnings: rolled.warnings });
          }
          await this.writeBack.clearAppliedMarker(productId, itemId).catch(() => undefined);
        } catch (rollbackErr) {
          rollbackNote = " (rollback also failed — check the product manually)";
          this.log("error", "draft rollback failed", {
            productId,
            itemId,
            detail: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
          });
        }
      }

      await this.persist(productId, ref.key, {
        ...ref.draft,
        status: "apply_failed",
        apply_attempts: attempts,
        apply_error: `${detail}${rollbackNote}`.slice(0, 500),
        updated_at: new Date().toISOString(),
      }).catch(() => undefined);
      throw err;
    }

    const approved: DraftRecord = {
      ...ref.draft,
      status: "approved",
      applied_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      apply_attempts: attempts,
      applied: result,
    };
    delete approved.apply_error;
    await this.persist(productId, ref.key, approved);

    return {
      product_id: productId,
      applied_images: result.created_image_ids.length,
      applied_fields: result.updated_fields,
      detail: result,
    };
  }

  /**
   * Approve many drafts, reporting per-item errors instead of aborting the
   * batch. Runs sequentially so the BigCommerce rate limiter stays in control.
   */
  async bulkApprove(
    items: Array<{ product_id: number; item_id: string }>,
    options: WriteBackOptions & { stopOnErrorCount?: number } = {}
  ): Promise<{ approved: number; failed: number; results: BulkApproveOutcome[] }> {
    const { stopOnErrorCount, ...writeOptions } = options;
    const results: BulkApproveOutcome[] = [];
    let consecutiveErrors = 0;

    for (const entry of items) {
      try {
        const applied = await this.approveDraft(
          entry.product_id,
          entry.item_id,
          writeOptions
        );
        results.push({
          product_id: entry.product_id,
          item_id: entry.item_id,
          ok: true,
          ...(applied.detail ? { result: applied.detail } : {}),
        });
        consecutiveErrors = 0;
      } catch (err) {
        results.push({
          product_id: entry.product_id,
          item_id: entry.item_id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        consecutiveErrors += 1;
        // A run of failures usually means auth/scope trouble, not bad data.
        if (stopOnErrorCount && consecutiveErrors >= stopOnErrorCount) {
          this.log("error", "bulk approve aborted after consecutive failures", {
            consecutiveErrors,
          });
          break;
        }
      }
    }
    return {
      approved: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results,
    };
  }

  /** Approve every pending draft for the given products. */
  async approveAll(
    productIds: number[],
    options: WriteBackOptions = {}
  ): Promise<ApplyResult[]> {
    const pending = await this.listDrafts(productIds, "pending");
    const results: ApplyResult[] = [];
    for (const ref of pending) {
      results.push(
        await this.approveDraft(ref.product_id, ref.draft.item_id, options)
      );
    }
    return results;
  }

  /**
   * Reject (discard) a draft. The live product is untouched. The metafield is
   * deleted, so rejected drafts do not accumulate storage.
   */
  async rejectDraft(productId: number, itemId: string): Promise<void> {
    const ref = await this.getDraft(productId, itemId);
    if (!ref) {
      await this.index.remove(productId, itemId);
      return;
    }
    if (ref.draft.status === "applying") {
      throw new Error(`Draft ${itemId} is mid-apply; retry the reject in a moment`);
    }
    await this.bc.deleteMetafield(productId, ref.metafield_id);
    await this.index.remove(productId, itemId);
  }

  /** Reject many drafts, reporting per-item errors. */
  async bulkReject(
    items: Array<{ product_id: number; item_id: string }>
  ): Promise<{ rejected: number; failed: number; results: BulkApproveOutcome[] }> {
    const results: BulkApproveOutcome[] = [];
    for (const entry of items) {
      try {
        await this.rejectDraft(entry.product_id, entry.item_id);
        results.push({ product_id: entry.product_id, item_id: entry.item_id, ok: true });
      } catch (err) {
        results.push({
          product_id: entry.product_id,
          item_id: entry.item_id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return {
      rejected: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results,
    };
  }

  /**
   * Retry a draft stuck in `applying` or `apply_failed`. Clears the write-back
   * marker so the apply is genuinely re-run rather than skipped as idempotent.
   */
  async retryFailedApply(
    productId: number,
    itemId: string,
    options: WriteBackOptions = {}
  ): Promise<ApplyResult> {
    const ref = await this.getDraft(productId, itemId);
    if (!ref) throw new Error(`Draft not found: product ${productId}, item ${itemId}`);
    if (ref.draft.status !== "apply_failed" && ref.draft.status !== "applying") {
      throw new Error(`Draft ${itemId} is not in a failed state (${ref.draft.status})`);
    }
    await this.writeBack.clearAppliedMarker(productId, itemId).catch(() => undefined);
    await this.persist(productId, ref.key, {
      ...ref.draft,
      status: "pending",
      updated_at: new Date().toISOString(),
    });
    return this.approveDraft(productId, itemId, options);
  }

  /* ---------------------------------------------------------------- */
  /* Retention                                                         */
  /* ---------------------------------------------------------------- */

  /**
   * Delete approved/rejected drafts older than the retention window. Pending
   * and failed drafts are always kept — they still need a merchant decision.
   * Write-back markers are kept so idempotency survives cleanup.
   */
  async cleanup(
    options: { retentionDays?: number; productIds?: number[]; dryRun?: boolean } = {}
  ): Promise<{ removed: number; scanned: number; kept: number; errors: string[] }> {
    const retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
    const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    const errors: string[] = [];
    let removed = 0;

    const candidates = this.index
      .entries()
      .filter((e) => !options.productIds || options.productIds.includes(e.product_id))
      .filter((e) => e.status === "approved" || e.status === "rejected")
      .filter((e) => {
        const stamp = Date.parse(e.updated_at ?? e.created_at);
        return Number.isFinite(stamp) && stamp < cutoff;
      });

    for (const entry of candidates) {
      if (options.dryRun) {
        removed += 1;
        continue;
      }
      try {
        await this.bc.deleteMetafield(entry.product_id, entry.metafield_id);
        await this.index.remove(entry.product_id, entry.item_id);
        removed += 1;
      } catch (err) {
        // Already gone (404): the index entry is simply stale, so drop it and
        // count it as cleaned. Checked on the typed status, not the message —
        // string-matching "404" misses errors whose text omits the code.
        if (err instanceof BigCommerceApiError && err.status === 404) {
          await this.index.remove(entry.product_id, entry.item_id);
          removed += 1;
        } else {
          errors.push(
            `${entry.product_id}/${entry.item_id}: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }
      }
    }

    const total = this.index.entries().length;
    return { removed, scanned: candidates.length, kept: total, errors };
  }

  private log(
    level: "debug" | "warn" | "error",
    message: string,
    meta?: unknown
  ): void {
    if (this.logger) this.logger(level, message, meta);
  }
}

/** True when a partial write-back result actually changed something. */
function hasSomethingToRollBack(result: WriteBackResult): boolean {
  return (
    result.created_image_ids.length > 0 ||
    result.updated_image_ids.length > 0 ||
    result.updated_fields.length > 0
  );
}
