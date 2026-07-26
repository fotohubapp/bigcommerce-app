/**
 * Quickstart: the core workflows of @fotohub/bigcommerce.
 *
 * Env required:
 *   BC_STORE_HASH     — BigCommerce store hash
 *   BC_ACCESS_TOKEN   — store-level API account token (Products: modify scope)
 *   FOTOHUB_API_KEY   — fh_live_* key from fotohub.app/dashboard/api
 *
 * Run: npx ts-node examples/quickstart.ts
 *
 * Nothing here writes to a live product: every workflow lands in the draft
 * store, and only approveDraft() applies a draft. The approve calls at the end
 * are commented out on purpose.
 */

import {
  BigCommerceClient,
  CommerceBridgeClient,
  DraftStore,
  InsufficientCreditsError,
  ProductContextBuilder,
  Workflows,
  type BatchHandle,
} from "../src";

/** Poll every chunk of a batch to completion, logging progress. */
async function follow(batch: BatchHandle, label: string): Promise<void> {
  console.log(
    `${label}: batch ${batch.batchId} — ${batch.totalItems} items, ` +
      `${batch.estimatedCredits} credits, ${batch.handles.length} chunk(s)`
  );
  for (const handle of batch.handles) {
    const final = await handle.onProgress((state) => {
      console.log(
        `  ${label} ${handle.jobId}: ${state.status} ${state.done_items}/${state.total_items}`
      );
    });
    if (final.failed_items > 0) {
      const { requeued } = await handle.retryFailed();
      console.log(`  ${label}: requeued ${requeued} failed item(s)`);
      await handle.waitForCompletion();
    }
  }
  const collected = await batch.collectDrafts();
  console.log(`${label}: ${collected.length} draft(s) waiting for review`);
}

async function main(): Promise<void> {
  const storeHash = process.env["BC_STORE_HASH"];
  const accessToken = process.env["BC_ACCESS_TOKEN"];
  const apiKey = process.env["FOTOHUB_API_KEY"];
  if (!storeHash || !accessToken || !apiKey) {
    throw new Error("Set BC_STORE_HASH, BC_ACCESS_TOKEN and FOTOHUB_API_KEY first");
  }

  const bc = new BigCommerceClient({ storeHash, accessToken });
  const bridge = new CommerceBridgeClient({ apiKey });

  /* ---- 1. Validate credentials -------------------------------------- */

  const balance = await bridge.getBalance();
  console.log(`Credits available: ${balance.available_credits}`);

  const health = await bc.healthCheck();
  if (!health.ok) throw new Error(`BigCommerce rejected the token: ${health.error}`);
  console.log(`Catalog size: ${health.catalogSize ?? "unknown"}`);

  /* ---- 2. Register (or reuse) the bridge connection ------------------ */

  const connections = await bridge.listConnections();
  const connection =
    connections.find((c) => c.platform === "bigcommerce") ??
    (await bridge.createConnection({
      platform: "bigcommerce",
      store_url: `https://store-${storeHash}.mybigcommerce.com`,
      store_name: "My Store",
    }));
  console.log(`Connection: ${connection.id}`);

  const store = await bc.getStoreInfo().catch(() => ({ currency: undefined }));
  const drafts = new DraftStore({ bc });
  const workflows = new Workflows({
    bc,
    bridge,
    connectionId: connection.id,
    drafts,
    ...(store.currency ? { currency: store.currency } : {}),
  });

  /* ---- 3. Browse the catalog ---------------------------------------- */

  // Products that are available, thin on copy and short on photos.
  const page = await bc.getProductsForPicker({
    availability: "available",
    maxDescriptionLength: 50,
    maxImages: 3,
    limit: 5,
  });
  const productIds = page.products.map((p) => p.id);
  console.log(`Selected ${productIds.length} of ${page.pagination.total} products:`, productIds);
  if (productIds.length === 0) {
    console.log("Nothing to do — the catalog already has copy and photos.");
    return;
  }

  // What the copywriter will actually receive for the first product.
  const { byId } = await bc.getCategoryTree();
  const builder = ProductContextBuilder.fromCatalog(byId, await bc.getBrands(), {
    ...(store.currency ? { currency: store.currency } : {}),
  });
  const sample = await bc.getProduct(productIds[0]!);
  console.log("Context for the first product:", builder.build(sample));

  /* ---- 4. Preflight the cost before committing ----------------------- */

  const estimate = await bridge.estimate({
    kind: "image_generate",
    model: "seedream-5-0-260128",
    num_items: productIds.length,
    options: { num_images: 2 },
  });
  console.log(
    `Image batch would cost ${estimate.total_credits} credits ` +
      `(${estimate.credits_per_item}/item, ${estimate.available_credits} available)`
  );
  if (!estimate.sufficient) {
    console.log("Not enough credits — top up at fotohub.app/dashboard/billing");
    return;
  }

  /* ---- 5. Workflow: bulk product photos ----------------------------- */

  try {
    const images = await workflows.bulkImages(
      { productIds },
      {
        model: "seedream-5-0-260128",
        num_images: 2,
        aspect_ratio: "1:1",
        // Any slug from bridge.getPresets({ category: "background" }).
        presetSlug: "studio-white",
      }
    );
    await follow(images, "photos");
  } catch (err) {
    if (err instanceof InsufficientCreditsError) {
      console.error(
        `Not enough credits: need ${err.requiredCredits}, have ${err.availableCredits}`
      );
    } else throw err;
  }

  /* ---- 6. Workflow: SEO copy, selected by filter -------------------- */

  // A selector can be a filter instead of an id list — the workflow resolves it,
  // chunks at 500 items and persists a job record per chunk.
  const descriptions = await workflows.bulkDescriptions(
    { filter: { maxDescriptionLength: 120, availability: "available" }, cap: 50 },
    {
      language: "en",
      tone: "professional",
      brand_rules: "Friendly but expert. No superlatives.",
    }
  );
  await follow(descriptions, "descriptions");

  /* ---- 7. Workflow: background removal + alt text ------------------- */

  const cutouts = await workflows.bulkBackgroundRemoval({ productIds });
  await follow(cutouts, "cutouts");

  const altText = await workflows.bulkAltText({ productIds }, { language: "en" });
  await follow(altText, "alt-text");

  /* ---- 8. Workflow: complete listing (images + copy in one job) ----- */

  const listing = await workflows.completeListing(
    { productIds: [productIds[0]!] },
    { model: "seedream-5-0-260128", num_images: 1, language: "en", tone: "luxury" }
  );
  await follow(listing, "listing");

  /* ---- 9. Review — the only step that writes to live products ------- */

  // Listing reads the local index, so this costs no API calls.
  const pending = drafts.list({ status: "pending", limit: 100 });
  console.log(`\n${pending.total} draft(s) pending review:`);
  for (const entry of pending.drafts) {
    console.log(
      `  product ${entry.product_id} (${entry.product_name ?? "?"}): ${entry.kind}` +
        `${entry.has_images ? ", images" : ""}${entry.has_text ? ", text" : ""}`
    );
  }

  // A merchant compares before/after in the UI first. To apply one:
  // const first = pending.drafts[0];
  // if (first) await drafts.approveDraft(first.product_id, first.item_id);

  // Or apply many, with per-item error reporting:
  // const result = await drafts.bulkApprove(
  //   pending.drafts.map((d) => ({ product_id: d.product_id, item_id: d.item_id })),
  //   { setThumbnail: true, stopOnErrorCount: 5 }
  // );
  // console.log(`approved ${result.approved}, failed ${result.failed}`);

  /* ---- 10. Housekeeping --------------------------------------------- */

  // Drop approved/rejected drafts older than the retention window.
  const swept = await drafts.cleanup({ retentionDays: 30, dryRun: true });
  console.log(`Retention sweep would remove ${swept.removed} draft(s)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
