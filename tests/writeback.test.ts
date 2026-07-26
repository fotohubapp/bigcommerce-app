/**
 * Write-back: URL validation (SSRF surface), idempotency, and the failure
 * signalling that lets the draft store roll a partial write back.
 */

import { describe, expect, it } from "vitest";
import { WriteBack, validateImageUrl, isRemoteFetchFailure } from "../src/writeback";
import {
  BigCommerceApiError,
  WriteBackFailedError,
  type DraftRecord,
  type ItemResultText,
} from "../src/types";
import { FakeBigCommerce } from "./fake-bc";

const ALLOWED = "https://static.fotohub.app/gen/out.png";

function draft(overrides: Partial<DraftRecord> = {}): DraftRecord {
  return {
    item_id: "item_1",
    job_id: "job_1",
    kind: "image_generate",
    product_id: 1,
    status: "pending",
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

describe("validateImageUrl", () => {
  it("accepts an allowlisted https host", () => {
    expect(validateImageUrl(ALLOWED).ok).toBe(true);
  });

  it("accepts a subdomain of an allowlisted host", () => {
    expect(validateImageUrl("https://eu.static.fotohub.app/a.png").ok).toBe(true);
  });

  it("rejects http", () => {
    const result = validateImageUrl("http://static.fotohub.app/a.png");
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("https");
  });

  it("rejects embedded credentials", () => {
    const result = validateImageUrl("https://user:pass@static.fotohub.app/a.png");
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("credentials");
  });

  it("rejects a non-443 port", () => {
    expect(validateImageUrl("https://static.fotohub.app:8443/a.png").ok).toBe(false);
  });

  it("rejects a host outside the allowlist", () => {
    const result = validateImageUrl("https://evil.example/a.png");
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("host not allowed");
  });

  it("rejects a lookalike host that merely ends with the allowed name", () => {
    // "notfotohub.app" must not pass an endsWith check without the dot.
    expect(validateImageUrl("https://notfotohub.app/a.png").ok).toBe(false);
    expect(validateImageUrl("https://fotohub.app.evil.com/a.png").ok).toBe(false);
  });

  it("rejects private and loopback literals even if allowlisted explicitly", () => {
    for (const host of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "localhost",
      "[::1]",
    ]) {
      const url = host.startsWith("[") ? `https://${host}/a.png` : `https://${host}/a.png`;
      expect(validateImageUrl(url, [host.replace(/[[\]]/g, "")]).ok).toBe(false);
    }
  });

  it("rejects the cloud metadata address specifically", () => {
    // The classic SSRF target; must fail even when someone allowlists it.
    expect(validateImageUrl("https://169.254.169.254/latest/meta-data/", ["169.254.169.254"]).ok)
      .toBe(false);
  });

  it("rejects a malformed URL", () => {
    expect(validateImageUrl("not a url").ok).toBe(false);
    expect(validateImageUrl("").ok).toBe(false);
  });

  it("honours a custom allowlist", () => {
    expect(validateImageUrl("https://my.cdn.example/a.png", ["my.cdn.example"]).ok).toBe(true);
  });
});

describe("isRemoteFetchFailure", () => {
  it("recognises BigCommerce's image_url fetch complaints", () => {
    expect(
      isRemoteFetchFailure(
        new BigCommerceApiError("bad", 422, { title: "The image_url could not be downloaded" })
      )
    ).toBe(true);
  });

  it("ignores unrelated errors and statuses", () => {
    expect(isRemoteFetchFailure(new BigCommerceApiError("nope", 500))).toBe(false);
    expect(isRemoteFetchFailure(new BigCommerceApiError("name too long", 422, { title: "name" })))
      .toBe(false);
    expect(isRemoteFetchFailure(new Error("network"))).toBe(false);
  });
});

describe("WriteBack.toProductUpdate / deriveSearchKeywords", () => {
  it("maps copy onto product fields without renaming the product", () => {
    const text: ItemResultText = {
      title: "New Title",
      description: "<p>Body</p>",
      meta_title: "SEO Title",
      meta_description: "Meta text",
    };
    const update = WriteBack.toProductUpdate(text);
    expect(update.description).toBe("<p>Body</p>");
    expect(update.page_title).toBe("SEO Title");
    expect(update.meta_description).toBe("Meta text");
    // `name` is never touched — merchants rely on the catalog name.
    expect("name" in update).toBe(false);
  });

  it("falls back to the title for page_title", () => {
    expect(WriteBack.toProductUpdate({ title: "Only Title" }).page_title).toBe("Only Title");
  });

  it("skips the description when overwrite is disabled", () => {
    const update = WriteBack.toProductUpdate(
      { description: "New body" },
      { overwriteDescription: false }
    );
    expect(update.description).toBeUndefined();
  });

  it("clips overlong SEO fields to the BigCommerce limits", () => {
    const update = WriteBack.toProductUpdate({
      meta_title: "T".repeat(400),
      meta_description: "D".repeat(400),
    });
    expect(update.page_title!.length).toBeLessThanOrEqual(255);
    expect(update.meta_description!.length).toBeLessThanOrEqual(255);
  });

  it("derives de-duplicated keywords and drops stop words", () => {
    const keywords = WriteBack.deriveSearchKeywords({
      meta_description: "The lightweight trail running shoe with lightweight cushioning",
    });
    expect(keywords).toBeTruthy();
    const parts = keywords!.split(",");
    expect(parts).not.toContain("the");
    expect(parts).not.toContain("with");
    expect(new Set(parts).size).toBe(parts.length);
  });

  it("returns undefined when there is no source copy", () => {
    expect(WriteBack.deriveSearchKeywords({})).toBeUndefined();
    expect(WriteBack.deriveSearchKeywords({ meta_description: "a of to" })).toBeUndefined();
  });
});

describe("WriteBack.applyDraft — images", () => {
  it("creates images via the native remote fetch and records the marker", async () => {
    const bc = new FakeBigCommerce();
    bc.addProduct({ id: 1 });
    const wb = new WriteBack({ bc: bc.asClient() });

    const result = await wb.applyDraft(
      draft({ images: [{ url: ALLOWED, alt_text: "A shoe" }] })
    );

    expect(result.created_image_ids).toHaveLength(1);
    expect(result.skipped_idempotent).toBeUndefined();
    expect(bc.products.get(1)!.images[0]!.description).toBe("A shoe");
    // The marker keyed by bridge item id is what makes a retry a no-op.
    expect(await bc.getMetafield(1, "applied_item_1")).not.toBeNull();
  });

  it("is idempotent: a second apply writes nothing and reports it", async () => {
    const bc = new FakeBigCommerce();
    bc.addProduct({ id: 1 });
    const wb = new WriteBack({ bc: bc.asClient() });
    const d = draft({ images: [{ url: ALLOWED }] });

    const first = await wb.applyDraft(d);
    const before = bc.countCalls("createProductImage");
    const second = await wb.applyDraft(d);

    expect(second.skipped_idempotent).toBe(true);
    expect(second.created_image_ids).toEqual(first.created_image_ids);
    expect(bc.countCalls("createProductImage")).toBe(before);
    expect(bc.products.get(1)!.images).toHaveLength(1);
  });

  it("re-applies after the marker is cleared", async () => {
    const bc = new FakeBigCommerce();
    bc.addProduct({ id: 1 });
    const wb = new WriteBack({ bc: bc.asClient() });
    const d = draft({ images: [{ url: ALLOWED }] });

    await wb.applyDraft(d);
    await wb.clearAppliedMarker(1, "item_1");
    const again = await wb.applyDraft(d);

    expect(again.skipped_idempotent).toBeUndefined();
    expect(bc.products.get(1)!.images).toHaveLength(2);
  });

  it("fails loudly when every image URL is rejected", async () => {
    const bc = new FakeBigCommerce();
    bc.addProduct({ id: 1 });
    const wb = new WriteBack({ bc: bc.asClient() });

    // A silent success here would mark the draft approved with nothing applied.
    const error = await wb
      .applyDraft(draft({ images: [{ url: "https://evil.example/x.png" }] }))
      .catch((e) => e);

    expect(error).toBeInstanceOf(WriteBackFailedError);
    expect(error.message).toContain("None of the 1 generated image(s) could be written");
    expect(error.message).toContain("host not allowed");
    expect(await bc.getMetafield(1, "applied_item_1")).toBeNull();
  });

  it("carries the partial result when a later step fails", async () => {
    const bc = new FakeBigCommerce();
    bc.addProduct({ id: 1 });
    const wb = new WriteBack({ bc: bc.asClient() });
    // The image lands, then the marker write blows up.
    bc.failOn("setMetafield:1:applied_item_1", new BigCommerceApiError("boom", 500));

    const error = await wb
      .applyDraft(draft({ images: [{ url: ALLOWED }] }))
      .catch((e) => e);

    expect(error).toBeInstanceOf(WriteBackFailedError);
    expect(error.partial.created_image_ids).toHaveLength(1);
    expect(error.message).toContain("idempotency marker");
  });

  it("respects maxImages and warns about the remainder", async () => {
    const bc = new FakeBigCommerce();
    bc.addProduct({ id: 1 });
    const wb = new WriteBack({ bc: bc.asClient() });

    const result = await wb.applyDraft(
      draft({
        images: [
          { url: `${ALLOWED}?1` },
          { url: `${ALLOWED}?2` },
          { url: `${ALLOWED}?3` },
        ],
      }),
      { maxImages: 2 }
    );

    expect(result.created_image_ids).toHaveLength(2);
    expect(result.warnings.join(" ")).toContain("first 2");
  });

  it("routes a variant-scoped image to the variant", async () => {
    const bc = new FakeBigCommerce();
    bc.addProduct({ id: 1 });
    const wb = new WriteBack({ bc: bc.asClient() });

    const result = await wb.applyDraft(
      draft({ images: [{ url: ALLOWED, variant_id: 42 }] })
    );

    expect(result.updated_variant_ids).toEqual([42]);
    expect(result.created_image_ids).toHaveLength(0);
    expect(bc.countCalls("setVariantImage:1:42")).toBe(1);
  });

  it("deletes replaced images only when asked", async () => {
    const bc = new FakeBigCommerce();
    bc.addProduct({ id: 1 });
    const old = bc.addImage(1);
    const wb = new WriteBack({ bc: bc.asClient() });

    await wb.applyDraft(
      draft({ images: [{ url: ALLOWED, replaces_image_id: old.id }] }),
      { deleteReplaced: true }
    );

    expect(bc.products.get(1)!.images.some((i) => i.id === old.id)).toBe(false);
  });

  it("treats a failed replacement delete as a warning, not a failure", async () => {
    const bc = new FakeBigCommerce();
    bc.addProduct({ id: 1 });
    const wb = new WriteBack({ bc: bc.asClient() });
    bc.failOn("deleteProductImage", new BigCommerceApiError("gone", 404));

    const result = await wb.applyDraft(
      draft({ images: [{ url: ALLOWED, replaces_image_id: 999 }] }),
      { deleteReplaced: true }
    );

    expect(result.created_image_ids).toHaveLength(1);
    expect(result.warnings.join(" ")).toContain("could not delete replaced image");
  });
});

describe("WriteBack.applyDraft — text", () => {
  it("writes description, SEO fields and keywords in one PUT", async () => {
    const bc = new FakeBigCommerce();
    bc.addProduct({ id: 1 });
    const wb = new WriteBack({ bc: bc.asClient() });

    const result = await wb.applyDraft(
      draft({
        kind: "description",
        text: {
          description: "<p>Full body copy</p>",
          meta_title: "Page Title",
          meta_description: "A concise summary of the running shoe product",
        },
      })
    );

    const product = bc.products.get(1)!;
    expect(product.description).toBe("<p>Full body copy</p>");
    expect(product.page_title).toBe("Page Title");
    expect(result.updated_fields).toContain("description");
    expect(result.updated_fields).toContain("search_keywords");
    expect(bc.countCalls("updateProduct:1")).toBe(1);
  });

  it("applies alt text to existing images for an alt_text job", async () => {
    const bc = new FakeBigCommerce();
    bc.addProduct({ id: 1 });
    bc.addImage(1);
    bc.addImage(1);
    const wb = new WriteBack({ bc: bc.asClient() });

    const result = await wb.applyDraft(
      draft({ kind: "alt_text", text: { alt_text: "Trail shoe on rock" } })
    );

    expect(result.updated_image_ids).toHaveLength(2);
    expect(bc.products.get(1)!.images.every((i) => i.description === "Trail shoe on rock")).toBe(
      true
    );
  });

  it("skips an image whose alt text already matches", async () => {
    const bc = new FakeBigCommerce();
    bc.addProduct({ id: 1 });
    bc.addImage(1, { description: "Already set" });
    bc.addImage(1);
    const wb = new WriteBack({ bc: bc.asClient() });

    const result = await wb.applyDraft(
      draft({ kind: "alt_text", text: { alt_text: "Already set" } })
    );

    expect(result.updated_image_ids).toHaveLength(1);
  });

  it("writes FAQ and normalises fenced JSON-LD into metafields", async () => {
    const bc = new FakeBigCommerce();
    bc.addProduct({ id: 1 });
    const wb = new WriteBack({ bc: bc.asClient() });

    await wb.applyDraft(
      draft({
        kind: "complete_listing",
        text: {
          description: "Body",
          faq: [{ question: "Q?", answer: "A." }],
          json_ld: '```json\n{"@type":"Product","name":"X"}\n```',
        },
      })
    );

    const faq = await bc.getMetafield(1, "faq");
    expect(JSON.parse(faq!.value)[0].question).toBe("Q?");
    const jsonLd = await bc.getMetafield(1, "json_ld");
    // The fence and any script tags must be gone, leaving parseable JSON.
    expect(jsonLd!.value.startsWith("{")).toBe(true);
    expect(JSON.parse(jsonLd!.value)["@type"]).toBe("Product");
  });

  it("skips structured data when disabled", async () => {
    const bc = new FakeBigCommerce();
    bc.addProduct({ id: 1 });
    const wb = new WriteBack({ bc: bc.asClient() });

    await wb.applyDraft(
      draft({ text: { description: "Body", faq: "text faq" } }),
      { structuredData: false }
    );

    expect(await bc.getMetafield(1, "faq")).toBeNull();
  });

  it("fails when a text-only draft writes nothing at all", async () => {
    const bc = new FakeBigCommerce();
    bc.addProduct({ id: 1 });
    const wb = new WriteBack({ bc: bc.asClient() });
    bc.failOn("updateProduct:1", new BigCommerceApiError("rejected", 422));

    const error = await wb
      .applyDraft(draft({ kind: "description", text: { description: "Body" } }))
      .catch((e) => e);

    expect(error).toBeInstanceOf(WriteBackFailedError);
    expect(await bc.getMetafield(1, "applied_item_1")).toBeNull();
  });

  it("rejects a draft with nothing to apply", async () => {
    const bc = new FakeBigCommerce();
    bc.addProduct({ id: 1 });
    const wb = new WriteBack({ bc: bc.asClient() });
    await expect(wb.applyDraft(draft())).rejects.toBeInstanceOf(WriteBackFailedError);
  });

  it("honours options.text=false so an image job leaves copy alone", async () => {
    const bc = new FakeBigCommerce();
    bc.addProduct({ id: 1, description: "Original" });
    const wb = new WriteBack({ bc: bc.asClient() });

    await wb.applyDraft(
      draft({ images: [{ url: ALLOWED }], text: { description: "Replacement" } }),
      { text: false }
    );

    expect(bc.products.get(1)!.description).toBe("Original");
  });
});

describe("WriteBack.rollback", () => {
  it("deletes created images and restores the text snapshot", async () => {
    const bc = new FakeBigCommerce();
    bc.addProduct({ id: 1, description: "Original body", page_title: "Original title" });
    const wb = new WriteBack({ bc: bc.asClient() });

    const applied = await wb.applyDraft(
      draft({
        images: [{ url: ALLOWED }],
        text: { description: "New body", meta_title: "New title" },
        before: { description: "Original body", page_title: "Original title" },
      })
    );
    expect(bc.products.get(1)!.description).toBe("New body");

    const rolled = await wb.rollback(
      draft({
        before: { description: "Original body", page_title: "Original title" },
      }),
      applied
    );

    expect(rolled.removed_images).toEqual(applied.created_image_ids);
    expect(bc.products.get(1)!.images).toHaveLength(0);
    expect(bc.products.get(1)!.description).toBe("Original body");
    expect(bc.products.get(1)!.page_title).toBe("Original title");
  });

  it("restores image alt text from the snapshot", async () => {
    const bc = new FakeBigCommerce();
    bc.addProduct({ id: 1 });
    const image = bc.addImage(1, { description: "Old alt" });
    const wb = new WriteBack({ bc: bc.asClient() });

    const applied = await wb.applyDraft(
      draft({ kind: "alt_text", text: { alt_text: "New alt" } })
    );
    expect(bc.products.get(1)!.images[0]!.description).toBe("New alt");

    await wb.rollback(
      draft({ before: { image_alts: [{ id: image.id, description: "Old alt" }] } }),
      applied
    );

    expect(bc.products.get(1)!.images[0]!.description).toBe("Old alt");
  });

  it("reports warnings rather than throwing when a delete fails", async () => {
    const bc = new FakeBigCommerce();
    bc.addProduct({ id: 1 });
    const wb = new WriteBack({ bc: bc.asClient() });

    const rolled = await wb.rollback(draft(), {
      product_id: 1,
      created_image_ids: [999_999],
      updated_image_ids: [],
      updated_fields: [],
      metafields: [],
      updated_variant_ids: [],
      warnings: [],
    });

    expect(rolled.removed_images).toHaveLength(0);
    expect(rolled.warnings).toHaveLength(1);
  });
});
