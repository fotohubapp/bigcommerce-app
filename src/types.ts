/**
 * Shared types for @fotohub/bigcommerce.
 *
 * Covers the BigCommerce V3 catalog surface used by this integration and the
 * frozen FOTOhub commerce-bridge REST contract.
 */

/* ------------------------------------------------------------------------ */
/* BigCommerce V3 catalog types                                              */
/* ------------------------------------------------------------------------ */

/** Minimal fetch signature we depend on — lets tests inject a stub. */
export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | undefined;
    signal?: AbortSignal;
  }
) => Promise<{
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export interface BigCommerceConfig {
  /** Store hash, e.g. "abc123" from https://store-abc123.mybigcommerce.com */
  storeHash: string;
  /** Store-level API account access token (X-Auth-Token). */
  accessToken: string;
  /** Override the API base URL (testing). Default: https://api.bigcommerce.com */
  apiBase?: string;
  /** Max automatic retries on 429/5xx responses. Default: 5 */
  maxRetries?: number;
  /** Per-request timeout in ms. Default: 30000 */
  timeoutMs?: number;
  /**
   * Below this many remaining requests in the current rate-limit window the
   * client starts spreading calls across the remaining window time instead of
   * firing them back to back. Default: 20
   */
  throttleThreshold?: number;
  /** Max concurrent in-flight requests. Default: 4 */
  concurrency?: number;
  /** Injectable fetch (tests). Defaults to global fetch. */
  fetchImpl?: FetchLike;
  /**
   * Injectable binary-capable fetch for the multipart image upload and the V2
   * `/store` call, which cannot go through the JSON `FetchLike`. Defaults to
   * global fetch.
   */
  rawFetchImpl?: RawFetchLike;
  /** Injectable sleep (tests). Defaults to setTimeout. */
  sleepImpl?: (ms: number) => Promise<void>;
  /** Structured log sink; receives already-redacted messages. */
  logger?: (level: "debug" | "warn" | "error", message: string, meta?: unknown) => void;
}

/** Fetch signature for binary/multipart requests (upload, V2 store info). */
export type RawFetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: Uint8Array | string | undefined;
  }
) => Promise<{
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

/** Snapshot of the BigCommerce rate-limit headers. */
export interface RateLimitState {
  /** X-Rate-Limit-Requests-Left */
  requestsLeft: number | null;
  /** X-Rate-Limit-Time-Reset-Ms */
  timeResetMs: number | null;
  /** X-Rate-Limit-Requests-Quota */
  quota: number | null;
  /** X-Rate-Limit-Time-Window-Ms */
  windowMs: number | null;
  /** Local ms timestamp when the headers were observed. */
  observedAt: number;
}

export interface BCProductImage {
  id: number;
  product_id: number;
  is_thumbnail: boolean;
  sort_order: number;
  /** Alt text. */
  description: string;
  image_file?: string;
  url_zoom?: string;
  url_standard?: string;
  url_thumbnail?: string;
  url_tiny?: string;
}

export interface BCCustomField {
  id?: number;
  name: string;
  value: string;
}

export interface BCVariantOptionValue {
  id: number;
  label: string;
  option_id: number;
  option_display_name: string;
}

export interface BCVariant {
  id: number;
  product_id: number;
  sku: string;
  price?: number | null;
  calculated_price?: number | null;
  inventory_level?: number;
  image_url?: string;
  option_values?: BCVariantOptionValue[];
}

export interface BCVariantUpdate {
  sku?: string;
  price?: number | null;
  image_url?: string;
}

export interface BCProduct {
  id: number;
  name: string;
  type: string;
  sku: string;
  description: string;
  price: number;
  categories: number[];
  brand_id?: number;
  inventory_level?: number;
  is_visible: boolean;
  availability?: "available" | "disabled" | "preorder";
  page_title: string;
  meta_keywords: string[];
  meta_description: string;
  search_keywords: string;
  images?: BCProductImage[];
  /** Present when include=primary_image. */
  primary_image?: BCProductImage;
  variants?: BCVariant[];
  custom_fields?: BCCustomField[];
  weight?: number;
  width?: number;
  height?: number;
  depth?: number;
  condition?: string;
  date_created?: string;
  date_modified?: string;
}

export interface BCProductUpdate {
  name?: string;
  description?: string;
  page_title?: string;
  meta_keywords?: string[];
  meta_description?: string;
  search_keywords?: string;
}

/** Batch (PUT /catalog/products) entry — requires the product id. */
export interface BCProductBatchUpdate extends BCProductUpdate {
  id: number;
}

export interface BCCategory {
  id: number;
  parent_id: number;
  name: string;
  description?: string;
  is_visible?: boolean;
  sort_order?: number;
}

/** Category with its resolved ancestor path, e.g. "Home > Shoes > Running". */
export interface BCCategoryNode extends BCCategory {
  path: string;
  depth: number;
  children: BCCategoryNode[];
}

export interface BCBrand {
  id: number;
  name: string;
  page_title?: string;
  image_url?: string;
}

/** Subset of the V2 /store payload the settings screen and context builder use. */
export interface BCStoreProfile {
  id?: string;
  name?: string;
  domain?: string;
  secure_url?: string;
  currency?: string;
  currency_symbol?: string;
  language?: string;
  plan_name?: string;
  status?: string;
  timezone?: { name?: string } | undefined;
  raw?: Record<string, unknown>;
}

/** Registered BigCommerce store webhook. */
export interface BCWebhook {
  id: number;
  scope: string;
  destination: string;
  is_active: boolean;
  created_at?: number;
  updated_at?: number;
}

export interface BCMetafield {
  id: number;
  key: string;
  value: string;
  namespace: string;
  permission_set: string;
  resource_type: string;
  resource_id: number;
  description?: string;
  date_created?: string;
  date_modified?: string;
}

export interface BCPagination {
  total: number;
  count: number;
  per_page: number;
  current_page: number;
  total_pages: number;
}

export interface BCListResponse<T> {
  data: T[];
  meta: { pagination?: BCPagination };
}

export interface BCItemResponse<T> {
  data: T;
  meta: Record<string, unknown>;
}

export type BCProductInclude =
  | "images"
  | "variants"
  | "custom_fields"
  | "primary_image"
  | "modifiers"
  | "options"
  | "bulk_pricing_rules";

export interface ProductQuery {
  /** Free-text search against name/sku/description. */
  keyword?: string;
  /** Restrict to these category ids ("categories:in"). */
  categories?: number[];
  /** Restrict to a single brand ("brand_id"). */
  brandId?: number;
  availability?: "available" | "disabled" | "preorder";
  /** Server-side visibility filter ("is_visible"). */
  isVisible?: boolean;
  /** Exact SKU match ("sku"). */
  sku?: string;
  /** Explicit id set ("id:in"). */
  ids?: number[];
  /** Product type filter. */
  type?: "physical" | "digital";
  /** ISO date lower bound ("date_modified:min"). */
  dateModifiedMin?: string;
  /** Sub-resources to include. Defaults to images,custom_fields. */
  include?: BCProductInclude[];
  /**
   * Trim the response payload to these top-level fields ("include_fields").
   * `id` is always added server-side by BigCommerce.
   */
  includeFields?: string[];
  limit?: number;
  page?: number;
  /** Server-side sort column ("name" | "sku" | "price" | "date_modified" | "id"). */
  sort?: string;
  direction?: "asc" | "desc";
  /** Inclusive server-side price window ("price:min" / "price:max"). */
  priceMin?: number;
  priceMax?: number;
  /** Inclusive server-side inventory window. */
  inventoryMin?: number;
  inventoryMax?: number;
  /**
   * Client-side filter: keep only products whose plain-text description is
   * shorter than this many characters (BigCommerce has no server-side
   * description filter).
   */
  maxDescriptionLength?: number;
  /** Client-side filter: keep only products with fewer than N images. */
  maxImages?: number;
  /** Client-side filter: keep only products with at least one image. */
  requireImage?: boolean;
  /**
   * Client-side filter: keep only products where at least one image has an
   * empty alt text (image.description).
   */
  missingAltText?: boolean;
}

/** Fields a picker row needs — used as the default include_fields trim set. */
export const PICKER_INCLUDE_FIELDS: readonly string[] = [
  "name",
  "sku",
  "price",
  "categories",
  "brand_id",
  "description",
  "is_visible",
  "availability",
  "inventory_level",
  "date_modified",
  "page_title",
  "meta_description",
  "search_keywords",
] as const;

export interface ProductPage {
  products: BCProduct[];
  pagination: BCPagination;
  /**
   * True when a client-side filter removed rows from this page, so
   * `pagination.total` (server-side) is larger than the real match count.
   */
  clientFiltered?: boolean;
}

/* ------------------------------------------------------------------------ */
/* FOTOhub commerce-bridge contract types                                    */
/* ------------------------------------------------------------------------ */

export type JobKind =
  | "image_generate"
  | "image_edit"
  | "bg_remove"
  | "bg_replace"
  | "upscale"
  | "recolor"
  | "description"
  | "alt_text"
  | "complete_listing";

export type JobStatus =
  | "queued"
  | "processing"
  | "completed"
  | "completed_with_errors"
  | "failed"
  | "cancelled"
  | "awaiting_credits";

export type ItemStatus =
  | "queued"
  | "processing"
  | "completed"
  | "failed"
  | "cancelled";

export type Language = "en" | "pl" | "de";

export type Tone =
  | "professional"
  | "casual"
  | "luxury"
  | "playful"
  | "technical"
  | "minimal";

export const TONES: readonly Tone[] = [
  "professional",
  "casual",
  "luxury",
  "playful",
  "technical",
  "minimal",
] as const;

export interface JobOptions {
  language?: Language;
  tone?: Tone;
  brand_rules?: string;
  aspect_ratio?: string;
  /** 1-4 */
  num_images?: number;
  output_format?: string;
  background?: string;
  recolor_prompt?: string;
  target_object?: string;
}

export interface ProductContext {
  title: string;
  /** Full category path, e.g. "Home > Footwear > Running". */
  category?: string;
  /** All category paths the product belongs to. */
  categories?: string[];
  brand?: string;
  sku?: string;
  /** Custom fields + variant option names, flattened. */
  attributes?: Record<string, string>;
  /** Distinct variant option labels, e.g. { Size: "S, M, L" }. */
  variant_options?: Record<string, string>;
  price?: number;
  currency?: string;
  /** Plain-text, HTML-stripped, budget-trimmed existing description. */
  current_description?: string;
  /** Physical dimensions when set, formatted for the copywriter. */
  dimensions?: string;
  weight?: string;
  condition?: string;
}

export interface JobItemInput {
  external_id: string;
  sku?: string;
  variant_id?: string;
  source_image_url?: string;
  product_context?: ProductContext;
}

export interface CreateJobRequest {
  connection_id: string;
  kind: JobKind;
  model?: string;
  preset_slug?: string;
  options?: JobOptions;
  items: JobItemInput[];
  idempotency_key?: string;
}

export interface CreateJobResponse {
  job_id: string;
  status: JobStatus;
  total_items: number;
  estimated_credits: number;
}

export interface JobState {
  id: string;
  status: JobStatus;
  kind: JobKind;
  total_items: number;
  done_items: number;
  failed_items: number;
  spent_credits: number;
  estimated_credits: number;
  created_at?: string;
  updated_at?: string;
  error_message?: string;
}

export interface ItemResultText {
  title?: string;
  short_description?: string;
  description?: string;
  meta_title?: string;
  meta_description?: string;
  alt_text?: string;
  faq?: Array<{ question: string; answer: string }> | string;
  json_ld?: string;
}

export interface ItemResult {
  image_urls?: string[];
  text?: ItemResultText;
}

export interface JobItem {
  id: string;
  external_id: string;
  sku?: string;
  status: ItemStatus;
  attempts: number;
  result?: ItemResult;
  error_message?: string;
  credits_used?: number;
}

export interface JobItemsQuery {
  status?: ItemStatus;
  limit?: number;
  offset?: number;
}

export interface Preset {
  slug: string;
  name: string;
  name_pl: string;
  category: PresetCategory;
  description: string;
  fragments?: Record<string, unknown>;
  thumbnail_url?: string;
  is_system: boolean;
}

export type PresetCategory =
  | "background"
  | "scene"
  | "lighting"
  | "composition"
  | "channel"
  | "vertical"
  | "description_tone"
  | "bundle";

export interface PresetQuery {
  category?: PresetCategory;
  vertical?: string;
  platform?: string;
}

export interface EstimateRequest {
  kind: JobKind;
  model?: string;
  num_items: number;
  options?: JobOptions;
}

export interface EstimateResponse {
  credits_per_item: number;
  total_credits: number;
  available_credits: number;
  sufficient: boolean;
}

export interface Connection {
  id: string;
  status: string;
  callback_secret?: string;
  platform?: string;
  store_url?: string;
  store_name?: string;
}

export interface CreateConnectionRequest {
  platform: string;
  store_url: string;
  store_name: string;
  callback_url?: string;
  settings?: Record<string, unknown>;
}

export type WebhookEvent =
  | "commerce.item.completed"
  | "commerce.job.completed"
  | "commerce.job.failed"
  | "commerce.job.awaiting_credits";

export interface WebhookPayload {
  event: WebhookEvent;
  job_id: string;
  item?: JobItem;
  job?: JobState;
  [key: string]: unknown;
}

export interface BillingBalance {
  available_credits: number;
  [key: string]: unknown;
}

/* ------------------------------------------------------------------------ */
/* Image models exposed in the UI                                            */
/* ------------------------------------------------------------------------ */

export interface ImageModelInfo {
  id: string;
  label: string;
  creditsPerImage: number;
  isDefault?: boolean;
}

export const IMAGE_MODELS: readonly ImageModelInfo[] = [
  { id: "seedream-5-0-260128", label: "SeedDream 5.0", creditsPerImage: 2, isDefault: true },
  { id: "dola-seedream-5-0-pro-260628", label: "SeedDream 5.0 Pro", creditsPerImage: 3 },
  { id: "gpt-image-2", label: "GPT Image 2", creditsPerImage: 2 },
  { id: "nano-banana-pro", label: "Nano Banana Pro", creditsPerImage: 5.3 },
  { id: "nano-banana-fast", label: "Nano Banana Fast", creditsPerImage: 2 },
  { id: "imagen-4-standard", label: "Imagen 4 Standard", creditsPerImage: 3 },
  { id: "imagen-4-ultra", label: "Imagen 4 Ultra", creditsPerImage: 5 },
  { id: "imagen-4-fast", label: "Imagen 4 Fast", creditsPerImage: 2 },
] as const;

export const DEFAULT_IMAGE_MODEL = "seedream-5-0-260128";

/* ------------------------------------------------------------------------ */
/* Draft store types                                                         */
/* ------------------------------------------------------------------------ */

export type DraftStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "applying"
  | "apply_failed";

export interface DraftImage {
  url: string;
  alt_text?: string;
  /** Existing image this one would replace (before/after pairing). */
  replaces_image_id?: number;
  /** Target variant, when the job was variant-scoped. */
  variant_id?: number;
  sort_order?: number;
  is_thumbnail?: boolean;
}

export interface DraftRecord {
  /** Bridge job item id this draft came from. */
  item_id: string;
  job_id: string;
  kind: JobKind;
  product_id: number;
  status: DraftStatus;
  created_at: string;
  updated_at?: string;
  applied_at?: string;
  /** Populated when an approve attempt failed; cleared on success. */
  apply_error?: string;
  /** Incremented on every approve attempt (rollback/retry audit). */
  apply_attempts?: number;
  /** Proposed new images (not yet on the product). */
  images?: DraftImage[];
  /** Proposed text fields (not yet on the product). */
  text?: ItemResultText;
  /** Snapshot of the live values at draft time, for before/after review. */
  before?: {
    description?: string;
    page_title?: string;
    meta_description?: string;
    meta_keywords?: string[];
    search_keywords?: string;
    image_urls?: string[];
    image_alts?: Array<{ id: number; description: string }>;
  };
  /** What the last successful apply actually wrote (audit + rollback). */
  applied?: WriteBackResult;
}

export interface DraftRef {
  product_id: number;
  metafield_id: number;
  key: string;
  draft: DraftRecord;
}

/** Local fast-listing index entry (JSON file, mirrors the metafields). */
export interface DraftIndexEntry {
  item_id: string;
  job_id: string;
  product_id: number;
  metafield_id: number;
  key: string;
  kind: JobKind;
  status: DraftStatus;
  created_at: string;
  updated_at?: string;
  product_name?: string;
  has_images: boolean;
  has_text: boolean;
}

export interface DraftListQuery {
  status?: DraftStatus | "all";
  jobId?: string;
  productId?: number;
  kind?: JobKind;
  limit?: number;
  offset?: number;
  /** Newest first by default. */
  order?: "asc" | "desc";
}

export interface DraftListPage {
  drafts: DraftIndexEntry[];
  total: number;
  counts: Record<DraftStatus, number>;
}

export interface BulkApproveOutcome {
  product_id: number;
  item_id: string;
  ok: boolean;
  error?: string;
  result?: WriteBackResult;
}

/* ------------------------------------------------------------------------ */
/* Write-back                                                                */
/* ------------------------------------------------------------------------ */

export interface WriteBackResult {
  product_id: number;
  /** Image ids created on the product. */
  created_image_ids: number[];
  /** Image ids whose alt text (description) was updated. */
  updated_image_ids: number[];
  /** Product fields written (description, page_title, ...). */
  updated_fields: string[];
  /** Metafield keys written (faq, json_ld, ...). */
  metafields: string[];
  /** Variant ids whose image_url was set. */
  updated_variant_ids: number[];
  /** Non-fatal problems (e.g. one image URL rejected). */
  warnings: string[];
  /** True when the write was a no-op because it had already been applied. */
  skipped_idempotent?: boolean;
}

export interface WriteBackOptions {
  /** Write images. Default true. */
  images?: boolean;
  /** Write text fields. Default true. */
  text?: boolean;
  /** Overwrite a non-empty description. Default true (drafts are explicit). */
  overwriteDescription?: boolean;
  /** Promote the first written image to thumbnail. Default false. */
  setThumbnail?: boolean;
  /** Delete the images the new ones replace. Default false. */
  deleteReplaced?: boolean;
  /** Apply alt text to existing images when the draft has no new images. */
  altTextToExistingImages?: boolean;
  /** Write faq / json_ld into the fotohub metafield namespace. Default true. */
  structuredData?: boolean;
  /** Max images written per product. Default 8. */
  maxImages?: number;
}

/* ------------------------------------------------------------------------ */
/* Scheduler                                                                 */
/* ------------------------------------------------------------------------ */

export type ScheduleTrigger =
  | "missing_description"
  | "missing_alt_text"
  | "missing_images"
  | "new_products";

export type ScheduleInterval = "hourly" | "daily" | "weekly";

export interface ScheduleRecord {
  id: string;
  name: string;
  enabled: boolean;
  trigger: ScheduleTrigger;
  kind: JobKind;
  interval: ScheduleInterval;
  /** Cap on credits a single run may spend. Runs stop short rather than exceed. */
  creditCapPerRun: number;
  /** Max products picked per run (also bounded by the credit cap). */
  maxItemsPerRun: number;
  model?: string;
  presetSlug?: string;
  options?: JobOptions;
  /** Restrict the trigger scan to these categories. */
  categories?: number[];
  createdAt: string;
  lastRunAt?: string;
  lastRunStatus?: "ok" | "skipped" | "error" | "capped";
  lastRunDetail?: string;
  lastJobId?: string;
  /** Total credits committed by this schedule (rolling audit). */
  totalCreditsSpent?: number;
  nextRunAt?: string;
}

export interface ScheduleRunResult {
  schedule_id: string;
  ran: boolean;
  reason?: string;
  status: "ok" | "skipped" | "error" | "capped";
  candidates: number;
  submitted: number;
  job_id?: string;
  estimated_credits?: number;
}

/* ------------------------------------------------------------------------ */
/* BigCommerce store webhooks                                                */
/* ------------------------------------------------------------------------ */

export type BCWebhookScope =
  | "store/product/created"
  | "store/product/updated"
  | "store/product/deleted";

export interface BCWebhookPayload {
  scope: string;
  store_id?: string;
  data?: { type?: string; id?: number };
  hash?: string;
  created_at?: number;
  producer?: string;
}

export interface WebhookVerifyResult {
  ok: boolean;
  reason?:
    | "missing_signature"
    | "length_mismatch"
    | "bad_signature"
    | "replay"
    | "stale_timestamp"
    | "bad_json";
  payload?: unknown;
}

/* ------------------------------------------------------------------------ */
/* Errors                                                                    */
/* ------------------------------------------------------------------------ */

export class FotoHubBridgeError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body?: unknown
  ) {
    super(message);
    this.name = "FotoHubBridgeError";
  }
}

export class InsufficientCreditsError extends FotoHubBridgeError {
  constructor(
    public readonly requiredCredits: number,
    public readonly availableCredits: number,
    body?: unknown
  ) {
    super(
      `Insufficient credits: need ${requiredCredits}, have ${availableCredits}`,
      402,
      body
    );
    this.name = "InsufficientCreditsError";
  }
}

/**
 * Thrown when a write-back fails part-way through. Carries everything that was
 * already written so the caller can roll it back — without this the created
 * images would leak and a retry would duplicate them.
 */
export class WriteBackFailedError extends Error {
  constructor(
    message: string,
    public readonly partial: WriteBackResult,
    /** The underlying error, when this wraps one. */
    public readonly reason?: unknown
  ) {
    super(message);
    this.name = "WriteBackFailedError";
  }
}

export class BigCommerceApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body?: unknown,
    /** BigCommerce V3 per-field errors, when present. */
    public readonly fieldErrors?: Record<string, string>
  ) {
    super(message);
    this.name = "BigCommerceApiError";
  }

  /** True when retrying the same request could plausibly succeed. */
  get retryable(): boolean {
    return this.status === 429 || this.status >= 500;
  }
}

export class BigCommerceRateLimitError extends BigCommerceApiError {
  constructor(
    public readonly retryAfterMs: number,
    body?: unknown
  ) {
    super(
      `BigCommerce rate limit exceeded; retry in ${retryAfterMs}ms`,
      429,
      body
    );
    this.name = "BigCommerceRateLimitError";
  }
}

export class BigCommerceTimeoutError extends BigCommerceApiError {
  constructor(public readonly timeoutMs: number, path: string) {
    super(`BigCommerce request timed out after ${timeoutMs}ms: ${path}`, 408);
    this.name = "BigCommerceTimeoutError";
  }
}

/* ------------------------------------------------------------------------ */
/* Persisted job records (survive restarts)                                  */
/* ------------------------------------------------------------------------ */

export interface JobRecord {
  jobId: string;
  kind: JobKind;
  createdAt: string;
  updatedAt?: string;
  productIds: number[];
  estimatedCredits?: number;
  totalItems?: number;
  lastStatus?: JobStatus | "unknown";
  doneItems?: number;
  failedItems?: number;
  spentCredits?: number;
  model?: string;
  presetSlug?: string;
  options?: JobOptions;
  idempotencyKey?: string;
  /** Set when this job was one chunk of a larger batch. */
  batchId?: string;
  chunkIndex?: number;
  chunkCount?: number;
  /** Set when a scheduler created the job. */
  scheduleId?: string;
  /** True once results have been collected into the draft store. */
  draftsCollected?: boolean;
}
