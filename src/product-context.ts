/**
 * Rich product-context builder.
 *
 * The bridge copywriter is only as good as the context it gets. This module
 * turns a BigCommerce product into a compact, high-signal ProductContext:
 * title, resolved category path, brand name, custom fields, variant options,
 * price with currency, physical dimensions and the stripped existing
 * description.
 *
 * Everything is trimmed against a token budget (chars/4 heuristic) so a
 * 500-item job cannot blow up the request payload: the description is
 * shortened at sentence boundaries first, then low-value attributes are
 * dropped, and finally hard truncation applies.
 */

import { htmlToPlainText } from "./bc-client";
import {
  BCBrand,
  BCCategoryNode,
  BCProduct,
  BCVariant,
  ProductContext,
} from "./types";

/** Rough chars-per-token for budget maths (English/Polish average). */
const CHARS_PER_TOKEN = 4;
/** Default token budget for the whole context object. */
export const DEFAULT_CONTEXT_TOKEN_BUDGET = 700;
/** Attributes above this count get dropped first when over budget. */
const MAX_ATTRIBUTES = 12;
/** Never send an attribute value longer than this. */
const MAX_ATTRIBUTE_VALUE = 120;

/** Custom-field names that are internal plumbing, never product signal. */
const ATTRIBUTE_DENYLIST = [
  /^fotohub/i,
  /^_/,
  /^internal/i,
  /^gtin$/i,
  /^mpn$/i,
  /^google_/i,
  /^facebook_/i,
  /^import_/i,
  /^sync/i,
  /^erp/i,
];

export interface ContextBuilderOptions {
  /** Resolved category paths by id (from BigCommerceClient.getCategoryTree). */
  categoryPaths?: Map<number, string>;
  /** Brand names by id. */
  brandNames?: Map<number, string>;
  /** Store currency code, e.g. "USD". */
  currency?: string;
  /** Token budget for the whole context. Default 700. */
  tokenBudget?: number;
  /** Include the existing description at all. Default true. */
  includeExistingDescription?: boolean;
  /** Include variant option summaries. Default true. */
  includeVariants?: boolean;
}

/** Estimate tokens for any JSON-serialisable value. */
export function estimateTokens(value: unknown): number {
  if (value === undefined || value === null) return 0;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/**
 * Trim text to a token budget, preferring a sentence boundary, then a word
 * boundary, then a hard cut. Never returns more than the budget.
 */
export function trimToTokenBudget(text: string, tokenBudget: number): string {
  if (tokenBudget <= 0) return "";
  const maxChars = tokenBudget * CHARS_PER_TOKEN;
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;

  const window = normalized.slice(0, maxChars);
  // Prefer the last sentence end in the final 40% of the window.
  const sentenceEnd = Math.max(
    window.lastIndexOf(". "),
    window.lastIndexOf("! "),
    window.lastIndexOf("? ")
  );
  if (sentenceEnd > maxChars * 0.6) return window.slice(0, sentenceEnd + 1).trim();

  const wordEnd = window.lastIndexOf(" ");
  if (wordEnd > maxChars * 0.6) return `${window.slice(0, wordEnd).trim()}…`;
  return `${window.slice(0, Math.max(0, maxChars - 1)).trim()}…`;
}

export class ProductContextBuilder {
  private readonly categoryPaths: Map<number, string>;
  private readonly brandNames: Map<number, string>;
  private readonly currency: string | undefined;
  private readonly tokenBudget: number;
  private readonly includeExistingDescription: boolean;
  private readonly includeVariants: boolean;

  constructor(options: ContextBuilderOptions = {}) {
    this.categoryPaths = options.categoryPaths ?? new Map();
    this.brandNames = options.brandNames ?? new Map();
    this.currency = options.currency;
    this.tokenBudget = options.tokenBudget ?? DEFAULT_CONTEXT_TOKEN_BUDGET;
    this.includeExistingDescription = options.includeExistingDescription ?? true;
    this.includeVariants = options.includeVariants ?? true;
  }

  /** Build from an already-fetched category tree/brand list. */
  static fromCatalog(
    categoryIndex: Map<number, BCCategoryNode>,
    brands: BCBrand[],
    options: Omit<ContextBuilderOptions, "categoryPaths" | "brandNames"> = {}
  ): ProductContextBuilder {
    const categoryPaths = new Map<number, string>();
    for (const [id, node] of categoryIndex) categoryPaths.set(id, node.path);
    const brandNames = new Map<number, string>();
    for (const brand of brands) brandNames.set(brand.id, brand.name);
    return new ProductContextBuilder({ ...options, categoryPaths, brandNames });
  }

  /** Category paths for a product, falling back to bare ids when unresolved. */
  private resolveCategories(product: BCProduct): string[] {
    const paths: string[] = [];
    for (const id of product.categories ?? []) {
      const path = this.categoryPaths.get(id);
      if (path) paths.push(path);
    }
    return paths;
  }

  /** Custom fields, filtered and length-capped. */
  private resolveAttributes(product: BCProduct): Record<string, string> {
    const attributes: Record<string, string> = {};
    for (const field of product.custom_fields ?? []) {
      if (!field.name || !field.value) continue;
      if (ATTRIBUTE_DENYLIST.some((re) => re.test(field.name))) continue;
      const value = htmlToPlainText(field.value);
      if (!value) continue;
      attributes[field.name.slice(0, 60)] = value.slice(0, MAX_ATTRIBUTE_VALUE);
    }
    return attributes;
  }

  /** Distinct option labels per option name, e.g. { Size: "S, M, L" }. */
  private resolveVariantOptions(
    variants: BCVariant[] | undefined
  ): Record<string, string> | undefined {
    if (!this.includeVariants || !variants || variants.length === 0) return undefined;
    const byOption = new Map<string, Set<string>>();
    for (const variant of variants) {
      for (const option of variant.option_values ?? []) {
        const name = option.option_display_name?.trim();
        const label = option.label?.trim();
        if (!name || !label) continue;
        const set = byOption.get(name) ?? new Set<string>();
        set.add(label);
        byOption.set(name, set);
      }
    }
    if (byOption.size === 0) return undefined;
    const out: Record<string, string> = {};
    for (const [name, values] of byOption) {
      out[name] = [...values].slice(0, 20).join(", ").slice(0, MAX_ATTRIBUTE_VALUE);
    }
    return out;
  }

  private resolveDimensions(product: BCProduct): string | undefined {
    const { width, height, depth } = product;
    const parts = [width, height, depth].filter(
      (v): v is number => typeof v === "number" && v > 0
    );
    if (parts.length < 2) return undefined;
    return parts.map((v) => String(v)).join(" x ");
  }

  /**
   * Build a ProductContext, trimming to the configured token budget.
   *
   * Priority when over budget:
   *   1. shrink the existing description,
   *   2. drop attributes beyond MAX_ATTRIBUTES (longest first),
   *   3. drop the existing description entirely,
   *   4. drop variant options.
   */
  build(product: BCProduct): ProductContext {
    const categories = this.resolveCategories(product);
    let attributes: Record<string, string> | undefined = this.resolveAttributes(product);
    if (Object.keys(attributes).length === 0) attributes = undefined;
    const variantOptions = this.resolveVariantOptions(product.variants);
    const brand =
      product.brand_id !== undefined ? this.brandNames.get(product.brand_id) : undefined;

    const context: ProductContext = {
      title: (product.name ?? "").slice(0, 300),
      ...(categories[0] !== undefined ? { category: categories[0] } : {}),
      ...(categories.length > 1 ? { categories: categories.slice(0, 6) } : {}),
      ...(brand ? { brand } : {}),
      ...(product.sku ? { sku: product.sku.slice(0, 80) } : {}),
      ...(attributes ? { attributes } : {}),
      ...(variantOptions ? { variant_options: variantOptions } : {}),
      ...(typeof product.price === "number" ? { price: product.price } : {}),
      ...(this.currency ? { currency: this.currency } : {}),
      ...(product.condition && product.condition !== "New"
        ? { condition: product.condition }
        : {}),
    };

    const dimensions = this.resolveDimensions(product);
    if (dimensions) context.dimensions = dimensions;
    if (typeof product.weight === "number" && product.weight > 0) {
      context.weight = String(product.weight);
    }

    // Reserve whatever is left after the structural fields for the description.
    const structuralTokens = estimateTokens(context);
    if (this.includeExistingDescription) {
      const plain = htmlToPlainText(product.description);
      const remaining = this.tokenBudget - structuralTokens;
      if (plain && remaining > 20) {
        const trimmed = trimToTokenBudget(plain, remaining);
        if (trimmed) context.current_description = trimmed;
      }
    }

    return this.enforceBudget(context);
  }

  /** Drop low-value fields until the context fits the budget. */
  private enforceBudget(context: ProductContext): ProductContext {
    let out: ProductContext = context;

    // Step 1: cap the attribute count (shortest keys are usually most useful).
    if (out.attributes && Object.keys(out.attributes).length > MAX_ATTRIBUTES) {
      const entries = Object.entries(out.attributes)
        .sort((a, b) => a[1].length - b[1].length)
        .slice(0, MAX_ATTRIBUTES);
      out = { ...out, attributes: Object.fromEntries(entries) };
    }
    if (estimateTokens(out) <= this.tokenBudget) return out;

    // Step 2: shrink the description to whatever room is left.
    if (out.current_description) {
      const withoutDescription = { ...out };
      delete withoutDescription.current_description;
      const room = this.tokenBudget - estimateTokens(withoutDescription);
      if (room > 20) {
        out = {
          ...withoutDescription,
          current_description: trimToTokenBudget(out.current_description, room),
        };
      } else {
        out = withoutDescription;
      }
    }
    if (estimateTokens(out) <= this.tokenBudget) return out;

    // Step 3: drop attributes wholesale, then variant options.
    if (out.attributes) {
      const next = { ...out };
      delete next.attributes;
      out = next;
    }
    if (estimateTokens(out) <= this.tokenBudget) return out;
    if (out.variant_options) {
      const next = { ...out };
      delete next.variant_options;
      out = next;
    }
    if (estimateTokens(out) <= this.tokenBudget) return out;

    // Step 4: last resort — the title alone always fits.
    return {
      title: trimToTokenBudget(out.title, Math.max(10, this.tokenBudget - 10)),
      ...(out.category ? { category: out.category } : {}),
      ...(out.brand ? { brand: out.brand } : {}),
      ...(out.price !== undefined ? { price: out.price } : {}),
    };
  }

  /**
   * Pick the best source image for an edit/upscale job: the thumbnail if set,
   * otherwise the lowest sort_order, preferring the highest-resolution URL.
   */
  static pickSourceImage(product: BCProduct): string | undefined {
    const images = [...(product.images ?? [])];
    if (images.length === 0) {
      const primary = product.primary_image;
      return primary?.url_zoom ?? primary?.url_standard ?? undefined;
    }
    images.sort((a, b) => {
      if (a.is_thumbnail !== b.is_thumbnail) return a.is_thumbnail ? -1 : 1;
      return (a.sort_order ?? 0) - (b.sort_order ?? 0);
    });
    const best = images[0];
    return best?.url_zoom ?? best?.url_standard ?? best?.image_file ?? undefined;
  }
}
