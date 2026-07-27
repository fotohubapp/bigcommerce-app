/**
 * Workflow orchestration: chunking at the 500-item contract cap, the credit
 * preflight gate, source-image requirements, idempotency-key stability, the
 * job-record persistence that makes a restart resumable, and batch rollup.
 */

import { afterAll, describe, expect, it, beforeEach } from "vitest";
import { Workflows, MAX_PRODUCTS_PER_WORKFLOW } from "../src/workflows";
import { DraftStore } from "../src/draft-store";
import { MAX_ITEMS_PER_JOB, stableIdempotencyKey } from "../src/bridge-client";
import type { CommerceBridgeClient } from "../src/bridge-client";
import {
  InsufficientCreditsError,
  type CreateJobRequest,
  type CreateJobResponse,
  type EstimateRequest,
  type EstimateResponse,
  type JobItem,
  type JobRecord,
  type JobState,
} from "../src/types";
import type { JobRecordStore } from "../src/workflows";
import { FakeBigCommerce } from "./fake-bc";
import { tempDir } from "./helpers";

// Workflows falls back to `new DraftStore({ bc })`, whose index defaults to
// `process.cwd()/.fotohub` — that would write a drafts-index.json into the
// package root on every run. Every Workflows built here gets a temp-dir store.
const tmp = tempDir();
afterAll(() => tmp.cleanup());

/** Scriptable stand-in for the commerce-bridge client. */
class FakeBridge {
  readonly submitted: CreateJobRequest[] = [];
  readonly estimates: EstimateRequest[] = [];
  readonly cancelled: string[] = [];
  readonly retried: string[] = [];
  creditsPerItem = 2;
  availableCredits = 100_000;
  itemsByJob = new Map<string, JobItem[]>();
  statesByJob = new Map<string, JobState>();
  private nextJob = 1;

  async estimate(req: EstimateRequest): Promise<EstimateResponse> {
    this.estimates.push(req);
    const total = this.creditsPerItem * req.num_items;
    return {
      credits_per_item: this.creditsPerItem,
      total_credits: total,
      available_credits: this.availableCredits,
      sufficient: total <= this.availableCredits,
    };
  }

  async createJob(req: CreateJobRequest): Promise<CreateJobResponse> {
    if (req.items.length > MAX_ITEMS_PER_JOB) {
      throw new Error(`bridge would reject ${req.items.length} items`);
    }
    this.submitted.push(req);
    const jobId = `job_${this.nextJob++}`;
    const response: CreateJobResponse = {
      job_id: jobId,
      status: "queued",
      total_items: req.items.length,
      estimated_credits: this.creditsPerItem * req.items.length,
    };
    this.statesByJob.set(jobId, {
      id: jobId,
      status: "queued",
      kind: req.kind,
      total_items: req.items.length,
      done_items: 0,
      failed_items: 0,
      spent_credits: 0,
      estimated_credits: response.estimated_credits,
    });
    return response;
  }

  async getJob(jobId: string): Promise<JobState> {
    const state = this.statesByJob.get(jobId);
    if (!state) throw new Error(`unknown job ${jobId}`);
    return { ...state };
  }

  async getJobs(jobIds: string[]): Promise<Array<JobState | null>> {
    return Promise.all(jobIds.map((id) => this.getJob(id).catch(() => null)));
  }

  async getAllJobItems(jobId: string): Promise<JobItem[]> {
    return this.itemsByJob.get(jobId) ?? [];
  }

  async retryFailed(jobId: string): Promise<{ requeued: number }> {
    this.retried.push(jobId);
    return { requeued: 1 };
  }

  async cancelJob(jobId: string): Promise<void> {
    this.cancelled.push(jobId);
    const state = this.statesByJob.get(jobId);
    if (state) state.status = "cancelled";
  }

  setState(jobId: string, patch: Partial<JobState>): void {
    const state = this.statesByJob.get(jobId);
    if (state) Object.assign(state, patch);
  }

  asClient(): CommerceBridgeClient {
    return this as unknown as CommerceBridgeClient;
  }
}

/** In-memory JobRecordStore standing in for the encrypted config store. */
class MemoryJobStore implements JobRecordStore {
  records: JobRecord[] = [];
  listJobs(): JobRecord[] {
    return [...this.records];
  }
  saveJob(record: JobRecord): void {
    this.records = [record, ...this.records.filter((r) => r.jobId !== record.jobId)];
  }
  updateJob(jobId: string, patch: Partial<JobRecord>): void {
    const index = this.records.findIndex((r) => r.jobId === jobId);
    if (index >= 0) this.records[index] = { ...this.records[index]!, ...patch };
  }
  getJob(jobId: string): JobRecord | undefined {
    return this.records.find((r) => r.jobId === jobId);
  }
}

function setup(productCount: number, options: { withImages?: boolean } = {}): {
  bc: FakeBigCommerce;
  bridge: FakeBridge;
  jobStore: MemoryJobStore;
  flows: Workflows;
  ids: number[];
} {
  const bc = new FakeBigCommerce();
  const ids: number[] = [];
  for (let i = 1; i <= productCount; i += 1) {
    bc.addProduct({ id: i, name: `Product ${i}` });
    if (options.withImages !== false) {
      bc.addImage(i, { url_zoom: `https://cdn.test/${i}.jpg` });
    }
    ids.push(i);
  }
  // Category/brand lookups are not part of the fake; the builder degrades.
  const bridge = new FakeBridge();
  const jobStore = new MemoryJobStore();
  const flows = new Workflows({
    bc: bc.asClient(),
    bridge: bridge.asClient(),
    connectionId: "conn_1",
    jobStore,
    drafts: new DraftStore({ bc: bc.asClient(), dataDir: tmp.dir }),
  });
  return { bc, bridge, jobStore, flows, ids };
}

describe("stableIdempotencyKey", () => {
  it("is stable across key ordering and item ordering", () => {
    const a = stableIdempotencyKey({
      connectionId: "c",
      kind: "description",
      options: { tone: "luxury", language: "en" },
      externalIds: ["1", "2", "3"],
    });
    const b = stableIdempotencyKey({
      connectionId: "c",
      kind: "description",
      options: { language: "en", tone: "luxury" },
      externalIds: ["3", "1", "2"],
    });
    expect(a).toBe(b);
  });

  it("changes with the item set, the kind, the model and the salt", () => {
    const base = {
      connectionId: "c",
      kind: "description" as const,
      externalIds: ["1", "2"],
    };
    const key = stableIdempotencyKey(base);
    expect(stableIdempotencyKey({ ...base, externalIds: ["1", "3"] })).not.toBe(key);
    expect(stableIdempotencyKey({ ...base, kind: "alt_text" })).not.toBe(key);
    expect(stableIdempotencyKey({ ...base, model: "gpt-image-2" })).not.toBe(key);
    expect(stableIdempotencyKey({ ...base, salt: "run-2" })).not.toBe(key);
  });

  it("ignores undefined option values", () => {
    const withUndefined = stableIdempotencyKey({
      connectionId: "c",
      kind: "description",
      options: { tone: "luxury", brand_rules: undefined },
      externalIds: ["1"],
    });
    const without = stableIdempotencyKey({
      connectionId: "c",
      kind: "description",
      options: { tone: "luxury" },
      externalIds: ["1"],
    });
    expect(withUndefined).toBe(without);
  });

  it("produces a short prefixed key", () => {
    const key = stableIdempotencyKey({ connectionId: "c", kind: "description", externalIds: ["1"] });
    expect(key).toMatch(/^bc_[0-9a-f]{40}$/);
  });
});

describe("Workflows chunking", () => {
  it("submits one job when the batch fits the contract cap", async () => {
    const { bridge, flows, ids } = setup(10);
    const batch = await flows.bulkDescriptions({ productIds: ids });

    expect(bridge.submitted).toHaveLength(1);
    expect(bridge.submitted[0]!.items).toHaveLength(10);
    expect(batch.handles).toHaveLength(1);
    expect(batch.totalItems).toBe(10);
  });

  it("splits into 500-item chunks at the contract boundary", async () => {
    const { bridge, flows, ids } = setup(1_001);
    const batch = await flows.bulkDescriptions({ productIds: ids, cap: 2_000 });

    expect(bridge.submitted).toHaveLength(3);
    expect(bridge.submitted.map((r) => r.items.length)).toEqual([500, 500, 1]);
    expect(batch.handles).toHaveLength(3);
    expect(batch.totalItems).toBe(1_001);
    // Every chunk is at or under the cap the bridge enforces.
    for (const request of bridge.submitted) {
      expect(request.items.length).toBeLessThanOrEqual(MAX_ITEMS_PER_JOB);
    }
  });

  it("does not split at exactly the cap", async () => {
    const { bridge, flows, ids } = setup(500);
    await flows.bulkDescriptions({ productIds: ids });
    expect(bridge.submitted).toHaveLength(1);
    expect(bridge.submitted[0]!.items).toHaveLength(500);
  });

  it("honours a smaller explicit chunk size", async () => {
    const { bridge, flows, ids } = setup(25);
    await flows.bulkDescriptions({ productIds: ids }, { chunkSize: 10 });
    expect(bridge.submitted.map((r) => r.items.length)).toEqual([10, 10, 5]);
  });

  it("clamps a chunk size above the contract cap", async () => {
    const { bridge, flows, ids } = setup(600);
    await flows.bulkDescriptions({ productIds: ids }, { chunkSize: 5_000 });
    expect(bridge.submitted.map((r) => r.items.length)).toEqual([500, 100]);
  });

  it("gives each chunk a distinct idempotency key", async () => {
    const { bridge, flows, ids } = setup(1_100);
    await flows.bulkDescriptions({ productIds: ids, cap: 2_000 });
    const keys = bridge.submitted.map((r) => r.idempotency_key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.every((k) => typeof k === "string" && k.length > 0)).toBe(true);
  });

  it("produces the same keys when an identical batch is resubmitted", async () => {
    const first = setup(600);
    await first.flows.bulkDescriptions({ productIds: first.ids });
    const second = setup(600);
    await second.flows.bulkDescriptions({ productIds: second.ids });
    expect(second.bridge.submitted.map((r) => r.idempotency_key)).toEqual(
      first.bridge.submitted.map((r) => r.idempotency_key)
    );
  });

  it("records one persisted job per chunk, tagged with the batch", async () => {
    const { flows, jobStore, ids } = setup(1_001);
    const batch = await flows.bulkDescriptions({ productIds: ids, cap: 2_000 });

    expect(jobStore.records).toHaveLength(3);
    for (const record of jobStore.records) {
      expect(record.batchId).toBe(batch.batchId);
      expect(record.chunkCount).toBe(3);
      expect(record.productIds.length).toBeGreaterThan(0);
    }
    expect(new Set(jobStore.records.map((r) => r.chunkIndex))).toEqual(new Set([0, 1, 2]));
  });

  it("deduplicates repeated product ids before chunking", async () => {
    const { bridge, flows } = setup(3);
    await flows.bulkDescriptions({ productIds: [1, 1, 2, 2, 3] });
    expect(bridge.submitted[0]!.items).toHaveLength(3);
  });
});

describe("Workflows preflight gate", () => {
  it("estimates once for the whole batch before submitting anything", async () => {
    const { bridge, flows, ids } = setup(30);
    await flows.bulkDescriptions({ productIds: ids });
    expect(bridge.estimates).toHaveLength(1);
    expect(bridge.estimates[0]!.num_items).toBe(30);
  });

  it("throws InsufficientCreditsError and submits nothing when the balance is short", async () => {
    const { bridge, flows, ids } = setup(10);
    bridge.availableCredits = 5;
    bridge.creditsPerItem = 2;

    const error = await flows.bulkDescriptions({ productIds: ids }).catch((e) => e);
    expect(error).toBeInstanceOf(InsufficientCreditsError);
    expect(error.requiredCredits).toBe(20);
    expect(error.availableCredits).toBe(5);
    // Crucially: nothing was submitted, so no credits were spent.
    expect(bridge.submitted).toHaveLength(0);
  });

  it("can skip the preflight when explicitly asked", async () => {
    const { bridge, flows, ids } = setup(5);
    bridge.availableCredits = 0;
    await flows.bulkDescriptions({ productIds: ids }, { skipPreflight: true });
    expect(bridge.estimates).toHaveLength(0);
    expect(bridge.submitted).toHaveLength(1);
  });

  it("projects credits locally as a fallback", () => {
    expect(Workflows.projectCredits("description", 10)).toBe(10);
    expect(Workflows.projectCredits("alt_text", 10)).toBe(10);
    // 10 items x 2 credits x 2 images.
    expect(Workflows.projectCredits("image_generate", 10, { num_images: 2 })).toBe(40);
    // complete_listing adds a copy pass on top of the images.
    expect(Workflows.projectCredits("complete_listing", 10, { num_images: 1 })).toBe(40);
    // Unknown models fall back to 2 credits/image rather than throwing.
    expect(Workflows.projectCredits("image_generate", 1, { model: "nope" })).toBe(2);
    expect(Workflows.projectCredits("image_generate", 1, { model: "nano-banana-pro" })).toBe(5.3);
  });
});

describe("Workflows item construction", () => {
  it("attaches a source image for edit-style jobs", async () => {
    const { bridge, flows, ids } = setup(3);
    await flows.bulkBackgroundRemoval({ productIds: ids });
    for (const item of bridge.submitted[0]!.items) {
      expect(item.source_image_url).toMatch(/^https:\/\/cdn\.test\//);
    }
  });

  it("skips products with no photo for edit-style jobs", async () => {
    const { bc, bridge, flows } = setup(2);
    bc.addProduct({ id: 3, name: "No photo" }); // no image
    await flows.bulkUpscale({ productIds: [1, 2, 3] });
    const external = bridge.submitted[0]!.items.map((i) => i.external_id);
    expect(external).toEqual(["1", "2"]);
  });

  it("fails clearly when no selected product has a photo", async () => {
    const { flows } = setup(2, { withImages: false });
    await expect(flows.bulkUpscale({ productIds: [1, 2] })).rejects.toThrow(
      /have a photo to work from/
    );
  });

  it("does not attach a source image for text-only jobs", async () => {
    const { bridge, flows, ids } = setup(2);
    await flows.bulkDescriptions({ productIds: ids });
    expect(bridge.submitted[0]!.items.every((i) => i.source_image_url === undefined)).toBe(true);
  });

  it("honours an explicit source-image override", async () => {
    const { bridge, flows } = setup(1);
    await flows.bulkUpscale(
      { productIds: [1] },
      { sourceImageUrls: { 1: "https://static.fotohub.app/override.png" } }
    );
    expect(bridge.submitted[0]!.items[0]!.source_image_url).toBe(
      "https://static.fotohub.app/override.png"
    );
  });

  it("includes product context and sku on every item", async () => {
    const { bridge, flows } = setup(1);
    await flows.bulkDescriptions({ productIds: [1] });
    const item = bridge.submitted[0]!.items[0]!;
    expect(item.sku).toBe("SKU-1");
    expect(item.product_context?.title).toBe("Product 1");
  });

  it("does not send a model for text-only kinds", async () => {
    const { bridge, flows } = setup(1);
    await flows.bulkDescriptions({ productIds: [1] }, { model: "gpt-image-2" });
    expect(bridge.submitted[0]!.model).toBeUndefined();
  });

  it("defaults the model for image kinds", async () => {
    const { bridge, flows } = setup(1);
    await flows.bulkImages({ productIds: [1] });
    expect(bridge.submitted[0]!.model).toBe("seedream-5-0-260128");
  });

  it("rejects an unknown model before spending anything", async () => {
    const { bridge, flows } = setup(1);
    await expect(flows.bulkImages({ productIds: [1] }, { model: "made-up" })).rejects.toThrow(
      /Unknown model/
    );
    expect(bridge.submitted).toHaveLength(0);
    expect(bridge.estimates).toHaveLength(0);
  });

  it("maps every workflow onto the right job kind", async () => {
    const cases: Array<[keyof Workflows, string]> = [
      ["bulkImages", "image_generate"],
      ["bulkBackgroundRemoval", "bg_remove"],
      ["bulkBackgroundReplace", "bg_replace"],
      ["bulkUpscale", "upscale"],
      ["bulkRecolor", "recolor"],
      ["bulkImageEdit", "image_edit"],
      ["bulkDescriptions", "description"],
      ["bulkAltText", "alt_text"],
      ["completeListing", "complete_listing"],
    ];
    for (const [method, kind] of cases) {
      const { bridge, flows } = setup(1);
      await (flows[method] as (s: unknown, o?: unknown) => Promise<unknown>)({ productIds: [1] });
      expect(bridge.submitted[0]!.kind).toBe(kind);
    }
  });

  it("rejects a selector with neither ids nor a filter", async () => {
    const { flows } = setup(1);
    await expect(flows.bulkDescriptions({})).rejects.toThrow(/No products selected/);
  });

  it("caps how many products one call may touch", async () => {
    const { flows } = setup(3);
    // The cap clamps the id list; it must never exceed the documented maximum.
    const batch = await flows.bulkDescriptions({
      productIds: [1, 2, 3],
      cap: MAX_PRODUCTS_PER_WORKFLOW + 5_000,
    });
    expect(batch.totalItems).toBe(3);
  });
});

describe("JobHandle and BatchHandle", () => {
  let ctx: ReturnType<typeof setup>;

  beforeEach(() => {
    ctx = setup(3);
  });

  it("polls a job and syncs the persisted record", async () => {
    const batch = await ctx.flows.bulkDescriptions({ productIds: ctx.ids });
    const handle = batch.handles[0]!;
    ctx.bridge.setState(handle.jobId, {
      status: "processing",
      done_items: 2,
      spent_credits: 4,
    });

    const state = await handle.poll();
    expect(state.status).toBe("processing");
    expect(ctx.jobStore.getJob(handle.jobId)?.doneItems).toBe(2);
    expect(ctx.jobStore.getJob(handle.jobId)?.spentCredits).toBe(4);
  });

  it("reports progress until a terminal state", async () => {
    const batch = await ctx.flows.bulkDescriptions({ productIds: ctx.ids });
    const handle = batch.handles[0]!;
    const seen: string[] = [];

    let polls = 0;
    const original = ctx.bridge.getJob.bind(ctx.bridge);
    ctx.bridge.getJob = async (jobId: string): Promise<JobState> => {
      polls += 1;
      if (polls === 2) ctx.bridge.setState(jobId, { status: "processing", done_items: 1 });
      if (polls >= 3) ctx.bridge.setState(jobId, { status: "completed", done_items: 3 });
      return original(jobId);
    };

    const final = await handle.onProgress((s) => seen.push(s.status), { intervalMs: 1 });
    expect(final.status).toBe("completed");
    // Only distinct states are surfaced, so a UI does not re-render needlessly.
    expect(seen).toEqual(["queued", "processing", "completed"]);
  });

  it("cancels and marks the record cancelled", async () => {
    const batch = await ctx.flows.bulkDescriptions({ productIds: ctx.ids });
    await batch.handles[0]!.cancel();
    expect(ctx.bridge.cancelled).toEqual([batch.handles[0]!.jobId]);
    expect(ctx.jobStore.getJob(batch.handles[0]!.jobId)?.lastStatus).toBe("cancelled");
  });

  it("rolls chunk states up into one batch view", async () => {
    const big = setup(1_001);
    const batch = await big.flows.bulkDescriptions({ productIds: big.ids, cap: 2_000 });
    const [a, b, c] = batch.handles;
    big.bridge.setState(a!.jobId, { status: "completed", done_items: 500 });
    big.bridge.setState(b!.jobId, { status: "processing", done_items: 100 });
    big.bridge.setState(c!.jobId, { status: "queued" });

    const rollup = await batch.poll();
    expect(rollup.total_items).toBe(1_001);
    expect(rollup.done_items).toBe(600);
    // Any chunk still running keeps the batch "processing".
    expect(rollup.status).toBe("processing");
    expect(rollup.chunks).toHaveLength(3);
  });

  it("reports completed_with_errors when a chunk failed", async () => {
    const big = setup(600);
    const batch = await big.flows.bulkDescriptions({ productIds: big.ids });
    big.bridge.setState(batch.handles[0]!.jobId, { status: "completed" });
    big.bridge.setState(batch.handles[1]!.jobId, { status: "failed" });
    expect((await batch.poll()).status).toBe("completed_with_errors");
  });

  it("retries and cancels every chunk", async () => {
    const big = setup(600);
    const batch = await big.flows.bulkDescriptions({ productIds: big.ids });
    const result = await batch.retryFailed();
    expect(result.requeued).toBe(2);
    await batch.cancel();
    expect(big.bridge.cancelled).toHaveLength(2);
  });
});

describe("Workflows resume after restart", () => {
  it("rehydrates a handle from the persisted record", async () => {
    const { flows, jobStore, ids, bridge } = setup(3);
    const batch = await flows.bulkDescriptions({ productIds: ids });
    const jobId = batch.handles[0]!.jobId;
    bridge.setState(jobId, { status: "completed", done_items: 3 });

    // A fresh Workflows instance, as after a process restart.
    const freshBc = new FakeBigCommerce().asClient();
    const revived = new Workflows({
      bc: freshBc,
      bridge: bridge.asClient(),
      connectionId: "conn_1",
      jobStore,
      drafts: new DraftStore({ bc: freshBc, dataDir: tmp.dir }),
    });
    const handle = revived.handleForJob(jobId, "description");
    expect(handle.totalItems).toBe(3);
    expect((await handle.poll()).status).toBe("completed");
  });

  it("rebuilds a batch handle from its chunk records", async () => {
    const { flows, ids } = setup(1_001);
    const batch = await flows.bulkDescriptions({ productIds: ids, cap: 2_000 });
    const revived = flows.batchForId(batch.batchId);
    expect(revived).not.toBeNull();
    expect(revived!.handles).toHaveLength(3);
    expect(revived!.totalItems).toBe(1_001);
  });

  it("returns null for an unknown batch", () => {
    const { flows } = setup(1);
    expect(flows.batchForId("batch_missing")).toBeNull();
  });

  it("refreshes non-terminal jobs and collects finished ones once", async () => {
    const { flows, bridge, jobStore, ids, bc } = setup(2);
    const batch = await flows.bulkDescriptions({ productIds: ids });
    const jobId = batch.handles[0]!.jobId;
    bridge.setState(jobId, { status: "completed", done_items: 2 });
    bridge.itemsByJob.set(jobId, [
      {
        id: "item_a",
        external_id: "1",
        status: "completed",
        attempts: 1,
        result: { text: { description: "Copy" } },
      },
      // A failed item must not become a draft.
      { id: "item_b", external_id: "2", status: "failed", attempts: 3 },
    ]);

    const results = await flows.resumePendingJobs();
    expect(results[0]!.status).toBe("completed");
    expect(results[0]!.collected).toBe(1);
    expect(jobStore.getJob(jobId)?.draftsCollected).toBe(true);
    expect(bc.countCalls("setMetafield:1:draft_item_a")).toBe(1);

    // A second resume must not re-collect.
    const again = await flows.resumePendingJobs();
    expect(again.every((r) => r.collected === undefined)).toBe(true);
  });

  it("reports a per-job error without aborting the sweep", async () => {
    const { flows, bridge, ids } = setup(2);
    await flows.bulkDescriptions({ productIds: ids });
    bridge.getJob = async (): Promise<JobState> => {
      throw new Error("bridge unavailable");
    };
    const results = await flows.resumePendingJobs();
    expect(results[0]!.status).toBe("error");
    expect(results[0]!.error).toContain("bridge unavailable");
  });

  it("skips items with no usable result when collecting drafts", async () => {
    const { flows, bridge, ids, bc } = setup(1);
    const batch = await flows.bulkDescriptions({ productIds: ids });
    const jobId = batch.handles[0]!.jobId;
    bridge.itemsByJob.set(jobId, [
      { id: "empty", external_id: "1", status: "completed", attempts: 1, result: {} },
    ]);
    const drafts = await flows.collectDraftsForJob(jobId, "description");
    expect(drafts).toHaveLength(0);
    expect(bc.countCalls("draft_empty")).toBe(0);
  });
});
