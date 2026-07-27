/**
 * Draft store: the transactional approve path, the rollback that keeps a failed
 * apply from duplicating images on retry, dedupe on bridge item id, the local
 * index, and retention cleanup.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DraftIndex, DraftStore } from "../src/draft-store";
import { WriteBack } from "../src/writeback";
import {
  BigCommerceApiError,
  WriteBackFailedError,
  type DraftIndexEntry,
  type JobItem,
} from "../src/types";
import { FakeBigCommerce } from "./fake-bc";
import { tempDir } from "./helpers";

const IMAGE_URL = "https://static.fotohub.app/gen/a.png";

function completedItem(overrides: Partial<JobItem> = {}): JobItem {
  return {
    id: "item_1",
    external_id: "1",
    status: "completed",
    attempts: 1,
    result: { image_urls: [IMAGE_URL], text: { alt_text: "Alt" } },
    ...overrides,
  };
}

describe("DraftIndex", () => {
  let dir: string;
  let cleanup: () => void;

  beforeEach(() => {
    const t = tempDir();
    dir = t.dir;
    cleanup = t.cleanup;
  });
  afterEach(() => cleanup());

  const entry = (overrides: Partial<DraftIndexEntry> = {}): DraftIndexEntry => ({
    item_id: "i1",
    job_id: "j1",
    product_id: 1,
    metafield_id: 100,
    key: "draft_i1",
    kind: "image_generate",
    status: "pending",
    created_at: "2026-01-01T00:00:00.000Z",
    has_images: true,
    has_text: false,
    ...overrides,
  });

  it("persists across instances", async () => {
    const first = new DraftIndex(dir);
    await first.upsert(entry());
    const second = new DraftIndex(dir);
    expect(second.entries()).toHaveLength(1);
    expect(second.find(1, "i1")?.key).toBe("draft_i1");
  });

  it("dedupes on (product_id, item_id)", async () => {
    const index = new DraftIndex(dir);
    await index.upsert(entry());
    await index.upsert(entry({ status: "approved" }));
    expect(index.entries()).toHaveLength(1);
    expect(index.find(1, "i1")?.status).toBe("approved");
  });

  it("keeps entries for the same item id on different products apart", async () => {
    const index = new DraftIndex(dir);
    await index.upsert(entry({ product_id: 1 }));
    await index.upsert(entry({ product_id: 2 }));
    expect(index.entries()).toHaveLength(2);
  });

  it("filters, counts and paginates in one pass", async () => {
    const index = new DraftIndex(dir);
    await index.upsert(entry({ item_id: "a", status: "pending", created_at: "2026-01-01T00:00:00Z" }));
    await index.upsert(entry({ item_id: "b", status: "approved", created_at: "2026-01-02T00:00:00Z" }));
    await index.upsert(entry({ item_id: "c", status: "pending", created_at: "2026-01-03T00:00:00Z" }));

    const pending = index.query({ status: "pending" });
    expect(pending.total).toBe(2);
    // Counts describe the whole (pre-status-filter) set, so the UI can render
    // tab badges from one call.
    expect(pending.counts.pending).toBe(2);
    expect(pending.counts.approved).toBe(1);
    // Newest first by default.
    expect(pending.drafts[0]!.item_id).toBe("c");

    const asc = index.query({ status: "pending", order: "asc" });
    expect(asc.drafts[0]!.item_id).toBe("a");

    const paged = index.query({ status: "all", limit: 2, offset: 1 });
    expect(paged.drafts).toHaveLength(2);
    expect(paged.total).toBe(3);
  });

  it("filters by job, product and kind", async () => {
    const index = new DraftIndex(dir);
    await index.upsert(entry({ item_id: "a", job_id: "j1", product_id: 1, kind: "description" }));
    await index.upsert(entry({ item_id: "b", job_id: "j2", product_id: 2, kind: "image_generate" }));

    expect(index.query({ status: "all", jobId: "j2" }).total).toBe(1);
    expect(index.query({ status: "all", productId: 1 }).total).toBe(1);
    expect(index.query({ status: "all", kind: "description" }).total).toBe(1);
  });

  it("recovers from a corrupt index file instead of throwing", async () => {
    const index = new DraftIndex(dir);
    await index.upsert(entry());
    // Simulate a truncated write; metafields remain the source of truth.
    const { writeFileSync } = await import("fs");
    const { join } = await import("path");
    writeFileSync(join(dir, "drafts-index.json"), "{not json");
    const reopened = new DraftIndex(dir);
    expect(reopened.entries()).toEqual([]);
  });

  it("serialises concurrent mutations without losing writes", async () => {
    const index = new DraftIndex(dir);
    await Promise.all(
      Array.from({ length: 12 }, (_, i) => index.upsert(entry({ item_id: `i${i}` })))
    );
    expect(new DraftIndex(dir).entries()).toHaveLength(12);
  });

  it("removes an entry", async () => {
    const index = new DraftIndex(dir);
    await index.upsert(entry());
    await index.remove(1, "i1");
    expect(index.entries()).toHaveLength(0);
  });
});

describe("DraftStore.createDraftFromItem", () => {
  let dir: string;
  let cleanup: () => void;
  let bc: FakeBigCommerce;
  let store: DraftStore;

  beforeEach(() => {
    const t = tempDir();
    dir = t.dir;
    cleanup = t.cleanup;
    bc = new FakeBigCommerce();
    bc.addProduct({ id: 1, description: "Original", page_title: "Original title" });
    bc.addImage(1, { description: "Old alt" });
    store = new DraftStore({ bc: bc.asClient(), dataDir: dir });
  });
  afterEach(() => cleanup());

  it("stores the proposal plus a before-snapshot", async () => {
    const draft = await store.createDraftFromItem("job_1", "image_generate", completedItem());
    expect(draft.status).toBe("pending");
    expect(draft.images?.[0]!.url).toBe(IMAGE_URL);
    expect(draft.before?.description).toBe("Original");
    expect(draft.before?.image_alts?.[0]!.description).toBe("Old alt");
    expect(store.list({ status: "pending" }).total).toBe(1);
  });

  it("dedupes a redelivered webhook on bridge item id", async () => {
    await store.createDraftFromItem("job_1", "image_generate", completedItem());
    await store.createDraftFromItem("job_1", "image_generate", completedItem());
    expect(store.list({ status: "all" }).total).toBe(1);
    expect((await bc.listAllMetafields(1)).filter((m) => m.key.startsWith("draft_"))).toHaveLength(1);
  });

  it("refreshes a pending draft in place when the item is redelivered with new output", async () => {
    await store.createDraftFromItem("job_1", "image_generate", completedItem());
    const refreshed = await store.createDraftFromItem(
      "job_1",
      "image_generate",
      completedItem({
        result: { image_urls: ["https://static.fotohub.app/gen/b.png"], text: { alt_text: "New" } },
      })
    );
    expect(store.list({ status: "all" }).total).toBe(1);
    expect(refreshed.images?.[0]!.url).toBe("https://static.fotohub.app/gen/b.png");
    expect(refreshed.text?.alt_text).toBe("New");
    // The redelivery replaces the proposal but keeps the original created_at,
    // so the review queue does not reorder under a retry storm.
    expect(refreshed.created_at).toBe(store.list({ status: "all" }).drafts[0]!.created_at);
    expect(refreshed.updated_at).toBeTruthy();
  });

  it("keeps the before-snapshot from the first delivery on a redelivery", async () => {
    await store.createDraftFromItem("job_1", "image_generate", completedItem());
    // The live product changes between deliveries; the snapshot must still
    // describe what the merchant would be overwriting when they first saw it.
    await bc.asClient().updateProduct(1, { description: "Changed later" });
    const again = await store.createDraftFromItem("job_1", "image_generate", completedItem());
    expect(again.before?.description).toBe("Original");
  });

  it("does not refetch the product on a deduped redelivery", async () => {
    await store.createDraftFromItem("job_1", "image_generate", completedItem());
    const before = bc.calls.filter((c) => c.startsWith("getProduct:")).length;
    await store.createDraftFromItem("job_1", "image_generate", completedItem());
    expect(bc.calls.filter((c) => c.startsWith("getProduct:")).length).toBe(before);
  });

  it("treats the same item id under a different job as the same draft", async () => {
    // The bridge item id is the dedupe key on purpose: a resubmitted job that
    // reuses an item id must not double-write the same product.
    await store.createDraftFromItem("job_1", "image_generate", completedItem());
    await store.createDraftFromItem("job_2", "image_generate", completedItem());
    expect(store.list({ status: "all" }).total).toBe(1);
  });

  it("keeps the same item id on two products as two drafts", async () => {
    bc.addProduct({ id: 2, description: "Second" });
    await store.createDraftFromItem("job_1", "image_generate", completedItem());
    await store.createDraftFromItem(
      "job_1",
      "image_generate",
      completedItem({ external_id: "2" })
    );
    expect(store.list({ status: "all" }).total).toBe(2);
  });

  it("re-creates a draft whose metafield was deleted behind our back", async () => {
    await store.createDraftFromItem("job_1", "image_generate", completedItem());
    const mf = (await bc.listAllMetafields(1)).find((m) => m.key.startsWith("draft_"))!;
    await bc.asClient().deleteMetafield(1, mf.id);
    const again = await store.createDraftFromItem("job_1", "image_generate", completedItem());
    // A stale index entry must not make the draft permanently unreviewable: the
    // dedupe has to notice the metafield is gone and write a fresh one.
    expect(again.status).toBe("pending");
    const remade = (await bc.listAllMetafields(1)).filter((m) => m.key.startsWith("draft_"));
    expect(remade).toHaveLength(1);
    expect(remade[0]!.id).not.toBe(mf.id);
    expect(store.list({ status: "all" }).total).toBe(1);
  });

  it("never reopens an already-approved draft", async () => {
    await store.createDraftFromItem("job_1", "image_generate", completedItem());
    await store.approveDraft(1, "item_1");
    const again = await store.createDraftFromItem("job_1", "image_generate", completedItem());
    expect(again.status).toBe("approved");
  });

  it("rejects an external_id that is not a product id", async () => {
    await expect(
      store.createDraftFromItem("job_1", "image_generate", completedItem({ external_id: "abc" }))
    ).rejects.toThrow(/not a product id/);
  });
});

describe("DraftStore.approveDraft", () => {
  let dir: string;
  let cleanup: () => void;
  let bc: FakeBigCommerce;
  let store: DraftStore;

  beforeEach(async () => {
    const t = tempDir();
    dir = t.dir;
    cleanup = t.cleanup;
    bc = new FakeBigCommerce();
    bc.addProduct({ id: 1, description: "Original body", page_title: "Original title" });
    store = new DraftStore({ bc: bc.asClient(), dataDir: dir });
  });
  afterEach(() => cleanup());

  it("applies the draft and marks it approved", async () => {
    await store.createDraftFromItem("job_1", "image_generate", completedItem());
    const result = await store.approveDraft(1, "item_1");

    expect(result.applied_images).toBe(1);
    expect(bc.products.get(1)!.images).toHaveLength(1);
    const ref = await store.getDraft(1, "item_1");
    expect(ref?.draft.status).toBe("approved");
    expect(ref?.draft.applied_at).toBeTruthy();
    expect(store.list({ status: "approved" }).total).toBe(1);
  });

  it("is a no-op on a second approve and does not write twice", async () => {
    await store.createDraftFromItem("job_1", "image_generate", completedItem());
    await store.approveDraft(1, "item_1");
    const before = bc.countCalls("createProductImage");
    const second = await store.approveDraft(1, "item_1");

    expect(second.applied_images).toBe(1);
    expect(bc.countCalls("createProductImage")).toBe(before);
    expect(bc.products.get(1)!.images).toHaveLength(1);
  });

  it("rolls back created images when the apply fails part-way", async () => {
    await store.createDraftFromItem("job_1", "complete_listing", {
      ...completedItem(),
      result: {
        image_urls: [IMAGE_URL],
        text: { description: "New body", alt_text: "Alt" },
      },
    });

    // Image lands, then the product text PUT and the marker write both fail.
    bc.failOn("updateProduct:1", new BigCommerceApiError("field rejected", 422));
    bc.failOn("setMetafield:1:applied_item_1", new BigCommerceApiError("boom", 500));

    await expect(store.approveDraft(1, "item_1")).rejects.toBeInstanceOf(WriteBackFailedError);

    // The orphan image must be gone, or a retry would produce a duplicate.
    expect(bc.products.get(1)!.images).toHaveLength(0);
    const ref = await store.getDraft(1, "item_1");
    expect(ref?.draft.status).toBe("apply_failed");
    expect(ref?.draft.apply_error).toContain("rolled back 1 image");
    expect(ref?.draft.apply_attempts).toBe(1);
  });

  it("leaves no idempotency marker behind after a rollback, so a retry re-runs", async () => {
    await store.createDraftFromItem("job_1", "image_generate", completedItem());
    bc.failOn("setMetafield:1:applied_item_1", new BigCommerceApiError("boom", 500));
    await expect(store.approveDraft(1, "item_1")).rejects.toThrow();
    expect(await bc.getMetafield(1, "applied_item_1")).toBeNull();

    const retried = await store.retryFailedApply(1, "item_1");
    expect(retried.applied_images).toBe(1);
    expect(bc.products.get(1)!.images).toHaveLength(1);
  });

  it("refuses to approve a rejected draft", async () => {
    await store.createDraftFromItem("job_1", "image_generate", completedItem());
    // Persist a rejected state without deleting, to hit the guard.
    const ref = (await store.getDraft(1, "item_1"))!;
    await bc.setMetafield(
      1,
      ref.key,
      JSON.stringify({ ...ref.draft, status: "rejected" }),
      "fotohub"
    );
    await expect(store.approveDraft(1, "item_1")).rejects.toThrow(/rejected/);
  });

  it("refuses a concurrent approve while one is in flight", async () => {
    await store.createDraftFromItem("job_1", "image_generate", completedItem());
    const ref = (await store.getDraft(1, "item_1"))!;
    await bc.setMetafield(
      1,
      ref.key,
      JSON.stringify({ ...ref.draft, status: "applying" }),
      "fotohub"
    );
    await expect(store.approveDraft(1, "item_1")).rejects.toThrow(/already being applied/);
  });

  it("throws a clear error for an unknown draft", async () => {
    await expect(store.approveDraft(1, "nope")).rejects.toThrow(/Draft not found/);
  });
});

describe("DraftStore bulk operations", () => {
  let dir: string;
  let cleanup: () => void;
  let bc: FakeBigCommerce;
  let store: DraftStore;

  beforeEach(async () => {
    const t = tempDir();
    dir = t.dir;
    cleanup = t.cleanup;
    bc = new FakeBigCommerce();
    for (const id of [1, 2, 3]) bc.addProduct({ id });
    store = new DraftStore({ bc: bc.asClient(), dataDir: dir });
    for (const id of [1, 2, 3]) {
      await store.createDraftFromItem(
        "job_1",
        "image_generate",
        completedItem({ id: `item_${id}`, external_id: String(id) })
      );
    }
  });
  afterEach(() => cleanup());

  it("reports per-item outcomes instead of aborting on the first failure", async () => {
    bc.failOn("createProductImage:2", new BigCommerceApiError("nope", 422));

    const result = await store.bulkApprove([
      { product_id: 1, item_id: "item_1" },
      { product_id: 2, item_id: "item_2" },
      { product_id: 3, item_id: "item_3" },
    ]);

    expect(result.approved).toBe(2);
    expect(result.failed).toBe(1);
    const failure = result.results.find((r) => r.product_id === 2)!;
    expect(failure.ok).toBe(false);
    expect(failure.error).toBeTruthy();
    // Product 3 still got its image — one bad product must not poison the batch.
    expect(bc.products.get(3)!.images).toHaveLength(1);
  });

  it("aborts after a run of consecutive failures (auth/scope trouble)", async () => {
    for (const id of [1, 2]) {
      bc.failOn(`createProductImage:${id}`, new BigCommerceApiError("forbidden", 403));
    }
    const result = await store.bulkApprove(
      [
        { product_id: 1, item_id: "item_1" },
        { product_id: 2, item_id: "item_2" },
        { product_id: 3, item_id: "item_3" },
      ],
      { stopOnErrorCount: 2 }
    );
    expect(result.failed).toBe(2);
    expect(result.results).toHaveLength(2);
    expect(bc.products.get(3)!.images).toHaveLength(0);
  });

  it("bulk-rejects and clears the index entries", async () => {
    const result = await store.bulkReject([
      { product_id: 1, item_id: "item_1" },
      { product_id: 2, item_id: "item_2" },
    ]);
    expect(result.rejected).toBe(2);
    expect(store.list({ status: "all" }).total).toBe(1);
  });

  it("leaves the product untouched when a draft is rejected", async () => {
    await store.rejectDraft(1, "item_1");
    expect(bc.products.get(1)!.images).toHaveLength(0);
    expect(await store.getDraft(1, "item_1")).toBeNull();
  });
});

describe("DraftStore.reindexAll and cleanup", () => {
  let dir: string;
  let cleanup: () => void;
  let bc: FakeBigCommerce;
  let store: DraftStore;

  beforeEach(async () => {
    const t = tempDir();
    dir = t.dir;
    cleanup = t.cleanup;
    bc = new FakeBigCommerce();
    bc.addProduct({ id: 1, name: "Widget" });
    store = new DraftStore({ bc: bc.asClient(), dataDir: dir });
    await store.createDraftFromItem("job_1", "image_generate", completedItem());
  });
  afterEach(() => cleanup());

  it("rebuilds the index from the store-wide metafield endpoint", async () => {
    // Wipe the local cache; the metafields are the source of truth.
    await store.index.replaceAll([]);
    expect(store.list({ status: "all" }).total).toBe(0);

    const result = await store.reindexAll();
    expect(result.mode).toBe("store");
    expect(result.indexed).toBe(1);
    const page = store.list({ status: "all" });
    expect(page.total).toBe(1);
    expect(page.drafts[0]!.product_name).toBe("Widget");
  });

  it("keeps pending drafts and removes only aged approved ones", async () => {
    await store.approveDraft(1, "item_1");
    // Backdate the entry past the retention window.
    await store.index.mutate((entries) =>
      entries.map((e) => ({ ...e, updated_at: "2020-01-01T00:00:00.000Z" }))
    );

    const dryRun = await store.cleanup({ retentionDays: 30, dryRun: true });
    expect(dryRun.removed).toBe(1);
    expect(store.list({ status: "all" }).total).toBe(1);

    const real = await store.cleanup({ retentionDays: 30 });
    expect(real.removed).toBe(1);
    expect(real.errors).toHaveLength(0);
    expect(store.list({ status: "all" }).total).toBe(0);
    // The idempotency marker survives cleanup so a stale webhook cannot re-apply.
    expect(await bc.getMetafield(1, "applied_item_1")).not.toBeNull();
  });

  it("never removes a pending draft", async () => {
    await store.index.mutate((entries) =>
      entries.map((e) => ({ ...e, updated_at: "2020-01-01T00:00:00.000Z" }))
    );
    const result = await store.cleanup({ retentionDays: 1 });
    expect(result.removed).toBe(0);
    expect(store.list({ status: "pending" }).total).toBe(1);
  });

  it("drops an index entry whose metafield already vanished", async () => {
    await store.approveDraft(1, "item_1");
    const ref = (await store.getDraft(1, "item_1"))!;
    await bc.deleteMetafield(1, ref.metafield_id);
    await store.index.mutate((entries) =>
      entries.map((e) => ({ ...e, updated_at: "2020-01-01T00:00:00.000Z" }))
    );
    const result = await store.cleanup({ retentionDays: 1 });
    expect(result.removed).toBe(1);
    expect(result.errors).toHaveLength(0);
  });
});

describe("DraftStore with a custom WriteBack", () => {
  it("honours an injected write-back host allowlist", async () => {
    const t = tempDir();
    try {
      const bc = new FakeBigCommerce();
      bc.addProduct({ id: 1 });
      const store = new DraftStore({
        bc: bc.asClient(),
        dataDir: t.dir,
        writeBack: new WriteBack({
          bc: bc.asClient(),
          allowedImageHosts: ["my.cdn.example"],
        }),
      });
      await store.createDraftFromItem("job_1", "image_generate", {
        ...completedItem(),
        result: { image_urls: ["https://my.cdn.example/a.png"] },
      });
      const result = await store.approveDraft(1, "item_1");
      expect(result.applied_images).toBe(1);
    } finally {
      t.cleanup();
    }
  });
});
