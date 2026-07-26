/**
 * Product-context construction and token-budget trimming.
 *
 * The budget matters commercially: a 500-item job that overshoots the payload
 * limit fails wholesale, so the trimming order (description -> attributes ->
 * variants -> title only) is asserted explicitly.
 */

import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONTEXT_TOKEN_BUDGET,
  estimateTokens,
  ProductContextBuilder,
  trimToTokenBudget,
} from "../src/product-context";
import { htmlToPlainText, plainTextLength } from "../src/bc-client";
import type { BCBrand, BCCategoryNode, BCProduct } from "../src/types";

function product(overrides: Partial<BCProduct> = {}): BCProduct {
  return {
    id: 1,
    name: "Trail Runner GTX",
    type: "physical",
    sku: "TR-GTX-42",
    description: "<p>A <b>lightweight</b> trail shoe.</p>",
    price: 149.99,
    categories: [10, 11],
    brand_id: 5,
    is_visible: true,
    page_title: "",
    meta_keywords: [],
    meta_description: "",
    search_keywords: "",
    ...overrides,
  };
}

function categoryIndex(): Map<number, BCCategoryNode> {
  const map = new Map<number, BCCategoryNode>();
  map.set(10, {
    id: 10,
    parent_id: 0,
    name: "Running",
    path: "Shoes > Running",
    depth: 1,
    children: [],
  });
  map.set(11, {
    id: 11,
    parent_id: 0,
    name: "Trail",
    path: "Shoes > Trail",
    depth: 1,
    children: [],
  });
  return map;
}

const brands: BCBrand[] = [{ id: 5, name: "Northpeak" }];

describe("htmlToPlainText / plainTextLength", () => {
  it("strips tags and decodes entities", () => {
    expect(htmlToPlainText("<p>Hello&nbsp;&amp;&nbsp;bye</p>")).toBe("Hello & bye");
  });

  it("drops script and style content entirely", () => {
    const html = "<style>.a{color:red}</style><p>Text</p><script>alert(1)</script>";
    expect(htmlToPlainText(html)).toBe("Text");
  });

  it("turns block ends into newlines", () => {
    expect(htmlToPlainText("<li>one</li><li>two</li>")).toBe("one\ntwo");
  });

  it("handles null/undefined/empty input", () => {
    expect(plainTextLength(undefined)).toBe(0);
    expect(plainTextLength(null)).toBe(0);
    expect(plainTextLength("")).toBe(0);
    expect(plainTextLength("<p></p>")).toBe(0);
  });

  it("measures visible length, not markup length", () => {
    // A description that is all markup counts as empty — this is what the
    // "missing description" filter relies on.
    expect(plainTextLength('<div class="a"><span style="x"></span></div>')).toBe(0);
    expect(plainTextLength("<p>abcde</p>")).toBe(5);
  });
});

describe("trimToTokenBudget", () => {
  it("returns the text unchanged when it fits", () => {
    expect(trimToTokenBudget("short text", 100)).toBe("short text");
  });

  it("never returns more than the budget allows", () => {
    const text = "word ".repeat(500);
    const trimmed = trimToTokenBudget(text, 20);
    expect(trimmed.length).toBeLessThanOrEqual(20 * 4);
  });

  it("prefers a sentence boundary", () => {
    const text = `${"a".repeat(30)}. ${"b".repeat(200)}`;
    const trimmed = trimToTokenBudget(text, 12); // 48 chars
    expect(trimmed.endsWith(".")).toBe(true);
  });

  it("falls back to a word boundary with an ellipsis", () => {
    const text = "alpha bravo charlie delta echo foxtrot golf hotel india juliet";
    const trimmed = trimToTokenBudget(text, 6); // 24 chars
    expect(trimmed.endsWith("…")).toBe(true);
    expect(trimmed).not.toContain("  ");
  });

  it("hard-cuts a single unbroken token", () => {
    const trimmed = trimToTokenBudget("x".repeat(400), 5);
    expect(trimmed.length).toBeLessThanOrEqual(20);
    expect(trimmed.endsWith("…")).toBe(true);
  });

  it("returns empty for a non-positive budget", () => {
    expect(trimToTokenBudget("anything", 0)).toBe("");
    expect(trimToTokenBudget("anything", -5)).toBe("");
  });

  it("collapses whitespace", () => {
    expect(trimToTokenBudget("a   \n  b", 100)).toBe("a b");
  });
});

describe("estimateTokens", () => {
  it("is zero for nullish values", () => {
    expect(estimateTokens(undefined)).toBe(0);
    expect(estimateTokens(null)).toBe(0);
  });

  it("scales with serialized length", () => {
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens({ a: "x".repeat(400) })).toBeGreaterThan(100);
  });
});

describe("ProductContextBuilder.build", () => {
  const builder = (): ProductContextBuilder =>
    ProductContextBuilder.fromCatalog(categoryIndex(), brands, { currency: "USD" });

  it("resolves the category path, brand name and price", () => {
    const context = builder().build(product());
    expect(context.title).toBe("Trail Runner GTX");
    expect(context.category).toBe("Shoes > Running");
    expect(context.categories).toEqual(["Shoes > Running", "Shoes > Trail"]);
    expect(context.brand).toBe("Northpeak");
    expect(context.sku).toBe("TR-GTX-42");
    expect(context.price).toBe(149.99);
    expect(context.currency).toBe("USD");
  });

  it("strips HTML from the existing description", () => {
    const context = builder().build(product());
    expect(context.current_description).toBe("A lightweight trail shoe.");
  });

  it("omits the description when disabled", () => {
    const b = new ProductContextBuilder({ includeExistingDescription: false });
    expect(b.build(product()).current_description).toBeUndefined();
  });

  it("keeps only useful custom fields", () => {
    const context = builder().build(
      product({
        custom_fields: [
          { name: "Material", value: "Gore-Tex" },
          { name: "fotohub_draft", value: "internal" },
          { name: "_private", value: "internal" },
          { name: "google_category", value: "1234" },
          { name: "Empty", value: "" },
        ],
      })
    );
    expect(context.attributes).toEqual({ Material: "Gore-Tex" });
  });

  it("summarises distinct variant option labels", () => {
    const context = builder().build(
      product({
        variants: [
          {
            id: 1,
            product_id: 1,
            sku: "a",
            option_values: [
              { id: 1, label: "42", option_id: 1, option_display_name: "Size" },
              { id: 3, label: "Black", option_id: 2, option_display_name: "Colour" },
            ],
          },
          {
            id: 2,
            product_id: 1,
            sku: "b",
            option_values: [
              { id: 2, label: "43", option_id: 1, option_display_name: "Size" },
              { id: 3, label: "Black", option_id: 2, option_display_name: "Colour" },
            ],
          },
        ],
      })
    );
    expect(context.variant_options).toEqual({ Size: "42, 43", Colour: "Black" });
  });

  it("includes dimensions only when at least two are set", () => {
    expect(builder().build(product({ width: 10, height: 5 })).dimensions).toBe("10 x 5");
    expect(builder().build(product({ width: 10 })).dimensions).toBeUndefined();
  });

  it("omits the default 'New' condition but keeps others", () => {
    expect(builder().build(product({ condition: "New" })).condition).toBeUndefined();
    expect(builder().build(product({ condition: "Refurbished" })).condition).toBe("Refurbished");
  });

  it("stays inside the token budget with a huge description", () => {
    const b = ProductContextBuilder.fromCatalog(categoryIndex(), brands, {
      tokenBudget: 120,
      currency: "USD",
    });
    const context = b.build(product({ description: `<p>${"long sentence. ".repeat(600)}</p>` }));
    expect(estimateTokens(context)).toBeLessThanOrEqual(120);
    expect(context.title).toBe("Trail Runner GTX");
  });

  it("caps the attribute count before dropping anything else", () => {
    const fields = Array.from({ length: 40 }, (_, i) => ({
      name: `Field${i}`,
      value: `value-${i}`,
    }));
    const context = builder().build(product({ custom_fields: fields }));
    expect(Object.keys(context.attributes ?? {}).length).toBeLessThanOrEqual(12);
  });

  it("drops attributes then variants when the budget is very tight", () => {
    const b = new ProductContextBuilder({ tokenBudget: 40 });
    const context = b.build(
      product({
        description: "x".repeat(4000),
        custom_fields: Array.from({ length: 12 }, (_, i) => ({
          name: `Attribute name number ${i}`,
          value: "y".repeat(100),
        })),
        variants: [
          {
            id: 1,
            product_id: 1,
            sku: "a",
            option_values: [
              { id: 1, label: "z".repeat(80), option_id: 1, option_display_name: "Size" },
            ],
          },
        ],
      })
    );
    expect(estimateTokens(context)).toBeLessThanOrEqual(40);
    expect(context.attributes).toBeUndefined();
    expect(context.current_description).toBeUndefined();
    expect(context.title).toBeTruthy();
  });

  it("survives a title alone exceeding the budget", () => {
    const b = new ProductContextBuilder({ tokenBudget: 15 });
    const context = b.build(product({ name: "N".repeat(300) }));
    expect(estimateTokens(context)).toBeLessThanOrEqual(20);
    expect(context.title.length).toBeGreaterThan(0);
  });

  it("uses the default budget when none is given", () => {
    const context = builder().build(product({ description: "x".repeat(20_000) }));
    expect(estimateTokens(context)).toBeLessThanOrEqual(DEFAULT_CONTEXT_TOKEN_BUDGET);
  });

  it("degrades gracefully with no category/brand index", () => {
    const context = new ProductContextBuilder().build(product());
    expect(context.category).toBeUndefined();
    expect(context.brand).toBeUndefined();
    expect(context.title).toBe("Trail Runner GTX");
  });
});

describe("ProductContextBuilder.pickSourceImage", () => {
  it("prefers the thumbnail, at the highest resolution available", () => {
    const url = ProductContextBuilder.pickSourceImage(
      product({
        images: [
          {
            id: 1,
            product_id: 1,
            is_thumbnail: false,
            sort_order: 0,
            description: "",
            url_zoom: "https://cdn/other.jpg",
          },
          {
            id: 2,
            product_id: 1,
            is_thumbnail: true,
            sort_order: 5,
            description: "",
            url_zoom: "https://cdn/thumb-zoom.jpg",
            url_standard: "https://cdn/thumb-std.jpg",
          },
        ],
      })
    );
    expect(url).toBe("https://cdn/thumb-zoom.jpg");
  });

  it("falls back to the lowest sort_order when nothing is a thumbnail", () => {
    const url = ProductContextBuilder.pickSourceImage(
      product({
        images: [
          { id: 1, product_id: 1, is_thumbnail: false, sort_order: 9, description: "", url_standard: "https://cdn/b.jpg" },
          { id: 2, product_id: 1, is_thumbnail: false, sort_order: 1, description: "", url_standard: "https://cdn/a.jpg" },
        ],
      })
    );
    expect(url).toBe("https://cdn/a.jpg");
  });

  it("uses primary_image when the images array is absent", () => {
    const url = ProductContextBuilder.pickSourceImage(
      product({
        images: [],
        primary_image: {
          id: 3,
          product_id: 1,
          is_thumbnail: true,
          sort_order: 0,
          description: "",
          url_standard: "https://cdn/primary.jpg",
        },
      })
    );
    expect(url).toBe("https://cdn/primary.jpg");
  });

  it("returns undefined for a product with no photo", () => {
    expect(ProductContextBuilder.pickSourceImage(product({ images: [] }))).toBeUndefined();
  });
});
