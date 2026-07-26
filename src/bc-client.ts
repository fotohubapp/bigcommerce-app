/**
 * BigCommerce V3 REST client (store-level API account / X-Auth-Token).
 *
 * Base: https://api.bigcommerce.com/stores/{store_hash}/v3
 *
 * Design notes:
 *  - Adaptive throttle: every response carries X-Rate-Limit-Requests-Left and
 *    X-Rate-Limit-Time-Reset-Ms. Instead of a fixed sleep we spread the
 *    remaining requests over the remaining window, so a store with plenty of
 *    quota runs at full speed and a store near its limit slows down smoothly
 *    without ever hitting a 429.
 *  - Retry with decorrelated jitter on 429/5xx/network errors.
 *  - Bounded concurrency (a tiny semaphore) so bulk loops cannot fan out.
 *  - Payload trimming via include_fields — a 250-product page with images can
 *    be several MB; the picker only needs a dozen fields.
 *  - Async iterators for every paginated collection.
 *  - BigCommerce has NO server-side "missing description" filter; we filter
 *    client-side on plain-text description length (getProducts).
 *  - Product images are created with `image_url` — BigCommerce fetches the
 *    remote URL natively, so no upload step is needed.
 */

import {
  BCBrand,
  BCCategory,
  BCCategoryNode,
  BCCustomField,
  BCItemResponse,
  BCListResponse,
  BCMetafield,
  BCPagination,
  BCProduct,
  BCProductBatchUpdate,
  BCProductImage,
  BCProductUpdate,
  BCStoreProfile,
  BCVariant,
  BCVariantUpdate,
  BCWebhook,
  BigCommerceApiError,
  BigCommerceConfig,
  BigCommerceRateLimitError,
  BigCommerceTimeoutError,
  FetchLike,
  PICKER_INCLUDE_FIELDS,
  ProductPage,
  ProductQuery,
  RateLimitState,
  RawFetchLike,
} from "./types";

const DEFAULT_API_BASE = "https://api.bigcommerce.com";
const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_THROTTLE_THRESHOLD = 20;
const DEFAULT_CONCURRENCY = 4;
const MAX_BACKOFF_MS = 30_000;
/** Brand/category lookups are cached this long inside one client instance. */
const CATALOG_CACHE_MS = 10 * 60 * 1000;
/** BigCommerce caps custom field values; longer content must go to metafields. */
export const CUSTOM_FIELD_MAX_LENGTH = 255;
/** BigCommerce caps metafield values at 64KB. */
export const METAFIELD_MAX_LENGTH = 65_535;
export const FOTOHUB_NAMESPACE = "fotohub";

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Strip HTML tags to measure real description length. */
export function plainTextLength(html: string | undefined | null): number {
  return htmlToPlainText(html).length;
}

/** Collapse HTML to readable plain text (entities included). */
export function htmlToPlainText(html: string | undefined | null): string {
  if (!html) return "";
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&[a-z#0-9]+;/gi, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
}

/**
 * Adaptive throttle driven by the BigCommerce rate-limit response headers.
 *
 * The store quota is expressed as N requests per window. When `requestsLeft`
 * drops below `threshold` we pace the next call by
 * `timeResetMs / (requestsLeft + 1)`, i.e. we deliberately spend the rest of
 * the window evenly. Above the threshold we do not wait at all.
 */
export class AdaptiveRateLimiter {
  private state: RateLimitState | null = null;
  /** Absolute local timestamp before which no request may start. */
  private notBefore = 0;

  constructor(
    private readonly threshold: number = DEFAULT_THROTTLE_THRESHOLD,
    private readonly now: () => number = () => Date.now()
  ) {}

  /** Parse the rate-limit headers off a response and update internal state. */
  observe(headers: { get(name: string): string | null }): RateLimitState {
    const num = (name: string): number | null => {
      const raw = headers.get(name);
      if (raw === null || raw === "") return null;
      const value = Number(raw);
      return Number.isFinite(value) ? value : null;
    };
    const state: RateLimitState = {
      requestsLeft: num("X-Rate-Limit-Requests-Left"),
      timeResetMs: num("X-Rate-Limit-Time-Reset-Ms"),
      quota: num("X-Rate-Limit-Requests-Quota"),
      windowMs: num("X-Rate-Limit-Time-Window-Ms"),
      observedAt: this.now(),
    };
    this.state = state;

    const delay = this.computeDelay(state);
    if (delay > 0) this.notBefore = Math.max(this.notBefore, this.now() + delay);
    return state;
  }

  /**
   * Delay to apply before the *next* request given an observed header set.
   * Exposed for tests and for surfacing throttle state in the UI.
   */
  computeDelay(state: RateLimitState): number {
    const { requestsLeft, timeResetMs } = state;
    if (requestsLeft === null || timeResetMs === null) return 0;
    if (timeResetMs <= 0) return 0;
    // Quota exhausted: wait out the whole window.
    if (requestsLeft <= 0) return timeResetMs;
    if (requestsLeft >= this.threshold) return 0;
    // Spread the remaining requests over the remaining window.
    return Math.ceil(timeResetMs / (requestsLeft + 1));
  }

  /** Milliseconds the caller must wait before issuing the next request. */
  delayForNext(): number {
    return Math.max(0, this.notBefore - this.now());
  }

  /** Force a hard wait (used after an actual 429). */
  penalize(ms: number): void {
    if (ms > 0) this.notBefore = Math.max(this.notBefore, this.now() + ms);
  }

  snapshot(): RateLimitState | null {
    return this.state;
  }
}

/** Minimal FIFO semaphore for bounded concurrency. */
class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async acquire(): Promise<() => void> {
    if (this.active < this.limit) {
      this.active += 1;
      return () => this.release();
    }
    await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active += 1;
    return () => this.release();
  }

  private release(): void {
    this.active -= 1;
    const next = this.queue.shift();
    if (next) next();
  }
}

/** Decorrelated jitter backoff, capped. */
export function backoffMs(attempt: number, base = 500, cap = MAX_BACKOFF_MS): number {
  const exp = Math.min(cap, base * 2 ** Math.max(0, attempt - 1));
  return Math.floor(exp / 2 + Math.random() * (exp / 2));
}

type QueryValue = string | number | boolean | undefined;

export interface ImageCreateOptions {
  altText?: string;
  isThumbnail?: boolean;
  sortOrder?: number;
}

export interface ImageUpdate {
  description?: string;
  is_thumbnail?: boolean;
  sort_order?: number;
  image_url?: string;
}

export class BigCommerceClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;
  private readonly rawFetchImpl: RawFetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly semaphore: Semaphore;
  private readonly logger: BigCommerceConfig["logger"];
  readonly limiter: AdaptiveRateLimiter;
  /** Rolling counters for the health/monitor endpoint. */
  readonly stats = { requests: 0, retries: 0, rateLimitHits: 0, errors: 0 };
  private brandIndex: Map<number, string> | null = null;
  private brandIndexAt = 0;

  constructor(config: BigCommerceConfig) {
    if (!config.storeHash) throw new Error("storeHash is required");
    if (!config.accessToken) throw new Error("accessToken is required");
    if (!/^[a-z0-9]+$/i.test(config.storeHash)) {
      throw new Error("storeHash must be alphanumeric");
    }
    const apiBase = (config.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, "");
    this.baseUrl = `${apiBase}/stores/${config.storeHash}/v3`;
    this.token = config.accessToken;
    this.maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = config.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    this.rawFetchImpl =
      config.rawFetchImpl ?? (globalThis.fetch as unknown as RawFetchLike);
    this.sleep = config.sleepImpl ?? defaultSleep;
    this.semaphore = new Semaphore(Math.max(1, config.concurrency ?? DEFAULT_CONCURRENCY));
    this.logger = config.logger;
    this.limiter = new AdaptiveRateLimiter(
      config.throttleThreshold ?? DEFAULT_THROTTLE_THRESHOLD
    );
  }

  /* ---------------------------------------------------------------- */
  /* Low-level request: adaptive throttle + retry + typed errors       */
  /* ---------------------------------------------------------------- */

  private buildUrl(path: string, query?: Record<string, QueryValue>): string {
    const url = new URL(`${this.baseUrl}${path}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === "") continue;
        url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  private async request<T>(
    method: string,
    path: string,
    options: { query?: Record<string, QueryValue>; body?: unknown } = {}
  ): Promise<T> {
    const release = await this.semaphore.acquire();
    try {
      return await this.requestUnguarded<T>(method, path, options);
    } finally {
      release();
    }
  }

  private async requestUnguarded<T>(
    method: string,
    path: string,
    options: { query?: Record<string, QueryValue>; body?: unknown } = {}
  ): Promise<T> {
    const url = this.buildUrl(path, options.query);
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;

    let attempt = 0;
    for (;;) {
      // Adaptive pacing derived from the last observed rate-limit headers.
      const wait = this.limiter.delayForNext();
      if (wait > 0) await this.sleep(wait);

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      let response: Awaited<ReturnType<FetchLike>>;
      this.stats.requests += 1;
      try {
        response = await this.fetchImpl(url, {
          method,
          headers: {
            "X-Auth-Token": this.token,
            "Content-Type": "application/json",
            Accept: "application/json",
            "User-Agent": "fotohub-bigcommerce/1.1",
          },
          body: payload,
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        const aborted =
          (err as { name?: string }).name === "AbortError" ||
          (err as { name?: string }).name === "TimeoutError";
        if (attempt < this.maxRetries) {
          attempt += 1;
          this.stats.retries += 1;
          this.log("warn", `retrying ${method} ${path} after network error`, {
            attempt,
            aborted,
          });
          await this.sleep(backoffMs(attempt));
          continue;
        }
        this.stats.errors += 1;
        if (aborted) throw new BigCommerceTimeoutError(this.timeoutMs, path);
        throw new BigCommerceApiError(
          `BigCommerce ${method} ${path} network error: ${
            err instanceof Error ? err.message : String(err)
          }`,
          0
        );
      }
      clearTimeout(timer);

      const rate = this.limiter.observe(response.headers);

      if (response.status === 429) {
        this.stats.rateLimitHits += 1;
        const resetMs = rate.timeResetMs ?? 0;
        const waitMs = resetMs > 0 ? resetMs : backoffMs(attempt + 1, 1000);
        if (attempt < this.maxRetries) {
          attempt += 1;
          this.stats.retries += 1;
          this.limiter.penalize(waitMs);
          this.log("warn", `rate limited on ${method} ${path}`, { waitMs, attempt });
          continue;
        }
        this.stats.errors += 1;
        throw new BigCommerceRateLimitError(waitMs, await safeBody(response));
      }

      if (response.status >= 500 && attempt < this.maxRetries) {
        attempt += 1;
        this.stats.retries += 1;
        this.log("warn", `retrying ${method} ${path} after ${response.status}`, { attempt });
        await this.sleep(backoffMs(attempt));
        continue;
      }

      if (response.status === 204) return undefined as T;

      const body = await safeBody(response);

      if (!response.ok) {
        this.stats.errors += 1;
        throw new BigCommerceApiError(
          describeError(method, path, response.status, body),
          response.status,
          body,
          extractFieldErrors(body)
        );
      }

      return body as T;
    }
  }

  private log(
    level: "debug" | "warn" | "error",
    message: string,
    meta?: unknown
  ): void {
    if (this.logger) this.logger(level, message, meta);
  }

  /* ---------------------------------------------------------------- */
  /* Products — list / iterate / get                                   */
  /* ---------------------------------------------------------------- */

  /** Translate a ProductQuery into V3 query params. */
  private productParams(query: ProductQuery): Record<string, QueryValue> {
    const params: Record<string, QueryValue> = {
      limit: clamp(query.limit ?? 50, 1, 250),
      page: Math.max(1, query.page ?? 1),
    };

    const include = query.include ?? ["images", "custom_fields"];
    if (include.length > 0) params["include"] = include.join(",");
    if (query.includeFields && query.includeFields.length > 0) {
      // Client-side filters need their source fields present in the payload.
      const needed = new Set(query.includeFields);
      if (query.maxDescriptionLength !== undefined) needed.add("description");
      params["include_fields"] = [...needed].join(",");
    }

    if (query.keyword) params["keyword"] = query.keyword;
    if (query.categories && query.categories.length > 0) {
      params["categories:in"] = query.categories.join(",");
    }
    if (query.ids && query.ids.length > 0) params["id:in"] = query.ids.join(",");
    if (query.brandId !== undefined) params["brand_id"] = query.brandId;
    if (query.availability) params["availability"] = query.availability;
    if (query.isVisible !== undefined) params["is_visible"] = query.isVisible;
    if (query.sku) params["sku"] = query.sku;
    if (query.type) params["type"] = query.type;
    if (query.dateModifiedMin) params["date_modified:min"] = query.dateModifiedMin;
    if (query.sort) params["sort"] = query.sort;
    if (query.direction) params["direction"] = query.direction;
    if (query.priceMin !== undefined) params["price:min"] = query.priceMin;
    if (query.priceMax !== undefined) params["price:max"] = query.priceMax;
    if (query.inventoryMin !== undefined) params["inventory_level:min"] = query.inventoryMin;
    if (query.inventoryMax !== undefined) params["inventory_level:max"] = query.inventoryMax;
    return params;
  }

  /** Apply the filters BigCommerce cannot express server-side. */
  private applyClientFilters(products: BCProduct[], query: ProductQuery): BCProduct[] {
    let out = products;
    if (query.maxDescriptionLength !== undefined) {
      const max = query.maxDescriptionLength;
      out = out.filter((p) => plainTextLength(p.description) < max);
    }
    if (query.maxImages !== undefined) {
      const max = query.maxImages;
      out = out.filter((p) => (p.images?.length ?? 0) < max);
    }
    if (query.requireImage) {
      out = out.filter((p) => (p.images?.length ?? 0) > 0 || Boolean(p.primary_image));
    }
    if (query.missingAltText) {
      out = out.filter((p) =>
        (p.images ?? []).some((i) => !i.description || i.description.trim() === "")
      );
    }
    return out;
  }

  /**
   * List products with server-side filters (keyword, categories:in, brand_id,
   * availability, is_visible, sku, price/inventory ranges) plus the
   * client-side filters BigCommerce has no support for.
   */
  async getProducts(query: ProductQuery = {}): Promise<ProductPage> {
    const res = await this.request<BCListResponse<BCProduct>>(
      "GET",
      "/catalog/products",
      { query: this.productParams(query) }
    );

    const products = this.applyClientFilters(res.data, query);
    const pagination: BCPagination = res.meta.pagination ?? {
      total: products.length,
      count: products.length,
      per_page: query.limit ?? 50,
      current_page: query.page ?? 1,
      total_pages: 1,
    };
    // `count` must describe what we actually return; `total`/`total_pages` stay
    // server-side so the caller can keep paging (client-side filters can empty
    // a page without meaning the result set ended).
    return {
      products,
      pagination: { ...pagination, count: products.length },
      clientFiltered: products.length !== res.data.length,
    };
  }

  /**
   * Async iterator over every product matching the query, paging server-side.
   * `maxPages` guards against runaway loops on huge catalogs.
   */
  async *iterateProducts(
    query: ProductQuery = {},
    options: { maxPages?: number; maxItems?: number } = {}
  ): AsyncGenerator<BCProduct, void, void> {
    const maxPages = options.maxPages ?? 200;
    const maxItems = options.maxItems ?? Number.POSITIVE_INFINITY;
    let page = Math.max(1, query.page ?? 1);
    let emitted = 0;
    for (let i = 0; i < maxPages; i += 1) {
      const res = await this.request<BCListResponse<BCProduct>>(
        "GET",
        "/catalog/products",
        { query: this.productParams({ ...query, page, limit: query.limit ?? 250 }) }
      );
      const filtered = this.applyClientFilters(res.data, query);
      for (const product of filtered) {
        yield product;
        emitted += 1;
        if (emitted >= maxItems) return;
      }
      const pagination = res.meta.pagination;
      // Stop on the raw page size, not the filtered count.
      if (!pagination || pagination.current_page >= pagination.total_pages) return;
      if (res.data.length === 0) return;
      page += 1;
    }
  }

  /** Collect ids for every product matching a query (bounded). */
  async collectProductIds(
    query: ProductQuery = {},
    cap = 2000
  ): Promise<{ ids: number[]; truncated: boolean }> {
    const ids: number[] = [];
    // Only the id (plus filter inputs) is needed here — trim hard.
    const trimmed: ProductQuery = {
      ...query,
      limit: 250,
      include: query.missingAltText || query.maxImages !== undefined ? ["images"] : [],
      includeFields: query.maxDescriptionLength !== undefined ? ["description"] : ["name"],
    };
    for await (const product of this.iterateProducts(trimmed, { maxItems: cap + 1 })) {
      ids.push(product.id);
      if (ids.length > cap) return { ids: ids.slice(0, cap), truncated: true };
    }
    return { ids, truncated: false };
  }

  async getProduct(
    productId: number,
    include: string[] = ["images", "custom_fields", "variants"]
  ): Promise<BCProduct> {
    const res = await this.request<BCItemResponse<BCProduct>>(
      "GET",
      `/catalog/products/${assertId(productId, "productId")}`,
      { query: { include: include.join(",") } }
    );
    return res.data;
  }

  /**
   * Fetch many products in one round-trip via `id:in`. BigCommerce caps the
   * URL length, so ids are chunked. Order follows the input ids.
   */
  async getProductsByIds(
    productIds: number[],
    options: { include?: string[]; includeFields?: string[] } = {}
  ): Promise<BCProduct[]> {
    const unique = [...new Set(productIds.map((id) => assertId(id, "productId")))];
    const byId = new Map<number, BCProduct>();
    for (const chunk of chunkArray(unique, 50)) {
      const res = await this.request<BCListResponse<BCProduct>>(
        "GET",
        "/catalog/products",
        {
          query: {
            "id:in": chunk.join(","),
            limit: chunk.length,
            include: (options.include ?? ["images", "custom_fields", "variants"]).join(","),
            ...(options.includeFields
              ? { include_fields: options.includeFields.join(",") }
              : {}),
          },
        }
      );
      for (const product of res.data) byId.set(product.id, product);
    }
    return unique.map((id) => byId.get(id)).filter((p): p is BCProduct => Boolean(p));
  }

  /** Products for the picker with a trimmed payload. */
  async getProductsForPicker(query: ProductQuery = {}): Promise<ProductPage> {
    return this.getProducts({
      ...query,
      include: query.include ?? ["images"],
      includeFields: query.includeFields ?? [...PICKER_INCLUDE_FIELDS],
    });
  }

  /* ---------------------------------------------------------------- */
  /* Products — update                                                 */
  /* ---------------------------------------------------------------- */

  /**
   * Update product content fields: description, page_title, meta_description,
   * meta_keywords, search_keywords, name.
   */
  async updateProduct(productId: number, update: BCProductUpdate): Promise<BCProduct> {
    const clean = pruneUndefined(update);
    if (Object.keys(clean).length === 0) {
      return this.getProduct(productId, []);
    }
    const res = await this.request<BCItemResponse<BCProduct>>(
      "PUT",
      `/catalog/products/${assertId(productId, "productId")}`,
      { body: clean }
    );
    return res.data;
  }

  /**
   * Batch product update — V3 accepts an array on PUT /catalog/products (max
   * 10 per call). Falls back to per-product PUTs if the batch endpoint rejects
   * the payload, so a store on an older API tier still works.
   */
  async updateProductsBatch(
    updates: BCProductBatchUpdate[]
  ): Promise<{ updated: number[]; failed: Array<{ id: number; error: string }> }> {
    const updated: number[] = [];
    const failed: Array<{ id: number; error: string }> = [];

    for (const chunk of chunkArray(updates, 10)) {
      const body = chunk.map((u) => pruneUndefined(u) as BCProductBatchUpdate);
      try {
        const res = await this.request<BCListResponse<BCProduct>>(
          "PUT",
          "/catalog/products",
          { body }
        );
        for (const product of res.data) updated.push(product.id);
        // Anything the batch silently dropped is reported as failed.
        for (const u of chunk) {
          if (!res.data.some((p) => p.id === u.id)) {
            failed.push({ id: u.id, error: "not returned by batch update" });
          }
        }
      } catch (err) {
        // Batch rejected — degrade to individual updates so one bad product
        // cannot poison the other nine.
        for (const u of chunk) {
          const { id, ...fields } = u;
          try {
            await this.updateProduct(id, fields);
            updated.push(id);
          } catch (inner) {
            failed.push({
              id,
              error: inner instanceof Error ? inner.message : String(inner),
            });
          }
        }
        this.log("warn", "batch product update fell back to single updates", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { updated, failed };
  }

  /* ---------------------------------------------------------------- */
  /* Product images                                                    */
  /* ---------------------------------------------------------------- */

  async listProductImages(productId: number): Promise<BCProductImage[]> {
    const res = await this.request<BCListResponse<BCProductImage>>(
      "GET",
      `/catalog/products/${assertId(productId, "productId")}/images`,
      { query: { limit: 250 } }
    );
    return res.data;
  }

  async getProductImage(productId: number, imageId: number): Promise<BCProductImage> {
    const res = await this.request<BCItemResponse<BCProductImage>>(
      "GET",
      `/catalog/products/${assertId(productId, "productId")}/images/${assertId(
        imageId,
        "imageId"
      )}`
    );
    return res.data;
  }

  /**
   * Attach a remote image to a product. BigCommerce downloads image_url
   * itself — no manual upload needed. `description` is the alt text.
   */
  async createProductImage(
    productId: number,
    imageUrl: string,
    options: ImageCreateOptions = {}
  ): Promise<BCProductImage> {
    const res = await this.request<BCItemResponse<BCProductImage>>(
      "POST",
      `/catalog/products/${assertId(productId, "productId")}/images`,
      {
        body: {
          image_url: imageUrl,
          description: options.altText ?? "",
          is_thumbnail: options.isThumbnail ?? false,
          ...(options.sortOrder !== undefined ? { sort_order: options.sortOrder } : {}),
        },
      }
    );
    return res.data;
  }

  /**
   * Attach an image by uploading raw bytes (multipart/form-data). Fallback for
   * hosts BigCommerce cannot fetch (signed URLs, private buckets).
   */
  async uploadProductImage(
    productId: number,
    file: { data: Buffer; filename: string; contentType: string },
    options: ImageCreateOptions = {}
  ): Promise<BCProductImage> {
    const boundary = `----fotohub${Math.random().toString(36).slice(2)}`;
    const parts: Buffer[] = [];
    const push = (s: string): void => void parts.push(Buffer.from(s, "utf8"));

    push(`--${boundary}\r\n`);
    push(
      `Content-Disposition: form-data; name="image_file"; filename="${file.filename.replace(
        /"/g,
        ""
      )}"\r\n`
    );
    push(`Content-Type: ${file.contentType}\r\n\r\n`);
    parts.push(file.data);
    push("\r\n");
    const fields: Record<string, string> = {
      description: options.altText ?? "",
      is_thumbnail: String(options.isThumbnail ?? false),
    };
    if (options.sortOrder !== undefined) fields["sort_order"] = String(options.sortOrder);
    for (const [name, value] of Object.entries(fields)) {
      push(`--${boundary}\r\n`);
      push(`Content-Disposition: form-data; name="${name}"\r\n\r\n`);
      push(`${value}\r\n`);
    }
    push(`--${boundary}--\r\n`);
    const body = Buffer.concat(parts);

    // Multipart bypasses `request()` (which JSON-encodes) but keeps the
    // throttle by paying the same limiter debt.
    const release = await this.semaphore.acquire();
    try {
      const wait = this.limiter.delayForNext();
      if (wait > 0) await this.sleep(wait);
      const url = this.buildUrl(
        `/catalog/products/${assertId(productId, "productId")}/images`
      );
      const response = await this.rawFetchImpl(url, {
        method: "POST",
        headers: {
          "X-Auth-Token": this.token,
          Accept: "application/json",
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
        },
        body: new Uint8Array(body),
      });
      this.limiter.observe(response.headers);
      const parsed = await safeBody(response);
      if (!response.ok) {
        throw new BigCommerceApiError(
          describeError("POST", "/images (multipart)", response.status, parsed),
          response.status,
          parsed
        );
      }
      return (parsed as BCItemResponse<BCProductImage>).data;
    } finally {
      release();
    }
  }

  /** Update an existing product image (alt text via description, order, thumb). */
  async updateProductImage(
    productId: number,
    imageId: number,
    update: ImageUpdate
  ): Promise<BCProductImage> {
    const res = await this.request<BCItemResponse<BCProductImage>>(
      "PUT",
      `/catalog/products/${assertId(productId, "productId")}/images/${assertId(
        imageId,
        "imageId"
      )}`,
      { body: pruneUndefined(update) }
    );
    return res.data;
  }

  /** Set the alt text (image description) on one image. */
  async setImageAltText(
    productId: number,
    imageId: number,
    altText: string
  ): Promise<BCProductImage> {
    return this.updateProductImage(productId, imageId, { description: altText });
  }

  /** Promote an image to the product thumbnail. */
  async setThumbnail(productId: number, imageId: number): Promise<BCProductImage> {
    return this.updateProductImage(productId, imageId, { is_thumbnail: true });
  }

  /** Reorder images; index in the array becomes sort_order. */
  async reorderImages(productId: number, imageIds: number[]): Promise<void> {
    for (let i = 0; i < imageIds.length; i += 1) {
      const id = imageIds[i];
      if (id === undefined) continue;
      await this.updateProductImage(productId, id, { sort_order: i });
    }
  }

  async deleteProductImage(productId: number, imageId: number): Promise<void> {
    await this.request<void>(
      "DELETE",
      `/catalog/products/${assertId(productId, "productId")}/images/${assertId(
        imageId,
        "imageId"
      )}`
    );
  }

  /* ---------------------------------------------------------------- */
  /* Variants                                                          */
  /* ---------------------------------------------------------------- */

  async listVariants(productId: number): Promise<BCVariant[]> {
    const res = await this.request<BCListResponse<BCVariant>>(
      "GET",
      `/catalog/products/${assertId(productId, "productId")}/variants`,
      { query: { limit: 250 } }
    );
    return res.data;
  }

  async getVariant(productId: number, variantId: number): Promise<BCVariant> {
    const res = await this.request<BCItemResponse<BCVariant>>(
      "GET",
      `/catalog/products/${assertId(productId, "productId")}/variants/${assertId(
        variantId,
        "variantId"
      )}`
    );
    return res.data;
  }

  async updateVariant(
    productId: number,
    variantId: number,
    update: BCVariantUpdate
  ): Promise<BCVariant> {
    const res = await this.request<BCItemResponse<BCVariant>>(
      "PUT",
      `/catalog/products/${assertId(productId, "productId")}/variants/${assertId(
        variantId,
        "variantId"
      )}`,
      { body: pruneUndefined(update) }
    );
    return res.data;
  }

  /**
   * Set a variant's image. BigCommerce fetches image_url natively, exactly
   * like product images.
   */
  async setVariantImage(
    productId: number,
    variantId: number,
    imageUrl: string
  ): Promise<BCVariant> {
    return this.updateVariant(productId, variantId, { image_url: imageUrl });
  }

  /**
   * Batch variant update — V3 accepts an array on PUT /catalog/variants (each
   * entry must carry `id` and `product_id`). Degrades to per-variant PUTs when
   * the batch endpoint rejects the payload.
   */
  async updateVariantsBatch(
    updates: Array<BCVariantUpdate & { id: number; product_id: number }>
  ): Promise<{ updated: number[]; failed: Array<{ id: number; error: string }> }> {
    const updated: number[] = [];
    const failed: Array<{ id: number; error: string }> = [];

    for (const chunk of chunkArray(updates, 10)) {
      try {
        const res = await this.request<BCListResponse<BCVariant>>(
          "PUT",
          "/catalog/variants",
          { body: chunk.map((u) => pruneUndefined(u)) }
        );
        for (const variant of res.data) updated.push(variant.id);
        for (const u of chunk) {
          if (!res.data.some((v) => v.id === u.id)) {
            failed.push({ id: u.id, error: "not returned by batch update" });
          }
        }
      } catch (err) {
        this.log("warn", "batch variant update fell back to single updates", {
          error: err instanceof Error ? err.message : String(err),
        });
        for (const u of chunk) {
          const { id, product_id: productId, ...fields } = u;
          try {
            await this.updateVariant(productId, id, fields);
            updated.push(id);
          } catch (inner) {
            failed.push({
              id,
              error: inner instanceof Error ? inner.message : String(inner),
            });
          }
        }
      }
    }
    return { updated, failed };
  }

  /* ---------------------------------------------------------------- */
  /* Custom fields (visible on storefront)                             */
  /* ---------------------------------------------------------------- */

  async listCustomFields(productId: number): Promise<BCCustomField[]> {
    const res = await this.request<BCListResponse<BCCustomField>>(
      "GET",
      `/catalog/products/${assertId(productId, "productId")}/custom-fields`,
      { query: { limit: 250 } }
    );
    return res.data;
  }

  async createCustomField(
    productId: number,
    field: { name: string; value: string }
  ): Promise<BCCustomField> {
    const res = await this.request<BCItemResponse<BCCustomField>>(
      "POST",
      `/catalog/products/${assertId(productId, "productId")}/custom-fields`,
      { body: { name: field.name, value: truncate(field.value, CUSTOM_FIELD_MAX_LENGTH) } }
    );
    return res.data;
  }

  async updateCustomField(
    productId: number,
    fieldId: number,
    field: { name: string; value: string }
  ): Promise<BCCustomField> {
    const res = await this.request<BCItemResponse<BCCustomField>>(
      "PUT",
      `/catalog/products/${assertId(productId, "productId")}/custom-fields/${assertId(
        fieldId,
        "fieldId"
      )}`,
      { body: { name: field.name, value: truncate(field.value, CUSTOM_FIELD_MAX_LENGTH) } }
    );
    return res.data;
  }

  async deleteCustomField(productId: number, fieldId: number): Promise<void> {
    await this.request<void>(
      "DELETE",
      `/catalog/products/${assertId(productId, "productId")}/custom-fields/${assertId(
        fieldId,
        "fieldId"
      )}`
    );
  }

  /**
   * Upsert custom fields by name. Values are capped at 255 chars by
   * BigCommerce — longer payloads should go to metafields (see setMetafield).
   */
  async setCustomFields(
    productId: number,
    fields: Array<{ name: string; value: string }>
  ): Promise<BCCustomField[]> {
    const existing = await this.listCustomFields(productId);
    const results: BCCustomField[] = [];
    for (const field of fields) {
      const match = existing.find((f) => f.name === field.name);
      if (match?.id !== undefined) {
        results.push(await this.updateCustomField(productId, match.id, field));
      } else {
        results.push(await this.createCustomField(productId, field));
      }
    }
    return results;
  }

  /* ---------------------------------------------------------------- */
  /* Metafields (namespace "fotohub" — drafts, faq, json_ld)           */
  /* ---------------------------------------------------------------- */

  async listMetafields(
    productId: number,
    namespace: string = FOTOHUB_NAMESPACE,
    options: { limit?: number; page?: number } = {}
  ): Promise<BCMetafield[]> {
    const res = await this.request<BCListResponse<BCMetafield>>(
      "GET",
      `/catalog/products/${assertId(productId, "productId")}/metafields`,
      {
        query: {
          namespace,
          limit: clamp(options.limit ?? 250, 1, 250),
          page: Math.max(1, options.page ?? 1),
        },
      }
    );
    return res.data;
  }

  /** Every metafield in a namespace, following pagination. */
  async listAllMetafields(
    productId: number,
    namespace: string = FOTOHUB_NAMESPACE
  ): Promise<BCMetafield[]> {
    const all: BCMetafield[] = [];
    for (let page = 1; page <= 40; page += 1) {
      const batch = await this.listMetafields(productId, namespace, { page, limit: 250 });
      all.push(...batch);
      if (batch.length < 250) break;
    }
    return all;
  }

  async createMetafield(
    productId: number,
    key: string,
    value: string,
    namespace: string = FOTOHUB_NAMESPACE,
    description?: string
  ): Promise<BCMetafield> {
    const res = await this.request<BCItemResponse<BCMetafield>>(
      "POST",
      `/catalog/products/${assertId(productId, "productId")}/metafields`,
      {
        body: {
          namespace,
          key,
          value: assertMetafieldSize(value, key),
          permission_set: "app_only",
          ...(description ? { description: truncate(description, 255) } : {}),
        },
      }
    );
    return res.data;
  }

  async updateMetafield(
    productId: number,
    metafieldId: number,
    value: string,
    description?: string
  ): Promise<BCMetafield> {
    const res = await this.request<BCItemResponse<BCMetafield>>(
      "PUT",
      `/catalog/products/${assertId(productId, "productId")}/metafields/${assertId(
        metafieldId,
        "metafieldId"
      )}`,
      {
        body: {
          value: assertMetafieldSize(value, String(metafieldId)),
          ...(description ? { description: truncate(description, 255) } : {}),
        },
      }
    );
    return res.data;
  }

  /** Upsert a metafield in the given namespace by key. */
  async setMetafield(
    productId: number,
    key: string,
    value: string,
    namespace: string = FOTOHUB_NAMESPACE,
    description?: string
  ): Promise<BCMetafield> {
    const existing = await this.listAllMetafields(productId, namespace);
    const match = existing.find((m) => m.key === key);
    if (match) {
      return this.updateMetafield(productId, match.id, value, description);
    }
    return this.createMetafield(productId, key, value, namespace, description);
  }

  async getMetafield(
    productId: number,
    key: string,
    namespace: string = FOTOHUB_NAMESPACE
  ): Promise<BCMetafield | null> {
    const existing = await this.listAllMetafields(productId, namespace);
    return existing.find((m) => m.key === key) ?? null;
  }

  async deleteMetafield(productId: number, metafieldId: number): Promise<void> {
    await this.request<void>(
      "DELETE",
      `/catalog/products/${assertId(productId, "productId")}/metafields/${assertId(
        metafieldId,
        "metafieldId"
      )}`
    );
  }

  /**
   * Store-wide product metafields in one namespace (GET
   * /catalog/products/metafields). One paged call instead of one call per
   * product — this is what makes a full draft reindex affordable.
   */
  async *iterateStoreProductMetafields(
    namespace: string = FOTOHUB_NAMESPACE,
    options: { maxPages?: number } = {}
  ): AsyncGenerator<BCMetafield, void, void> {
    const maxPages = options.maxPages ?? 200;
    for (let page = 1; page <= maxPages; page += 1) {
      const res = await this.request<BCListResponse<BCMetafield>>(
        "GET",
        "/catalog/products/metafields",
        { query: { namespace, limit: 250, page } }
      );
      for (const mf of res.data) yield mf;
      const pagination = res.meta.pagination;
      if (!pagination || pagination.current_page >= pagination.total_pages) return;
      if (res.data.length === 0) return;
    }
  }

  /**
   * Collect every product metafield in a namespace, grouped by product id.
   * Falls back to `null` when the store-wide endpoint is unavailable, so
   * callers can degrade to per-product reads.
   */
  async collectStoreProductMetafields(
    namespace: string = FOTOHUB_NAMESPACE,
    cap = 20_000
  ): Promise<Map<number, BCMetafield[]> | null> {
    const byProduct = new Map<number, BCMetafield[]>();
    let count = 0;
    try {
      for await (const mf of this.iterateStoreProductMetafields(namespace)) {
        const bucket = byProduct.get(mf.resource_id) ?? [];
        bucket.push(mf);
        byProduct.set(mf.resource_id, bucket);
        count += 1;
        if (count >= cap) break;
      }
    } catch (err) {
      this.log("warn", "store-wide metafield listing unavailable", {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
    return byProduct;
  }

  /* ---------------------------------------------------------------- */
  /* Categories & brands                                               */
  /* ---------------------------------------------------------------- */

  /** Flat category list (all pages). */
  async getCategories(): Promise<BCCategory[]> {
    const all: BCCategory[] = [];
    for (let page = 1; page <= 40; page += 1) {
      const res = await this.request<BCListResponse<BCCategory>>(
        "GET",
        "/catalog/categories",
        { query: { limit: 250, page } }
      );
      all.push(...res.data);
      const pagination = res.meta.pagination;
      if (!pagination || pagination.current_page >= pagination.total_pages) break;
    }
    return all;
  }

  /**
   * Category tree with resolved "A > B > C" paths, used for the filter
   * dropdown and for the product-context builder.
   */
  async getCategoryTree(): Promise<{
    nodes: BCCategoryNode[];
    byId: Map<number, BCCategoryNode>;
  }> {
    const flat = await this.getCategories();
    const byId = new Map<number, BCCategoryNode>();
    for (const cat of flat) {
      byId.set(cat.id, { ...cat, path: cat.name, depth: 0, children: [] });
    }
    const roots: BCCategoryNode[] = [];
    for (const node of byId.values()) {
      const parent = node.parent_id ? byId.get(node.parent_id) : undefined;
      if (parent) parent.children.push(node);
      else roots.push(node);
    }
    // Resolve paths/depths iteratively (no recursion — categories can be deep
    // and a cycle in bad data must not blow the stack).
    const stack: Array<{ node: BCCategoryNode; prefix: string; depth: number }> = roots.map(
      (node) => ({ node, prefix: "", depth: 0 })
    );
    const seen = new Set<number>();
    while (stack.length > 0) {
      const entry = stack.pop();
      if (!entry) break;
      if (seen.has(entry.node.id)) continue;
      seen.add(entry.node.id);
      entry.node.path = entry.prefix
        ? `${entry.prefix} > ${entry.node.name}`
        : entry.node.name;
      entry.node.depth = entry.depth;
      for (const child of entry.node.children) {
        stack.push({ node: child, prefix: entry.node.path, depth: entry.depth + 1 });
      }
    }
    return { nodes: roots, byId };
  }

  async getBrands(): Promise<BCBrand[]> {
    const all: BCBrand[] = [];
    for (let page = 1; page <= 20; page += 1) {
      const res = await this.request<BCListResponse<BCBrand>>("GET", "/catalog/brands", {
        query: { limit: 250, page },
      });
      all.push(...res.data);
      const pagination = res.meta.pagination;
      if (!pagination || pagination.current_page >= pagination.total_pages) break;
    }
    return all;
  }

  /**
   * Brand names by id. Cached for the process lifetime of the client because a
   * catalog's brand list changes far more slowly than a bulk job runs.
   */
  async getBrandIndex(): Promise<Map<number, string>> {
    if (this.brandIndex && Date.now() - this.brandIndexAt < CATALOG_CACHE_MS) {
      return this.brandIndex;
    }
    const brands = await this.getBrands();
    this.brandIndex = new Map(brands.map((b) => [b.id, b.name]));
    this.brandIndexAt = Date.now();
    return this.brandIndex;
  }

  /** Drop the cached brand list (called after a settings change/reconnect). */
  clearCaches(): void {
    this.brandIndex = null;
    this.brandIndexAt = 0;
  }

  /* ---------------------------------------------------------------- */
  /* Store webhooks (BigCommerce -> us)                                */
  /* ---------------------------------------------------------------- */

  async listWebhooks(): Promise<BCWebhook[]> {
    const res = await this.request<BCListResponse<BCWebhook>>("GET", "/hooks", {
      query: { limit: 250 },
    });
    return res.data;
  }

  async createWebhook(
    scope: string,
    destination: string,
    headers: Record<string, string> = {}
  ): Promise<BCWebhook> {
    // BigCommerce rejects non-https destinations outright; fail fast with a
    // message the merchant can act on instead of a raw 422.
    if (!/^https:\/\//i.test(destination)) {
      throw new BigCommerceApiError(
        `Webhook destination must be an https URL (got "${destination}"); set PUBLIC_URL to your public https host`,
        400
      );
    }
    const res = await this.request<BCItemResponse<BCWebhook>>("POST", "/hooks", {
      body: { scope, destination, is_active: true, headers },
    });
    return res.data;
  }

  async deleteWebhook(hookId: number): Promise<void> {
    await this.request<void>("DELETE", `/hooks/${assertId(hookId, "hookId")}`);
  }

  /**
   * Ensure exactly one active webhook per scope pointing at `destination`.
   * Stale hooks for the same scope with a different destination are removed.
   */
  async ensureWebhooks(
    scopes: string[],
    destination: string,
    headers: Record<string, string> = {}
  ): Promise<{ created: string[]; kept: string[]; removed: number[] }> {
    const existing = await this.listWebhooks();
    const created: string[] = [];
    const kept: string[] = [];
    const removed: number[] = [];
    for (const scope of scopes) {
      const matches = existing.filter((h) => h.scope === scope);
      const good = matches.find((h) => h.destination === destination && h.is_active);
      if (good) kept.push(scope);
      else {
        await this.createWebhook(scope, destination, headers);
        created.push(scope);
      }
      for (const stale of matches) {
        if (stale.destination !== destination) {
          try {
            await this.deleteWebhook(stale.id);
            removed.push(stale.id);
          } catch {
            /* best effort */
          }
        }
      }
    }
    return { created, kept, removed };
  }

  /* ---------------------------------------------------------------- */
  /* Store info / health                                               */
  /* ---------------------------------------------------------------- */

  /** Lightweight connectivity check — one product, minimal payload. */
  async healthCheck(): Promise<{
    ok: boolean;
    error?: string;
    catalogSize?: number;
    rateLimit?: RateLimitState | null;
  }> {
    try {
      const res = await this.request<BCListResponse<BCProduct>>(
        "GET",
        "/catalog/products",
        { query: { limit: 1, include_fields: "name" } }
      );
      return {
        ok: true,
        catalogSize: res.meta.pagination?.total,
        rateLimit: this.limiter.snapshot(),
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Store profile (name, currency, plan) for the settings screen. */
  async getStoreInfo(): Promise<BCStoreProfile> {
    // /store lives on V2; the V3 base URL must be rewritten for it.
    const url = `${this.baseUrl.replace(/\/v3$/, "")}/v2/store`;
    const response = await this.rawFetchImpl(url, {
      method: "GET",
      headers: {
        "X-Auth-Token": this.token,
        Accept: "application/json",
      },
    });
    this.limiter.observe(response.headers);
    const body = await safeBody(response);
    if (!response.ok) {
      throw new BigCommerceApiError(
        describeError("GET", "/v2/store", response.status, body),
        response.status,
        body
      );
    }
    const raw = (body ?? {}) as Record<string, unknown>;
    const str = (key: string): string | undefined =>
      typeof raw[key] === "string" ? (raw[key] as string) : undefined;
    const profile: BCStoreProfile = { raw };
    for (const key of [
      "id",
      "name",
      "domain",
      "secure_url",
      "currency",
      "currency_symbol",
      "language",
      "plan_name",
      "status",
    ] as const) {
      const value = str(key);
      if (value !== undefined) profile[key] = value;
    }
    const tz = raw["timezone"];
    if (tz && typeof tz === "object" && typeof (tz as { name?: unknown }).name === "string") {
      profile.timezone = { name: (tz as { name: string }).name };
    }
    return profile;
  }
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

async function safeBody(response: {
  text(): Promise<string>;
}): Promise<unknown> {
  const text = await response.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function describeError(
  method: string,
  path: string,
  status: number,
  body: unknown
): string {
  const detail =
    body && typeof body === "object" && "title" in body
      ? String((body as { title?: unknown }).title)
      : typeof body === "string"
        ? body.slice(0, 200)
        : undefined;
  const hint =
    status === 401
      ? " (check the store API account token)"
      : status === 403
        ? " (the API account is missing a required OAuth scope)"
        : "";
  return `BigCommerce API ${method} ${path} failed with ${status}${
    detail ? `: ${detail}` : ""
  }${hint}`;
}

function extractFieldErrors(body: unknown): Record<string, string> | undefined {
  if (!body || typeof body !== "object") return undefined;
  const errors = (body as { errors?: unknown }).errors;
  if (!errors || typeof errors !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(errors as Record<string, unknown>)) {
    out[key] = typeof value === "string" ? value : JSON.stringify(value);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function chunkArray<T>(items: readonly T[], size: number): T[][] {
  if (size <= 0) throw new Error("chunk size must be > 0");
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size) as T[]);
  return out;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

function assertMetafieldSize(value: string, key: string): string {
  if (Buffer.byteLength(value, "utf8") > METAFIELD_MAX_LENGTH) {
    throw new BigCommerceApiError(
      `Metafield "${key}" exceeds the ${METAFIELD_MAX_LENGTH}-byte BigCommerce limit`,
      413
    );
  }
  return value;
}

function assertId(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new BigCommerceApiError(`${name} must be a positive integer`, 400);
  }
  return value;
}

function pruneUndefined<T extends object>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) (out as Record<string, unknown>)[key] = value;
  }
  return out;
}
