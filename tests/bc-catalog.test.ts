/**
 * BigCommerce V3 catalog coverage: filter translation, payload trimming,
 * async-iterator pagination, batch updates with per-product fallback, image and
 * metafield handling, and the category tree.
 */

import { describe, expect, it } from "vitest";
import { BigCommerceClient, chunkArray } from "../src/bc-client";
import { BigCommerceApiError } from "../src/types";
import { FetchStub, rateHeaders } from "./helpers";

const CONFIG = {
  storeHash: "abc123",
  accessToken: "token",
  apiBase: "https://api.test",
};

function client(stub: FetchStub): BigCommerceClient {
  return new BigCommerceClient({ ...CONFIG, fetchImpl: stub.fetch, sleepImpl: async () => undefined });
}

function listBody(
  data: unknown[],
  pagination: Partial<{ total: number; count: number; per_page: number; current_page: number; total_pages: number }> = {}
): Record<string, unknown> {
  return {
    data,
    meta: {
      pagination: {
        total: data.length,
        count: data.length,
        per_page: 250,
        current_page: 1,
        total_pages: 1,
        ...pagination,
      },
    },
  };
}

function product(id: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    name: `Product ${id}`,
    sku: `SKU-${id}`,
    description: "",
    price: 10,
    categories: [],
    is_visible: true,
    page_title: "",
    meta_keywords: [],
    meta_description: "",
    search_keywords: "",
    ...overrides,
  };
}

describe("constructor validation", () => {
  it("rejects missing or malformed credentials", () => {
    expect(() => new BigCommerceClient({ storeHash: "", accessToken: "t" })).toThrow(
      /storeHash is required/
    );
    expect(() => new BigCommerceClient({ storeHash: "abc", accessToken: "" })).toThrow(
      /accessToken is required/
    );
    // A store hash with a slash would let the base URL be rewritten.
    expect(() => new BigCommerceClient({ storeHash: "abc/../evil", accessToken: "t" })).toThrow(
      /alphanumeric/
    );
  });
});

describe("product filter translation", () => {
  it("maps every documented filter onto its V3 query param", async () => {
    const stub = new FetchStub().push({ body: listBody([]), headers: rateHeaders(140, 20_000) });
    await client(stub).getProducts({
      keyword: "shoe",
      categories: [3, 4],
      brandId: 9,
      availability: "available",
      isVisible: true,
      sku: "AB-1",
      ids: [10, 11],
      type: "physical",
      dateModifiedMin: "2026-01-01",
      sort: "price",
      direction: "desc",
      priceMin: 5,
      priceMax: 50,
      inventoryMin: 1,
      inventoryMax: 9,
      limit: 100,
      page: 2,
    });

    const url = new URL(stub.calls[0]!.url);
    expect(url.searchParams.get("keyword")).toBe("shoe");
    expect(url.searchParams.get("categories:in")).toBe("3,4");
    expect(url.searchParams.get("brand_id")).toBe("9");
    expect(url.searchParams.get("availability")).toBe("available");
    expect(url.searchParams.get("is_visible")).toBe("true");
    expect(url.searchParams.get("sku")).toBe("AB-1");
    expect(url.searchParams.get("id:in")).toBe("10,11");
    expect(url.searchParams.get("type")).toBe("physical");
    expect(url.searchParams.get("date_modified:min")).toBe("2026-01-01");
    expect(url.searchParams.get("sort")).toBe("price");
    expect(url.searchParams.get("direction")).toBe("desc");
    expect(url.searchParams.get("price:min")).toBe("5");
    expect(url.searchParams.get("price:max")).toBe("50");
    expect(url.searchParams.get("inventory_level:min")).toBe("1");
    expect(url.searchParams.get("inventory_level:max")).toBe("9");
    expect(url.searchParams.get("limit")).toBe("100");
    expect(url.searchParams.get("page")).toBe("2");
  });

  it("defaults include to images,custom_fields", async () => {
    const stub = new FetchStub().push({ body: listBody([]) });
    await client(stub).getProducts();
    expect(new URL(stub.calls[0]!.url).searchParams.get("include")).toBe("images,custom_fields");
  });

  it("trims the payload with include_fields for the picker", async () => {
    const stub = new FetchStub().push({ body: listBody([]) });
    await client(stub).getProductsForPicker();
    const fields = new URL(stub.calls[0]!.url).searchParams.get("include_fields")!;
    // The picker only needs a dozen fields; a full 250-product page is MBs.
    expect(fields).toContain("name");
    expect(fields).toContain("price");
    expect(fields).not.toContain("custom_url");
  });

  it("keeps a client-side filter's source field in include_fields", async () => {
    const stub = new FetchStub().push({ body: listBody([]) });
    await client(stub).getProducts({
      includeFields: ["name"],
      maxDescriptionLength: 20,
    });
    // Filtering on description length is impossible if description is trimmed away.
    expect(new URL(stub.calls[0]!.url).searchParams.get("include_fields")).toContain("description");
  });
});

describe("client-side filters", () => {
  it("keeps only products with a thin description", async () => {
    const stub = new FetchStub().push({
      body: listBody([
        product(1, { description: "" }),
        product(2, { description: "<p>A long enough description here</p>" }),
        product(3, { description: "<div></div>" }),
      ]),
    });
    const page = await client(stub).getProducts({ maxDescriptionLength: 20 });
    expect(page.products.map((p) => p.id)).toEqual([1, 3]);
    // count reflects what we return; total stays server-side for paging.
    expect(page.pagination.count).toBe(2);
    expect(page.pagination.total).toBe(3);
    expect(page.clientFiltered).toBe(true);
  });

  it("keeps only products with fewer than N images", async () => {
    const stub = new FetchStub().push({
      body: listBody([
        product(1, { images: [] }),
        product(2, { images: [{ id: 1 }, { id: 2 }] }),
      ]),
    });
    const page = await client(stub).getProducts({ maxImages: 1 });
    expect(page.products.map((p) => p.id)).toEqual([1]);
  });

  it("keeps only products with at least one image", async () => {
    const stub = new FetchStub().push({
      body: listBody([product(1, { images: [] }), product(2, { images: [{ id: 1 }] })]),
    });
    const page = await client(stub).getProducts({ requireImage: true });
    expect(page.products.map((p) => p.id)).toEqual([2]);
  });

  it("keeps only products with an image missing alt text", async () => {
    const stub = new FetchStub().push({
      body: listBody([
        product(1, { images: [{ id: 1, description: "Alt" }] }),
        product(2, { images: [{ id: 2, description: "" }] }),
        product(3, { images: [{ id: 3, description: "Alt" }, { id: 4, description: "" }] }),
      ]),
    });
    const page = await client(stub).getProducts({ missingAltText: true });
    expect(page.products.map((p) => p.id)).toEqual([2, 3]);
  });

  it("reports clientFiltered=false when nothing was dropped", async () => {
    const stub = new FetchStub().push({ body: listBody([product(1, { images: [{ id: 1 }] })]) });
    const page = await client(stub).getProducts({ requireImage: true });
    expect(page.clientFiltered).toBe(false);
  });
});

describe("pagination", () => {
  it("iterates every page and stops at the last one", async () => {
    const stub = new FetchStub()
      .push({ body: listBody([product(1), product(2)], { current_page: 1, total_pages: 2, total: 3 }) })
      .push({ body: listBody([product(3)], { current_page: 2, total_pages: 2, total: 3 }) });

    const seen: number[] = [];
    for await (const p of client(stub).iterateProducts()) seen.push(p.id);
    expect(seen).toEqual([1, 2, 3]);
    expect(stub.calls).toHaveLength(2);
  });

  it("stops at maxItems mid-page", async () => {
    const stub = new FetchStub().setFallback({
      body: listBody([product(1), product(2), product(3)], { current_page: 1, total_pages: 9 }),
    });
    const seen: number[] = [];
    for await (const p of client(stub).iterateProducts({}, { maxItems: 2 })) seen.push(p.id);
    expect(seen).toHaveLength(2);
  });

  it("keeps paging when a client filter empties a page", async () => {
    // The page-1 result is filtered to nothing, but page 2 still has matches —
    // stopping on the filtered count would lose them.
    const stub = new FetchStub()
      .push({
        body: listBody([product(1, { description: "long text here for sure" })], {
          current_page: 1,
          total_pages: 2,
        }),
      })
      .push({
        body: listBody([product(2, { description: "" })], { current_page: 2, total_pages: 2 }),
      });

    const seen: number[] = [];
    for await (const p of client(stub).iterateProducts({ maxDescriptionLength: 20 })) {
      seen.push(p.id);
    }
    expect(seen).toEqual([2]);
  });

  it("collectProductIds reports truncation at the cap", async () => {
    const stub = new FetchStub().setFallback({
      body: listBody(
        Array.from({ length: 250 }, (_, i) => product(i + 1)),
        { current_page: 1, total_pages: 5 }
      ),
    });
    const result = await client(stub).collectProductIds({}, 100);
    expect(result.ids).toHaveLength(100);
    expect(result.truncated).toBe(true);
  });

  it("collectProductIds returns everything below the cap", async () => {
    const stub = new FetchStub().push({
      body: listBody([product(1), product(2)], { current_page: 1, total_pages: 1 }),
    });
    const result = await client(stub).collectProductIds({}, 100);
    expect(result.ids).toEqual([1, 2]);
    expect(result.truncated).toBe(false);
  });

  it("getProductsByIds chunks the id list and preserves input order", async () => {
    const ids = Array.from({ length: 120 }, (_, i) => i + 1);
    const stub = new FetchStub()
      .push((call) => {
        const chunk = new URL(call.url).searchParams.get("id:in")!.split(",").map(Number);
        return { body: listBody(chunk.map((id) => product(id))) };
      })
      .push((call) => {
        const chunk = new URL(call.url).searchParams.get("id:in")!.split(",").map(Number);
        return { body: listBody(chunk.map((id) => product(id))) };
      })
      .push((call) => {
        const chunk = new URL(call.url).searchParams.get("id:in")!.split(",").map(Number);
        return { body: listBody(chunk.map((id) => product(id))) };
      });

    const products = await client(stub).getProductsByIds([...ids].reverse());
    expect(stub.calls).toHaveLength(3);
    expect(products.map((p) => p.id)).toEqual([...ids].reverse());
  });

  it("getProductsByIds skips ids the store no longer has", async () => {
    const stub = new FetchStub().push({ body: listBody([product(1)]) });
    const products = await client(stub).getProductsByIds([1, 999]);
    expect(products.map((p) => p.id)).toEqual([1]);
  });
});

describe("product updates", () => {
  it("prunes undefined fields from the PUT body", async () => {
    const stub = new FetchStub().push({ body: { data: product(1), meta: {} } });
    await client(stub).updateProduct(1, {
      description: "New",
      page_title: undefined,
    });
    const body = JSON.parse(stub.calls[0]!.body!) as Record<string, unknown>;
    expect(body).toEqual({ description: "New" });
  });

  it("skips the request entirely for an empty update", async () => {
    const stub = new FetchStub().push({ body: { data: product(1), meta: {} } });
    await client(stub).updateProduct(1, {});
    // Falls through to a GET, not a PUT — never an empty write.
    expect(stub.calls[0]!.method).toBe("GET");
  });

  it("batches updates ten at a time", async () => {
    const stub = new FetchStub()
      .push((call) => {
        const body = JSON.parse(call.body!) as Array<{ id: number }>;
        return { body: listBody(body.map((u) => product(u.id))) };
      })
      .push((call) => {
        const body = JSON.parse(call.body!) as Array<{ id: number }>;
        return { body: listBody(body.map((u) => product(u.id))) };
      });

    const updates = Array.from({ length: 15 }, (_, i) => ({
      id: i + 1,
      description: "Copy",
    }));
    const result = await client(stub).updateProductsBatch(updates);

    expect(stub.calls).toHaveLength(2);
    expect(result.updated).toHaveLength(15);
    expect(result.failed).toHaveLength(0);
  });

  it("degrades to per-product PUTs when the batch endpoint rejects the payload", async () => {
    const stub = new FetchStub()
      // Batch attempt fails outright.
      .push({ status: 422, body: { title: "batch not supported" } })
      // Then one PUT per product; the middle one fails.
      .push({ body: { data: product(1), meta: {} } })
      .push({ status: 422, body: { title: "bad name" } })
      .push({ body: { data: product(3), meta: {} } });

    const result = await client(stub).updateProductsBatch([
      { id: 1, description: "a" },
      { id: 2, description: "b" },
      { id: 3, description: "c" },
    ]);

    expect(result.updated).toEqual([1, 3]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]!.id).toBe(2);
  });

  it("reports a product the batch silently dropped", async () => {
    const stub = new FetchStub().push({ body: listBody([product(1)]) });
    const result = await client(stub).updateProductsBatch([
      { id: 1, description: "a" },
      { id: 2, description: "b" },
    ]);
    expect(result.updated).toEqual([1]);
    expect(result.failed[0]!.id).toBe(2);
    expect(result.failed[0]!.error).toContain("not returned");
  });
});

describe("images", () => {
  it("creates an image with image_url so BigCommerce fetches it natively", async () => {
    const stub = new FetchStub().push({
      body: { data: { id: 7, product_id: 1, description: "Alt" }, meta: {} },
    });
    await client(stub).createProductImage(1, "https://cdn/a.png", {
      altText: "Alt",
      isThumbnail: true,
      sortOrder: 2,
    });
    const body = JSON.parse(stub.calls[0]!.body!) as Record<string, unknown>;
    expect(body["image_url"]).toBe("https://cdn/a.png");
    expect(body["description"]).toBe("Alt");
    expect(body["is_thumbnail"]).toBe(true);
    expect(body["sort_order"]).toBe(2);
  });

  it("uploads bytes as multipart when asked", async () => {
    const stub = new FetchStub().push({ body: { data: { id: 8 }, meta: {} } });
    const bc = new BigCommerceClient({
      ...CONFIG,
      fetchImpl: stub.fetch,
      rawFetchImpl: stub.rawFetch,
      sleepImpl: async () => undefined,
    });
    await bc.uploadProductImage(1, {
      data: Buffer.from("bytes"),
      filename: "a.png",
      contentType: "image/png",
    });
    expect(stub.calls[0]!.headers["Content-Type"]).toContain("multipart/form-data; boundary=");
  });

  it("sets alt text through the image description field", async () => {
    const stub = new FetchStub().push({ body: { data: { id: 7 }, meta: {} } });
    await client(stub).setImageAltText(1, 7, "New alt");
    expect(JSON.parse(stub.calls[0]!.body!)).toEqual({ description: "New alt" });
    expect(stub.calls[0]!.method).toBe("PUT");
  });

  it("reorders images by sort_order", async () => {
    const stub = new FetchStub().setFallback({ body: { data: { id: 1 }, meta: {} } });
    await client(stub).reorderImages(1, [30, 10, 20]);
    const orders = stub.calls.map((c) => JSON.parse(c.body!).sort_order);
    expect(orders).toEqual([0, 1, 2]);
    expect(stub.calls.map((c) => c.url.split("/").pop())).toEqual(["30", "10", "20"]);
  });
});

describe("metafields", () => {
  it("creates a metafield with the app_only permission set", async () => {
    const stub = new FetchStub()
      .push({ body: listBody([]) }) // existing lookup
      .push({ body: { data: { id: 1, key: "faq" }, meta: {} } });
    await client(stub).setMetafield(1, "faq", "value");
    const body = JSON.parse(stub.calls[1]!.body!) as Record<string, unknown>;
    expect(body["namespace"]).toBe("fotohub");
    expect(body["permission_set"]).toBe("app_only");
    expect(body["key"]).toBe("faq");
  });

  it("updates an existing metafield instead of creating a duplicate", async () => {
    const stub = new FetchStub()
      .push({
        body: listBody([
          { id: 55, key: "faq", value: "old", namespace: "fotohub", resource_id: 1 },
        ]),
      })
      .push({ body: { data: { id: 55 }, meta: {} } });
    await client(stub).setMetafield(1, "faq", "new");
    expect(stub.calls[1]!.method).toBe("PUT");
    expect(stub.calls[1]!.url).toContain("/metafields/55");
  });

  it("refuses a metafield value over the 64KB BigCommerce limit", async () => {
    const stub = new FetchStub().push({ body: listBody([]) });
    const huge = "x".repeat(70_000);
    const error = await client(stub).setMetafield(1, "big", huge).catch((e) => e);
    expect(error).toBeInstanceOf(BigCommerceApiError);
    expect(error.message).toContain("exceeds the");
  });

  it("pages through the store-wide metafield endpoint", async () => {
    const many = Array.from({ length: 250 }, (_, i) => ({
      id: i + 1,
      key: `draft_${i}`,
      value: "{}",
      namespace: "fotohub",
      resource_id: (i % 5) + 1,
      permission_set: "app_only",
      resource_type: "product",
    }));
    const stub = new FetchStub()
      .push({ body: listBody(many, { current_page: 1, total_pages: 2 }) })
      .push({ body: listBody(many.slice(0, 10), { current_page: 2, total_pages: 2 }) });

    const byProduct = await client(stub).collectStoreProductMetafields();
    expect(byProduct).not.toBeNull();
    expect(byProduct!.size).toBe(5);
    expect(stub.calls).toHaveLength(2);
  });

  it("returns null when the store-wide endpoint is unavailable", async () => {
    const stub = new FetchStub().setFallback({ status: 404, body: { title: "not found" } });
    expect(await client(stub).collectStoreProductMetafields()).toBeNull();
  });
});

describe("categories and brands", () => {
  it("builds a tree with resolved paths and depths", async () => {
    const stub = new FetchStub().push({
      body: listBody([
        { id: 1, parent_id: 0, name: "Shoes" },
        { id: 2, parent_id: 1, name: "Running" },
        { id: 3, parent_id: 2, name: "Trail" },
        { id: 4, parent_id: 0, name: "Bags" },
      ]),
    });
    const { nodes, byId } = await client(stub).getCategoryTree();
    expect(nodes).toHaveLength(2);
    expect(byId.get(3)!.path).toBe("Shoes > Running > Trail");
    expect(byId.get(3)!.depth).toBe(2);
    expect(byId.get(4)!.path).toBe("Bags");
  });

  it("survives a cycle in bad category data", async () => {
    const stub = new FetchStub().push({
      body: listBody([
        { id: 1, parent_id: 2, name: "A" },
        { id: 2, parent_id: 1, name: "B" },
      ]),
    });
    // A naive recursive resolver would blow the stack here.
    const { nodes } = await client(stub).getCategoryTree();
    expect(Array.isArray(nodes)).toBe(true);
  });

  it("caches the brand index", async () => {
    const stub = new FetchStub().push({ body: listBody([{ id: 5, name: "Northpeak" }]) });
    const bc = client(stub);
    expect((await bc.getBrandIndex()).get(5)).toBe("Northpeak");
    await bc.getBrandIndex();
    expect(stub.calls).toHaveLength(1);
    bc.clearCaches();
    stub.push({ body: listBody([{ id: 5, name: "Renamed" }]) });
    expect((await bc.getBrandIndex()).get(5)).toBe("Renamed");
  });
});

describe("webhooks and store info", () => {
  it("refuses a non-https webhook destination before calling out", async () => {
    const stub = new FetchStub();
    await expect(client(stub).createWebhook("store/product/created", "http://x")).rejects.toThrow(
      /https/
    );
    expect(stub.calls).toHaveLength(0);
  });

  it("keeps a good hook, creates a missing one and removes a stale one", async () => {
    const stub = new FetchStub()
      .push({
        body: listBody([
          { id: 1, scope: "store/product/created", destination: "https://good/x", is_active: true },
          { id: 2, scope: "store/product/created", destination: "https://old/x", is_active: true },
          { id: 3, scope: "store/product/updated", destination: "https://old/x", is_active: true },
        ]),
      })
      .push({ status: 204 }) // delete stale id 2
      .push({ body: { data: { id: 4 }, meta: {} } }) // create updated hook
      .push({ status: 204 }); // delete stale id 3

    const result = await client(stub).ensureWebhooks(
      ["store/product/created", "store/product/updated"],
      "https://good/x"
    );
    expect(result.kept).toContain("store/product/created");
    expect(result.created).toContain("store/product/updated");
    expect(result.removed).toContain(2);
  });

  it("reads the V2 store profile and normalises it", async () => {
    const stub = new FetchStub().push({
      body: {
        id: "s1",
        name: "My Store",
        currency: "USD",
        plan_name: "Plus",
        timezone: { name: "Europe/Warsaw" },
        extra_field: "ignored-but-kept-in-raw",
      },
    });
    const bc = new BigCommerceClient({
      ...CONFIG,
      fetchImpl: stub.fetch,
      rawFetchImpl: stub.rawFetch,
    });
    const profile = await bc.getStoreInfo();
    expect(stub.calls[0]!.url).toContain("/v2/store");
    expect(profile.name).toBe("My Store");
    expect(profile.currency).toBe("USD");
    expect(profile.timezone?.name).toBe("Europe/Warsaw");
    expect(profile.raw?.["extra_field"]).toBe("ignored-but-kept-in-raw");
  });

  it("healthCheck reports ok with the catalog size", async () => {
    const stub = new FetchStub().push({
      body: listBody([product(1)], { total: 4_200 }),
      headers: rateHeaders(120, 18_000),
    });
    const health = await client(stub).healthCheck();
    expect(health.ok).toBe(true);
    expect(health.catalogSize).toBe(4_200);
    expect(health.rateLimit?.requestsLeft).toBe(120);
  });

  it("healthCheck reports not-ok instead of throwing", async () => {
    const stub = new FetchStub().setFallback({ status: 401, body: { title: "Unauthorized" } });
    const health = await client(stub).healthCheck();
    expect(health.ok).toBe(false);
    expect(health.error).toContain("store API account token");
  });
});

describe("chunkArray", () => {
  it("splits evenly and keeps the remainder", () => {
    expect(chunkArray([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunkArray([], 3)).toEqual([]);
    expect(chunkArray([1], 10)).toEqual([[1]]);
  });

  it("rejects a non-positive chunk size", () => {
    expect(() => chunkArray([1], 0)).toThrow(/must be > 0/);
  });
});
