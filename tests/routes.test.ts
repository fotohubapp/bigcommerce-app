/**
 * Route-level input handling: query -> ProductQuery translation, job-option
 * whitelisting (untrusted values must never reach the bridge verbatim) and the
 * picker row shape the UI depends on.
 */

import { describe, expect, it } from "vitest";
import { parseJobOptions, parseProductQuery, registerRoutes, toPickerRow } from "../src/routes";
import { registerWebhookRoutes } from "../src/webhook-routes";
import { AppContext } from "../src/app-context";
import { ConfigStore } from "../src/config-store";
import { Router } from "../src/http";
import type { BCProduct } from "../src/types";
import { tempDir } from "./helpers";

const q = (search: string): URLSearchParams => new URLSearchParams(search);

/** A router with the real route table, for collision checks. */
function realRouter(): { router: Router; cleanup: () => void } {
  const t = tempDir();
  const router = new Router();
  const ctx = new AppContext({
    config: new ConfigStore(t.dir),
    dataDir: t.dir,
    env: {},
  });
  registerRoutes(router, {
    ctx,
    csrfToken: () => "t".repeat(64),
    startedAt: Date.now(),
    version: "test",
  });
  registerWebhookRoutes(router, { ctx });
  return { router, cleanup: t.cleanup };
}

describe("route table", () => {
  it("resolves literal paths ahead of colliding param paths", () => {
    const { router, cleanup } = realRouter();
    try {
      // The router returns the first matching pattern, so a literal segment
      // that also matches a ":param" route must be registered first.
      const collisions: Array<[string, string, string]> = [
        ["GET", "/api/products/ids", "/api/products/ids"],
        ["GET", "/api/products/42", "/api/products/:id"],
      ];
      for (const [method, path, expected] of collisions) {
        const match = router.match(method, path);
        expect(match && "route" in match ? match.route.path : null).toBe(expected);
      }
    } finally {
      cleanup();
    }
  });

  it("routes every draft action to its own handler, not a sibling", () => {
    const { router, cleanup } = realRouter();
    try {
      for (const [path, expected] of [
        ["/api/drafts/reindex", "/api/drafts/reindex"],
        ["/api/drafts/bulk-approve", "/api/drafts/bulk-approve"],
        ["/api/drafts/bulk-reject", "/api/drafts/bulk-reject"],
        ["/api/drafts/approve-all", "/api/drafts/approve-all"],
        ["/api/drafts/cleanup", "/api/drafts/cleanup"],
      ] as const) {
        const match = router.match("POST", path);
        expect(match && "route" in match ? match.route.path : null).toBe(expected);
      }
      // Two-segment draft routes still reach the per-draft handlers.
      const approve = router.match("POST", "/api/drafts/42/item_x/approve");
      expect(approve && "route" in approve ? approve.route.path : null).toBe(
        "/api/drafts/:productId/:itemId/approve"
      );
    } finally {
      cleanup();
    }
  });

  it("keeps /api/schedules/tick from matching /api/schedules/:id", () => {
    const { router, cleanup } = realRouter();
    try {
      const tick = router.match("POST", "/api/schedules/tick");
      expect(tick && "route" in tick ? tick.route.path : null).toBe("/api/schedules/tick");
      // :id only accepts PUT/DELETE, so a POST to an id is a method mismatch.
      const put = router.match("PUT", "/api/schedules/sch_1");
      expect(put && "route" in put ? put.route.path : null).toBe("/api/schedules/:id");
    } finally {
      cleanup();
    }
  });

  it("keeps /api/jobs/resume from matching /api/jobs/:id", () => {
    const { router, cleanup } = realRouter();
    try {
      const resume = router.match("POST", "/api/jobs/resume");
      expect(resume && "route" in resume ? resume.route.path : null).toBe("/api/jobs/resume");
    } finally {
      cleanup();
    }
  });

  it("marks only the webhook routes public and raw", () => {
    const { router, cleanup } = realRouter();
    try {
      const publicRoutes = router.routes.filter((r) => r.public).map((r) => r.path);
      expect(publicRoutes.sort()).toEqual(["/webhooks/bigcommerce", "/webhooks/fotohub"]);
      // Raw bodies are needed for HMAC verification and nowhere else.
      const rawRoutes = router.routes.filter((r) => r.raw).map((r) => r.path);
      expect(rawRoutes.sort()).toEqual(["/webhooks/bigcommerce", "/webhooks/fotohub"]);
    } finally {
      cleanup();
    }
  });

  it("exposes no mutating /api route without CSRF protection", () => {
    const { router, cleanup } = realRouter();
    try {
      const unprotected = router.routes.filter(
        (r) => r.path.startsWith("/api/") && r.method !== "GET" && r.public
      );
      expect(unprotected).toEqual([]);
    } finally {
      cleanup();
    }
  });
});

describe("parseProductQuery", () => {
  it("defaults to a modest page size", () => {
    const query = parseProductQuery(q(""));
    expect(query.limit).toBe(25);
    expect(query.page).toBe(1);
    expect(query.include).toContain("images");
  });

  it("clamps limit and page into safe ranges", () => {
    expect(parseProductQuery(q("limit=9999")).limit).toBe(250);
    expect(parseProductQuery(q("limit=0")).limit).toBe(1);
    expect(parseProductQuery(q("limit=abc")).limit).toBe(25);
    expect(parseProductQuery(q("page=-5")).page).toBe(1);
  });

  it("passes server-side filters through", () => {
    const query = parseProductQuery(
      q(
        "keyword=shoe&categories=1,2,x&brand_id=7&availability=available&is_visible=1&sku=AB-1&type=physical"
      )
    );
    expect(query.keyword).toBe("shoe");
    expect(query.categories).toEqual([1, 2]);
    expect(query.brandId).toBe(7);
    expect(query.availability).toBe("available");
    expect(query.isVisible).toBe(true);
    expect(query.sku).toBe("AB-1");
    expect(query.type).toBe("physical");
  });

  it("drops an invalid availability, type, sort and direction", () => {
    const query = parseProductQuery(
      q("availability=whatever&type=weird&sort=DROP TABLE&direction=sideways")
    );
    expect(query.availability).toBeUndefined();
    expect(query.type).toBeUndefined();
    // Only whitelisted sort columns reach the API, so no injection is possible.
    expect(query.sort).toBeUndefined();
    expect(query.direction).toBeUndefined();
  });

  it("accepts a whitelisted sort column", () => {
    const query = parseProductQuery(q("sort=date_modified&direction=desc"));
    expect(query.sort).toBe("date_modified");
    expect(query.direction).toBe("desc");
  });

  it("parses price and inventory windows and drops negatives", () => {
    const query = parseProductQuery(q("price_min=10.5&price_max=99&inventory_min=1&inventory_max=5"));
    expect(query.priceMin).toBe(10.5);
    expect(query.priceMax).toBe(99);
    expect(query.inventoryMin).toBe(1);
    expect(query.inventoryMax).toBe(5);
    expect(parseProductQuery(q("price_min=-4")).priceMin).toBeUndefined();
  });

  it("drops an unparseable date bound", () => {
    expect(parseProductQuery(q("date_modified_min=yesterday")).dateModifiedMin).toBeUndefined();
    expect(parseProductQuery(q("date_modified_min=2026-01-01")).dateModifiedMin).toBe("2026-01-01");
  });

  it("maps missing_description onto the client-side length filter", () => {
    expect(parseProductQuery(q("missing_description=1")).maxDescriptionLength).toBe(20);
    expect(parseProductQuery(q("max_description_length=500")).maxDescriptionLength).toBe(500);
  });

  it("implies requireImage when filtering on missing alt text", () => {
    // Asking for "images missing alt" is meaningless for products with no image.
    const query = parseProductQuery(q("missing_alt_text=1"));
    expect(query.missingAltText).toBe(true);
    expect(query.requireImage).toBe(true);
  });

  it("adds sub-resources only when requested", () => {
    const query = parseProductQuery(q("include_variants=1&include_custom_fields=1"));
    expect(query.include).toEqual(["images", "variants", "custom_fields"]);
  });

  it("caps an oversized category and id list", () => {
    const many = Array.from({ length: 400 }, (_, i) => i + 1).join(",");
    expect(parseProductQuery(q(`categories=${many}`)).categories!.length).toBe(50);
    expect(parseProductQuery(q(`ids=${many}`)).ids!.length).toBe(250);
  });

  it("truncates an overlong keyword rather than rejecting it", () => {
    const query = parseProductQuery(q(`keyword=${"a".repeat(1_000)}`));
    expect(query.keyword!.length).toBe(200);
  });
});

describe("parseJobOptions", () => {
  it("returns an empty object for junk input", () => {
    expect(parseJobOptions(undefined)).toEqual({});
    expect(parseJobOptions("string")).toEqual({});
    expect(parseJobOptions([1, 2])).toEqual({});
  });

  it("keeps only whitelisted languages and tones", () => {
    expect(parseJobOptions({ language: "pl", tone: "luxury" })).toEqual({
      language: "pl",
      tone: "luxury",
    });
    expect(parseJobOptions({ language: "klingon", tone: "sassy" })).toEqual({});
  });

  it("clamps num_images to the supported range", () => {
    expect(parseJobOptions({ num_images: 99 }).num_images).toBe(4);
    expect(parseJobOptions({ num_images: 2.6 }).num_images).toBe(3);
    expect(parseJobOptions({ num_images: 0 }).num_images).toBeUndefined();
    expect(parseJobOptions({ num_images: "many" }).num_images).toBeUndefined();
  });

  it("accepts only a ratio-shaped aspect_ratio", () => {
    expect(parseJobOptions({ aspect_ratio: "16:9" }).aspect_ratio).toBe("16:9");
    expect(parseJobOptions({ aspect_ratio: "1:1" }).aspect_ratio).toBe("1:1");
    expect(parseJobOptions({ aspect_ratio: "huge" }).aspect_ratio).toBeUndefined();
    expect(parseJobOptions({ aspect_ratio: "9999:1" }).aspect_ratio).toBeUndefined();
  });

  it("accepts only known output formats, normalised", () => {
    expect(parseJobOptions({ output_format: "PNG" }).output_format).toBe("png");
    expect(parseJobOptions({ output_format: "tiff" }).output_format).toBeUndefined();
  });

  it("truncates free-text fields instead of forwarding unbounded input", () => {
    const options = parseJobOptions({
      brand_rules: "b".repeat(9_000),
      background: "g".repeat(9_000),
      recolor_prompt: "r".repeat(9_000),
      target_object: "t".repeat(9_000),
    });
    expect(options.brand_rules!.length).toBe(2_000);
    expect(options.background!.length).toBe(500);
    expect(options.recolor_prompt!.length).toBe(500);
    expect(options.target_object!.length).toBe(500);
  });

  it("drops unknown keys entirely", () => {
    const options = parseJobOptions({
      language: "en",
      evil_passthrough: "rm -rf /",
      connection_id: "someone-elses",
    }) as Record<string, unknown>;
    expect(options["evil_passthrough"]).toBeUndefined();
    expect(options["connection_id"]).toBeUndefined();
    expect(Object.keys(options)).toEqual(["language"]);
  });

  it("ignores blank free-text values", () => {
    expect(parseJobOptions({ background: "   " }).background).toBeUndefined();
  });
});

describe("toPickerRow", () => {
  const base: BCProduct = {
    id: 42,
    name: "Runner",
    type: "physical",
    sku: "RN-1",
    description: "<p>Twelve chars</p>",
    price: 59.99,
    categories: [3],
    brand_id: 8,
    is_visible: true,
    page_title: "Runner shoe",
    meta_keywords: [],
    meta_description: "",
    search_keywords: "",
    inventory_level: 12,
    date_modified: "2026-07-01T10:00:00Z",
  };

  it("reports the visible description length, not the markup length", () => {
    const row = toPickerRow(base);
    expect(row["description_length"]).toBe("Twelve chars".length);
  });

  it("counts images and those missing alt text", () => {
    const row = toPickerRow({
      ...base,
      images: [
        { id: 1, product_id: 42, is_thumbnail: true, sort_order: 0, description: "Alt", url_thumbnail: "https://cdn/t.jpg" },
        { id: 2, product_id: 42, is_thumbnail: false, sort_order: 1, description: "  " },
        { id: 3, product_id: 42, is_thumbnail: false, sort_order: 2, description: "" },
      ],
    });
    expect(row["image_count"]).toBe(3);
    // A whitespace-only alt is still missing.
    expect(row["images_missing_alt"]).toBe(2);
    expect(row["thumbnail"]).toBe("https://cdn/t.jpg");
  });

  it("falls back to the first image when none is flagged as thumbnail", () => {
    const row = toPickerRow({
      ...base,
      images: [
        { id: 1, product_id: 42, is_thumbnail: false, sort_order: 0, description: "", url_standard: "https://cdn/a.jpg" },
      ],
    });
    expect(row["thumbnail"]).toBe("https://cdn/a.jpg");
  });

  it("derives availability from visibility when the field is absent", () => {
    expect(toPickerRow(base)["availability"]).toBe("available");
    expect(toPickerRow({ ...base, is_visible: false })["availability"]).toBe("disabled");
    expect(toPickerRow({ ...base, availability: "preorder" })["availability"]).toBe("preorder");
  });

  it("flags SEO gaps for the UI", () => {
    const row = toPickerRow(base);
    expect(row["has_page_title"]).toBe(true);
    expect(row["has_meta_description"]).toBe(false);
  });

  it("handles a product with no images or inventory", () => {
    const row = toPickerRow({ ...base, images: undefined, inventory_level: undefined });
    expect(row["image_count"]).toBe(0);
    expect(row["images_missing_alt"]).toBe(0);
    expect(row["thumbnail"]).toBeNull();
    expect(row["inventory_level"]).toBeNull();
  });
});
