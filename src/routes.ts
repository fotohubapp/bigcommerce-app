/**
 * REST surface consumed by the admin SPA.
 *
 * Every handler is a plain async function over a RequestContext, so the whole
 * API is testable without a socket. Route registration is data — see
 * `registerRoutes` at the bottom for the complete map.
 *
 * Conventions:
 *  - GETs are read-only and never mutate config.
 *  - Mutations (POST/PUT/DELETE) go through CSRF + per-IP rate limiting in
 *    server.ts; `public: true` opts a route out (webhooks carry their own HMAC).
 *  - Every response is JSON. Errors throw HttpError and are rendered centrally.
 *  - Secrets are never echoed — only `has_*` booleans and masked hints.
 */

import { CommerceBridgeClient } from "./bridge-client";
import { plainTextLength } from "./bc-client";
import { AppContext } from "./app-context";
import { getStrings } from "./i18n";
import {
  asRecord,
  badRequest,
  boolParam,
  conflict,
  HttpError,
  idListParam,
  intParam,
  notFound,
  numberParam,
  optionalString,
  requireIdList,
  requireString,
  Router,
  type RequestContext,
} from "./http";
import { BC_PRODUCT_SCOPES, WebhookHandler } from "./webhook";
import { MAX_PRODUCTS_PER_WORKFLOW } from "./workflows";
import {
  BCProduct,
  DEFAULT_IMAGE_MODEL,
  DraftStatus,
  IMAGE_MODELS,
  ItemStatus,
  JobKind,
  JobOptions,
  JobState,
  Language,
  PresetCategory,
  ProductQuery,
  ScheduleInterval,
  ScheduleTrigger,
  Tone,
  TONES,
  WriteBackOptions,
} from "./types";

/* -------------------------------------------------------------------- */
/* Validation helpers                                                    */
/* -------------------------------------------------------------------- */

const JOB_KINDS: readonly JobKind[] = [
  "image_generate",
  "image_edit",
  "bg_remove",
  "bg_replace",
  "upscale",
  "recolor",
  "description",
  "alt_text",
  "complete_listing",
];

const ITEM_STATUSES: readonly ItemStatus[] = [
  "queued",
  "processing",
  "completed",
  "failed",
  "cancelled",
];

const DRAFT_STATUSES: readonly DraftStatus[] = [
  "pending",
  "approved",
  "rejected",
  "applying",
  "apply_failed",
];

const PRESET_CATEGORIES: readonly PresetCategory[] = [
  "background",
  "scene",
  "lighting",
  "composition",
  "channel",
  "vertical",
  "description_tone",
  "bundle",
];

const LANGUAGES: readonly Language[] = ["en", "pl", "de"];
const SCHEDULE_TRIGGERS: readonly ScheduleTrigger[] = [
  "missing_description",
  "missing_alt_text",
  "missing_images",
  "new_products",
];
const SCHEDULE_INTERVALS: readonly ScheduleInterval[] = ["hourly", "daily", "weekly"];
const SORTABLE_COLUMNS = new Set([
  "name",
  "sku",
  "price",
  "date_modified",
  "id",
  "inventory_level",
]);
/** A description shorter than this counts as "missing". */
const THIN_DESCRIPTION_CHARS = 20;
/** Hard cap on drafts approved in one bulk request. */
const MAX_BULK_APPROVE = 200;

function requireJobKind(body: Record<string, unknown>): JobKind {
  const kind = body["kind"];
  if (typeof kind !== "string" || !JOB_KINDS.includes(kind as JobKind)) {
    throw badRequest(`kind must be one of: ${JOB_KINDS.join(", ")}`, "bad_kind");
  }
  return kind as JobKind;
}

function optionalModel(body: Record<string, unknown>): string | undefined {
  const model = body["model"];
  if (model === undefined || model === null || model === "") return undefined;
  if (typeof model !== "string" || !IMAGE_MODELS.some((m) => m.id === model)) {
    throw badRequest(`Unknown model: ${String(model)}`, "bad_model");
  }
  return model;
}

/**
 * Whitelist and clamp the job options an untrusted client may set. Anything not
 * listed here is dropped rather than forwarded to the bridge.
 */
export function parseJobOptions(raw: unknown): JobOptions {
  const input = asRecord(raw);
  const out: JobOptions = {};

  const language = input["language"];
  if (typeof language === "string" && LANGUAGES.includes(language as Language)) {
    out.language = language as Language;
  }
  const tone = input["tone"];
  if (typeof tone === "string" && TONES.includes(tone as Tone)) {
    out.tone = tone as Tone;
  }
  if (typeof input["brand_rules"] === "string") {
    out.brand_rules = (input["brand_rules"] as string).slice(0, 2000);
  }
  const aspect = input["aspect_ratio"];
  if (typeof aspect === "string" && /^\d{1,2}:\d{1,2}$/.test(aspect)) {
    out.aspect_ratio = aspect;
  }
  const numImages = Number(input["num_images"]);
  if (Number.isFinite(numImages) && numImages >= 1) {
    out.num_images = Math.min(4, Math.round(numImages));
  }
  const format = input["output_format"];
  if (typeof format === "string" && /^(png|jpg|jpeg|webp)$/i.test(format)) {
    out.output_format = format.toLowerCase();
  }
  for (const key of ["background", "recolor_prompt", "target_object"] as const) {
    const value = input[key];
    if (typeof value === "string" && value.trim() !== "") {
      out[key] = value.slice(0, 500);
    }
  }
  return out;
}

/** Write-back options a client may influence when approving a draft. */
function parseWriteBackOptions(raw: unknown): WriteBackOptions {
  const input = asRecord(raw);
  const out: WriteBackOptions = {};
  for (const key of [
    "images",
    "text",
    "overwriteDescription",
    "setThumbnail",
    "deleteReplaced",
    "altTextToExistingImages",
    "structuredData",
  ] as const) {
    const snake = key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
    const value = input[key] ?? input[snake];
    if (typeof value === "boolean") out[key] = value;
  }
  const maxImages = Number(input["max_images"] ?? input["maxImages"]);
  if (Number.isFinite(maxImages) && maxImages > 0) {
    out.maxImages = Math.min(20, Math.round(maxImages));
  }
  return out;
}

/** Translate the picker's query string into a ProductQuery. */
export function parseProductQuery(query: URLSearchParams): ProductQuery {
  const sort = query.get("sort");
  const direction = query.get("direction");
  const availability = query.get("availability");
  const type = query.get("type");
  const out: ProductQuery = {
    limit: intParam(query, "limit", 25, 1, 250),
    page: intParam(query, "page", 1, 1, 10_000),
  };

  const keyword = query.get("keyword")?.trim();
  if (keyword) out.keyword = keyword.slice(0, 200);
  const categories = idListParam(query, "categories");
  if (categories) out.categories = categories.slice(0, 50);
  const ids = idListParam(query, "ids");
  if (ids) out.ids = ids.slice(0, 250);
  const brandId = numberParam(query, "brand_id");
  if (brandId !== undefined && Number.isInteger(brandId) && brandId > 0) {
    out.brandId = brandId;
  }
  if (availability === "available" || availability === "disabled" || availability === "preorder") {
    out.availability = availability;
  }
  const isVisible = boolParam(query, "is_visible");
  if (isVisible !== undefined) out.isVisible = isVisible;
  const sku = query.get("sku")?.trim();
  if (sku) out.sku = sku.slice(0, 120);
  if (type === "physical" || type === "digital") out.type = type;
  const since = query.get("date_modified_min");
  if (since && Number.isFinite(Date.parse(since))) out.dateModifiedMin = since;
  if (sort && SORTABLE_COLUMNS.has(sort)) out.sort = sort;
  if (direction === "asc" || direction === "desc") out.direction = direction;

  const priceMin = numberParam(query, "price_min");
  if (priceMin !== undefined && priceMin >= 0) out.priceMin = priceMin;
  const priceMax = numberParam(query, "price_max");
  if (priceMax !== undefined && priceMax >= 0) out.priceMax = priceMax;
  const invMin = numberParam(query, "inventory_min");
  if (invMin !== undefined) out.inventoryMin = Math.max(0, Math.round(invMin));
  const invMax = numberParam(query, "inventory_max");
  if (invMax !== undefined) out.inventoryMax = Math.max(0, Math.round(invMax));

  // Client-side filters.
  if (query.get("missing_description") === "1") {
    out.maxDescriptionLength = THIN_DESCRIPTION_CHARS;
  } else {
    const maxDesc = numberParam(query, "max_description_length");
    if (maxDesc !== undefined && maxDesc > 0) {
      out.maxDescriptionLength = Math.min(100_000, Math.round(maxDesc));
    }
  }
  const maxImages = numberParam(query, "max_images");
  if (maxImages !== undefined && maxImages >= 0) {
    out.maxImages = Math.min(100, Math.round(maxImages));
  }
  if (query.get("require_image") === "1") out.requireImage = true;
  if (query.get("missing_alt_text") === "1") {
    out.missingAltText = true;
    out.requireImage = true;
  }

  // Client-side filters need their source fields in the payload.
  const include: ProductQuery["include"] = ["images"];
  if (query.get("include_variants") === "1") include.push("variants");
  if (query.get("include_custom_fields") === "1") include.push("custom_fields");
  out.include = include;
  return out;
}

/** Shape a BigCommerce product for the picker table. */
export function toPickerRow(product: BCProduct): Record<string, unknown> {
  const images = product.images ?? [];
  const thumb = images.find((i) => i.is_thumbnail) ?? images[0];
  return {
    id: product.id,
    name: product.name,
    sku: product.sku,
    price: product.price,
    categories: product.categories ?? [],
    brand_id: product.brand_id ?? null,
    description_length: plainTextLength(product.description),
    image_count: images.length,
    images_missing_alt: images.filter((i) => !i.description?.trim()).length,
    availability: product.availability ?? (product.is_visible ? "available" : "disabled"),
    is_visible: product.is_visible,
    inventory_level: product.inventory_level ?? null,
    date_modified: product.date_modified ?? null,
    has_page_title: Boolean(product.page_title?.trim()),
    has_meta_description: Boolean(product.meta_description?.trim()),
    thumbnail: thumb?.url_thumbnail ?? thumb?.url_standard ?? null,
  };
}

/* -------------------------------------------------------------------- */
/* Route registration                                                    */
/* -------------------------------------------------------------------- */

export interface RouteDeps {
  ctx: AppContext;
  /** CSRF token issued to the SPA (surfaced by GET /api/status). */
  csrfToken: () => string;
  /** Set by server.ts so /api/health can report uptime. */
  startedAt: number;
  version: string;
}

export function registerRoutes(router: Router, deps: RouteDeps): void {
  const { ctx } = deps;

  /* ---- Status, health, credits -------------------------------------- */

  router.get("/api/status", async () => {
    const stored = ctx.settings();
    const creds = ctx.credentials();
    const defaults = ctx.defaults();
    return {
      connected: Boolean(stored.connectionId),
      connection_id: stored.connectionId ?? null,
      store_name: stored.storeName ?? null,
      store_currency: stored.storeCurrency ?? null,
      has_bc_credentials: Boolean(creds.storeHash && creds.accessToken),
      has_fotohub_key: Boolean(creds.fotohubApiKey),
      csrf_token: deps.csrfToken(),
      default_model: defaults.model,
      default_preset_slug: defaults.presetSlug ?? null,
      default_tone: defaults.tone,
      default_language: defaults.language,
      page_size: defaults.pageSize,
      ui_language: stored.uiLanguage ?? "en",
      auto_alt_text: stored.autoAltText ?? true,
      auto_generate_on_new_product: stored.autoGenerateOnNewProduct ?? false,
      auto_approve_drafts: stored.autoApproveDrafts ?? false,
      low_balance_threshold: defaults.lowBalanceThreshold,
      webhooks_available: Boolean(ctx.publicUrl),
      models: IMAGE_MODELS,
      tones: TONES,
      job_kinds: JOB_KINDS,
      version: deps.version,
      mcp_url: "https://apis.fotohub.app/mcp/",
    };
  });

  router.get("/api/health", async () => {
    const out: Record<string, unknown> = {
      ok: true,
      uptime_s: Math.round((Date.now() - deps.startedAt) / 1000),
      version: deps.version,
    };

    try {
      const bridge = ctx.bridge();
      const [health, balance] = await Promise.all([
        bridge.health(),
        bridge.getBalance().catch(() => null),
      ]);
      out["bridge"] = health;
      out["balance"] = balance;
      out["key_hint"] = bridge.keyHint;
      if (!health.ok) out["ok"] = false;
    } catch (err) {
      out["ok"] = false;
      out["bridge"] = { ok: false, detail: message(err) };
    }

    try {
      const bc = ctx.bc();
      const bcHealth = await bc.healthCheck();
      out["bigcommerce"] = { ...bcHealth, stats: bc.stats };
      if (!bcHealth.ok) out["ok"] = false;
    } catch (err) {
      out["ok"] = false;
      out["bigcommerce"] = { ok: false, error: message(err) };
    }

    try {
      const stored = ctx.settings();
      out["connection"] = await ctx.bridge().connectionHealth(stored.connectionId);
    } catch (err) {
      out["connection"] = { ok: false, error: message(err) };
    }

    out["webhooks"] = ctx.webhooks().stats();
    out["drafts_indexed"] = safeCount(() => ctx.drafts().index.entries().length);
    return out;
  });

  router.get("/api/credits", async () => {
    const balance = await ctx.bridge().getBalance();
    const threshold = ctx.defaults().lowBalanceThreshold;
    return {
      ...balance,
      low_balance: balance.available_credits < threshold,
      threshold,
    };
  });

  /* ---- Connect / disconnect ----------------------------------------- */

  router.post("/api/connect", async (rc) => {
    const body = asRecord(rc.body);
    const apiKey =
      optionalString(body, "fotohub_api_key", 200) ?? ctx.credentials().fotohubApiKey;
    if (!apiKey) throw badRequest("fotohub_api_key is required");
    if (!/^fh_(live|test)_[A-Za-z0-9_-]{8,}$/.test(apiKey)) {
      throw badRequest(
        "That does not look like a FOTOhub API key (expected fh_live_… or fh_test_…)",
        "bad_api_key_format"
      );
    }

    // 1. Validate the key against the billing endpoint.
    const probe = new CommerceBridgeClient({ apiKey });
    let availableCredits: number;
    try {
      availableCredits = (await probe.getBalance()).available_credits;
    } catch (err) {
      throw new HttpError(
        401,
        `FOTOhub rejected that API key: ${message(err)}`,
        "api_key_rejected"
      );
    }

    // 2. Validate the BigCommerce credentials.
    const storeHash =
      optionalString(body, "bc_store_hash", 64) ?? ctx.credentials().storeHash;
    const accessToken =
      optionalString(body, "bc_access_token", 512) ?? ctx.credentials().accessToken;
    if (!storeHash || !accessToken) {
      throw badRequest("bc_store_hash and bc_access_token are required");
    }
    if (!/^[a-z0-9]+$/i.test(storeHash)) {
      throw badRequest("bc_store_hash must be alphanumeric", "bad_store_hash");
    }

    // Persist first so ctx.bc() picks the new credentials up, then verify.
    ctx.config.write({ fotohubApiKey: apiKey, bcStoreHash: storeHash, bcAccessToken: accessToken });
    ctx.invalidate();
    const bc = ctx.bc();
    const bcHealth = await bc.healthCheck();
    if (!bcHealth.ok) {
      throw new HttpError(
        401,
        `BigCommerce rejected those credentials: ${bcHealth.error ?? "unknown error"}`,
        "bc_rejected"
      );
    }

    // 3. Store profile (name + currency feed the copywriter context).
    let storeName = optionalString(body, "store_name", 200);
    let currency: string | undefined;
    try {
      const profile = await bc.getStoreInfo();
      storeName = storeName ?? profile.name ?? storeHash;
      currency = profile.currency;
    } catch {
      storeName = storeName ?? storeHash;
    }

    // 4. Register the bridge connection.
    const callbackUrl = ctx.bridgeCallbackUrl();
    const connection = await probe.createConnection({
      platform: "bigcommerce",
      store_url: `https://store-${storeHash}.mybigcommerce.com`,
      store_name: storeName ?? storeHash,
      ...(callbackUrl ? { callback_url: callbackUrl } : {}),
    });

    // 5. Persist everything, derive the BigCommerce hook secret.
    const bcHookSecret = WebhookHandler.deriveHookSecret(
      `${connection.id}:${connection.callback_secret ?? apiKey}`
    );
    ctx.config.write({
      storeName: storeName ?? storeHash,
      ...(currency ? { storeCurrency: currency } : {}),
      connectionId: connection.id,
      ...(connection.callback_secret ? { callbackSecret: connection.callback_secret } : {}),
      bcHookSecret,
    });
    ctx.invalidate();

    return {
      connection_id: connection.id,
      status: connection.status,
      store_name: storeName,
      store_currency: currency ?? null,
      available_credits: availableCredits,
      catalog_size: bcHealth.catalogSize ?? null,
      callback_registered: Boolean(callbackUrl),
    };
  });

  router.post("/api/disconnect", async () => {
    const stored = ctx.settings();
    const warnings: string[] = [];
    if (stored.connectionId) {
      try {
        await ctx.bridge().deleteConnection(stored.connectionId);
      } catch (err) {
        warnings.push(`bridge connection could not be removed: ${message(err)}`);
      }
    }
    // Remove our BigCommerce hooks so the store stops calling a dead endpoint.
    if (stored.webhookDestination) {
      try {
        const bc = ctx.bc();
        for (const hook of await bc.listWebhooks()) {
          if (hook.destination === stored.webhookDestination) {
            await bc.deleteWebhook(hook.id);
          }
        }
      } catch (err) {
        warnings.push(`BigCommerce webhooks could not be removed: ${message(err)}`);
      }
    }
    ctx.stopScheduler();
    ctx.config.clear();
    ctx.invalidate();
    return { disconnected: true, warnings };
  });

  /* ---- Catalog ------------------------------------------------------- */

  router.get("/api/products", async (rc) => {
    const page = await ctx.bc().getProductsForPicker(parseProductQuery(rc.query));
    return {
      products: page.products.map(toPickerRow),
      pagination: page.pagination,
      client_filtered: page.clientFiltered ?? false,
    };
  });

  /**
   * Resolve every product id matching the current filters ("select all N
   * matching"). Capped so a huge catalog cannot stall the UI.
   *
   * MUST stay registered before "/api/products/:id" — the router returns the
   * first pattern that matches, and ":id" would otherwise swallow "ids".
   */
  router.get("/api/products/ids", async (rc) => {
    const cap = intParam(rc.query, "cap", 1000, 1, MAX_PRODUCTS_PER_WORKFLOW);
    const { ids, truncated } = await ctx
      .bc()
      .collectProductIds(parseProductQuery(rc.query), cap);
    return { ids, truncated, total: ids.length, cap };
  });

  router.get("/api/products/:id", async (rc) => {
    const productId = pathId(rc, "id");
    const product = await ctx.bc().getProduct(productId);
    return { product };
  });

  router.get("/api/categories", async () => {
    const { nodes, byId } = await ctx.bc().getCategoryTree();
    return {
      tree: nodes,
      // Flat list with resolved paths — what the filter dropdown renders.
      categories: [...byId.values()]
        .map((node) => ({
          id: node.id,
          parent_id: node.parent_id,
          name: node.name,
          path: node.path,
          depth: node.depth,
          is_visible: node.is_visible ?? true,
        }))
        .sort((a, b) => a.path.localeCompare(b.path)),
    };
  });

  router.get("/api/brands", async () => {
    const brands = await ctx.bc().getBrands();
    return {
      brands: brands
        .map((b) => ({ id: b.id, name: b.name }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  });

  router.get("/api/store", async () => {
    const profile = await ctx.bc().getStoreInfo();
    // `raw` may contain more than the settings screen needs — drop it.
    const { raw: _raw, ...safe } = profile;
    return { store: safe };
  });

  /* ---- Presets & estimate ------------------------------------------- */

  router.get("/api/presets", async (rc) => {
    const category = rc.query.get("category");
    if (category && !PRESET_CATEGORIES.includes(category as PresetCategory)) {
      throw badRequest(`Unknown preset category: ${category}`, "bad_category");
    }
    const vertical = rc.query.get("vertical")?.trim();
    const presets = await ctx.bridge().getPresets({
      ...(category ? { category: category as PresetCategory } : {}),
      ...(vertical ? { vertical: vertical.slice(0, 60) } : {}),
      platform: "bigcommerce",
    });
    // Bundles first, then alphabetical inside each category.
    const sorted = [...presets].sort((a, b) => {
      if (a.category === "bundle" && b.category !== "bundle") return -1;
      if (b.category === "bundle" && a.category !== "bundle") return 1;
      return a.category.localeCompare(b.category) || a.name.localeCompare(b.name);
    });
    const grouped: Record<string, typeof sorted> = {};
    for (const preset of sorted) {
      (grouped[preset.category] ??= []).push(preset);
    }
    return {
      presets: sorted,
      grouped,
      categories: PRESET_CATEGORIES,
      default_preset_slug: ctx.defaults().presetSlug ?? null,
    };
  });

  router.post("/api/presets/default", async (rc) => {
    const body = asRecord(rc.body);
    const slug = optionalString(body, "slug", 120);
    ctx.config.write({ ...(slug ? { defaultPresetSlug: slug } : { defaultPresetSlug: undefined }) });
    return { default_preset_slug: slug ?? null };
  });

  router.post("/api/estimate", async (rc) => {
    const body = asRecord(rc.body);
    const kind = requireJobKind(body);
    const numItems = Number(body["num_items"]);
    if (!Number.isFinite(numItems) || numItems < 1) {
      throw badRequest("num_items must be a positive number");
    }
    const options = parseJobOptions(body["options"]);
    const model = optionalModel(body);
    const estimate = await ctx.bridge().estimate({
      kind,
      ...(model ? { model } : {}),
      num_items: Math.min(MAX_PRODUCTS_PER_WORKFLOW, Math.round(numItems)),
      options,
    });
    const numImages = options.num_images ?? 1;
    return {
      ...estimate,
      message: `${Math.round(numItems)} products x ${numImages} image(s) = ${
        estimate.total_credits
      } credits (you have ${estimate.available_credits})`,
    };
  });

  /* ---- Jobs ---------------------------------------------------------- */

  router.post("/api/jobs", async (rc) => {
    const body = asRecord(rc.body);
    const kind = requireJobKind(body);
    const defaults = ctx.defaults();

    // Either an explicit id list or a saved filter.
    const hasIds = Array.isArray(body["product_ids"]) && (body["product_ids"] as []).length > 0;
    const selector = hasIds
      ? { productIds: requireIdList(body, "product_ids", MAX_PRODUCTS_PER_WORKFLOW) }
      : {
          filter: parseProductQuery(new URLSearchParams(asStringRecord(body["filter"]))),
          cap: Math.min(
            MAX_PRODUCTS_PER_WORKFLOW,
            Math.max(1, Number(body["cap"]) || 1000)
          ),
        };
    if (!hasIds && !body["filter"]) {
      throw badRequest("product_ids or filter is required");
    }

    const options = parseJobOptions(body["options"]);
    const model = optionalModel(body) ?? defaults.model;
    const presetSlug = optionalString(body, "preset_slug", 120) ?? defaults.presetSlug;
    const batch = await ctx.workflows().runJob(kind, selector, {
      ...options,
      ...(options.language ? {} : { language: defaults.language as Language }),
      ...(options.tone ? {} : { tone: defaults.tone as Tone }),
      model,
      ...(presetSlug ? { presetSlug } : {}),
      ...(body["skip_preflight"] === true ? { skipPreflight: true } : {}),
    });

    return {
      batch_id: batch.batchId,
      job_id: batch.handles[0]?.jobId ?? batch.batchId,
      job_ids: batch.handles.map((h) => h.jobId),
      kind: batch.kind,
      estimated_credits: batch.estimatedCredits,
      total_items: batch.totalItems,
      chunk_count: batch.handles.length,
    };
  });

  router.get("/api/jobs", async (rc) => {
    const limit = intParam(rc.query, "limit", 25, 1, 100);
    const offset = intParam(rc.query, "offset", 0, 0, 10_000);
    const all = ctx.config.listJobs();
    const slice = all.slice(offset, offset + limit);

    let states: Array<JobState | null> = [];
    if (rc.query.get("hydrate") !== "0" && slice.length > 0) {
      try {
        const bridge = ctx.bridge();
        states = await bridge.getJobs(slice.map((j) => j.jobId));
      } catch {
        states = [];
      }
    }

    return {
      jobs: slice.map((record, index) => {
        const state = states[index] ?? null;
        return {
          job_id: record.jobId,
          kind: record.kind,
          created_at: record.createdAt,
          updated_at: record.updatedAt ?? null,
          product_ids: record.productIds,
          batch_id: record.batchId ?? null,
          chunk_index: record.chunkIndex ?? null,
          chunk_count: record.chunkCount ?? null,
          schedule_id: record.scheduleId ?? null,
          model: record.model ?? null,
          preset_slug: record.presetSlug ?? null,
          estimated_credits: record.estimatedCredits ?? null,
          total_items:
            state?.total_items ?? record.totalItems ?? record.productIds.length,
          done_items: state?.done_items ?? record.doneItems ?? 0,
          failed_items: state?.failed_items ?? record.failedItems ?? 0,
          spent_credits: state?.spent_credits ?? record.spentCredits ?? null,
          status: state?.status ?? record.lastStatus ?? "unknown",
          drafts_collected: record.draftsCollected ?? false,
        };
      }),
      total: all.length,
      limit,
      offset,
    };
  });

  router.get("/api/jobs/:id", async (rc) => {
    const jobId = pathParam(rc, "id");
    const state = await ctx.bridge().getJob(jobId);
    const record = ctx.config.getJob(jobId);
    return {
      job: state,
      record: record
        ? {
            kind: record.kind,
            created_at: record.createdAt,
            batch_id: record.batchId ?? null,
            product_ids: record.productIds,
            model: record.model ?? null,
            preset_slug: record.presetSlug ?? null,
            drafts_collected: record.draftsCollected ?? false,
          }
        : null,
    };
  });

  router.get("/api/jobs/:id/items", async (rc) => {
    const jobId = pathParam(rc, "id");
    const status = rc.query.get("status");
    if (status && !ITEM_STATUSES.includes(status as ItemStatus)) {
      throw badRequest(`status must be one of: ${ITEM_STATUSES.join(", ")}`, "bad_status");
    }
    const limit = intParam(rc.query, "limit", 100, 1, 500);
    const offset = intParam(rc.query, "offset", 0, 0, 100_000);
    const items = await ctx.bridge().getJobItems(jobId, {
      ...(status ? { status: status as ItemStatus } : {}),
      limit,
      offset,
    });
    return { items, limit, offset, count: items.length };
  });

  router.post("/api/jobs/:id/retry-failed", async (rc) => {
    const jobId = pathParam(rc, "id");
    const result = await ctx.bridge().retryFailed(jobId);
    // A retry produces new results, so drafts must be collected again.
    ctx.config.updateJob(jobId, { draftsCollected: false });
    return result;
  });

  router.post("/api/jobs/:id/cancel", async (rc) => {
    const jobId = pathParam(rc, "id");
    await ctx.bridge().cancelJob(jobId);
    ctx.config.updateJob(jobId, { lastStatus: "cancelled" });
    return { cancelled: true, job_id: jobId };
  });

  /** Batch-level rollup for a multi-chunk submission. */
  router.get("/api/batches/:id", async (rc) => {
    const batchId = pathParam(rc, "id");
    const batch = ctx.workflows().batchForId(batchId);
    if (!batch) throw notFound(`Unknown batch: ${batchId}`);
    return { batch_id: batchId, kind: batch.kind, ...(await batch.poll()) };
  });

  router.post("/api/jobs/:id/collect-drafts", async (rc) => {
    const jobId = pathParam(rc, "id");
    const record = ctx.config.getJob(jobId);
    const kind = (record?.kind ?? "image_generate") as JobKind;
    const drafts = await ctx.workflows().collectDraftsForJob(jobId, kind);
    ctx.config.updateJob(jobId, { draftsCollected: true });
    return { collected: drafts.length, job_id: jobId };
  });

  /** Refresh every non-terminal job and collect anything that finished. */
  router.post("/api/jobs/resume", async (rc) => {
    const body = asRecord(rc.body);
    const limit = Math.min(50, Math.max(1, Number(body["limit"]) || 25));
    const results = await ctx.workflows().resumePendingJobs({ limit });
    return { resumed: results.length, results };
  });

  /* ---- Drafts -------------------------------------------------------- */

  router.get("/api/drafts", async (rc) => {
    const status = rc.query.get("status");
    if (status && status !== "all" && !DRAFT_STATUSES.includes(status as DraftStatus)) {
      throw badRequest(`Unknown draft status: ${status}`, "bad_status");
    }
    const kind = rc.query.get("kind");
    if (kind && !JOB_KINDS.includes(kind as JobKind)) {
      throw badRequest(`Unknown kind: ${kind}`, "bad_kind");
    }
    const jobId = rc.query.get("job_id")?.trim();
    const productId = numberParam(rc.query, "product_id");
    // Fast path: the local index answers list/filter/count with no API calls.
    const page = ctx.drafts().list({
      status: (status as DraftStatus | "all" | null) ?? "pending",
      ...(jobId ? { jobId } : {}),
      ...(productId !== undefined && Number.isInteger(productId)
        ? { productId }
        : {}),
      ...(kind ? { kind: kind as JobKind } : {}),
      limit: intParam(rc.query, "limit", 50, 1, 500),
      offset: intParam(rc.query, "offset", 0, 0, 100_000),
      order: rc.query.get("order") === "asc" ? "asc" : "desc",
    });
    return page;
  });

  /** Full draft detail (before/after) for the review panel. */
  router.get("/api/drafts/:productId/:itemId", async (rc) => {
    const productId = pathId(rc, "productId");
    const itemId = pathParam(rc, "itemId");
    const ref = await ctx.drafts().getDraft(productId, itemId);
    if (!ref) throw notFound(`No draft ${itemId} on product ${productId}`);
    return ref;
  });

  router.post("/api/drafts/reindex", async (rc) => {
    const body = asRecord(rc.body);
    const productIds = Array.isArray(body["product_ids"])
      ? requireIdList(body, "product_ids", MAX_PRODUCTS_PER_WORKFLOW)
      : undefined;
    const result = productIds
      ? { ...(await ctx.drafts().reindex(productIds)), mode: "per_product" as const }
      : await ctx.drafts().reindexAll();
    return result;
  });

  router.post("/api/drafts/:productId/:itemId/approve", async (rc) => {
    const productId = pathId(rc, "productId");
    const itemId = pathParam(rc, "itemId");
    const options = parseWriteBackOptions(asRecord(rc.body)["options"]);
    const result = await ctx.drafts().approveDraft(productId, itemId, options);
    return { approved: true, ...result };
  });

  router.post("/api/drafts/:productId/:itemId/reject", async (rc) => {
    const productId = pathId(rc, "productId");
    const itemId = pathParam(rc, "itemId");
    await ctx.drafts().rejectDraft(productId, itemId);
    return { rejected: true, product_id: productId, item_id: itemId };
  });

  router.post("/api/drafts/:productId/:itemId/retry", async (rc) => {
    const productId = pathId(rc, "productId");
    const itemId = pathParam(rc, "itemId");
    const options = parseWriteBackOptions(asRecord(rc.body)["options"]);
    const result = await ctx.drafts().retryFailedApply(productId, itemId, options);
    return { retried: true, ...result };
  });

  router.post("/api/drafts/bulk-approve", async (rc) => {
    const body = asRecord(rc.body);
    const items = parseDraftRefs(body["items"]);
    const options = parseWriteBackOptions(body["options"]);
    const stopOnErrorCount = Number(body["stop_on_error_count"]);
    return ctx.drafts().bulkApprove(items, {
      ...options,
      ...(Number.isFinite(stopOnErrorCount) && stopOnErrorCount > 0
        ? { stopOnErrorCount: Math.round(stopOnErrorCount) }
        : { stopOnErrorCount: 10 }),
    });
  });

  router.post("/api/drafts/bulk-reject", async (rc) => {
    const items = parseDraftRefs(asRecord(rc.body)["items"]);
    return ctx.drafts().bulkReject(items);
  });

  /** Approve every pending draft matching the current index filter. */
  router.post("/api/drafts/approve-all", async (rc) => {
    const body = asRecord(rc.body);
    const jobId = optionalString(body, "job_id", 120);
    const page = ctx.drafts().list({
      status: "pending",
      ...(jobId ? { jobId } : {}),
      limit: MAX_BULK_APPROVE,
    });
    if (page.drafts.length === 0) {
      return { approved: 0, failed: 0, results: [], total_pending: 0 };
    }
    const result = await ctx.drafts().bulkApprove(
      page.drafts.map((d) => ({ product_id: d.product_id, item_id: d.item_id })),
      { ...parseWriteBackOptions(body["options"]), stopOnErrorCount: 10 }
    );
    return { ...result, total_pending: page.total };
  });

  router.post("/api/drafts/cleanup", async (rc) => {
    const body = asRecord(rc.body);
    const retentionDays = Number(body["retention_days"]);
    return ctx.drafts().cleanup({
      retentionDays: Number.isFinite(retentionDays) && retentionDays >= 0
        ? Math.round(retentionDays)
        : ctx.defaults().retentionDays,
      ...(body["dry_run"] === true ? { dryRun: true } : {}),
    });
  });

  /* ---- Settings ------------------------------------------------------ */

  router.get("/api/settings", async () => {
    const stored = ctx.settings();
    const creds = ctx.credentials();
    const defaults = ctx.defaults();
    return {
      store_hash: creds.storeHash ?? "",
      // Secrets are never echoed — presence only.
      has_access_token: Boolean(creds.accessToken),
      has_api_key: Boolean(creds.fotohubApiKey),
      api_key_hint: creds.fotohubApiKey
        ? `${creds.fotohubApiKey.slice(0, 8)}…${creds.fotohubApiKey.slice(-4)}`
        : null,
      store_name: stored.storeName ?? "",
      store_currency: stored.storeCurrency ?? null,
      connection_id: stored.connectionId ?? null,
      default_model: defaults.model,
      default_preset_slug: defaults.presetSlug ?? null,
      default_tone: defaults.tone,
      default_language: defaults.language,
      auto_alt_text: stored.autoAltText ?? true,
      page_size: defaults.pageSize,
      ui_language: stored.uiLanguage ?? "en",
      auto_generate_on_new_product: stored.autoGenerateOnNewProduct ?? false,
      auto_generate_kind: stored.autoGenerateKind ?? "description",
      auto_generate_scopes: stored.autoGenerateScopes ?? ["store/product/created"],
      auto_approve_drafts: stored.autoApproveDrafts ?? false,
      draft_retention_days: defaults.retentionDays,
      low_balance_threshold: defaults.lowBalanceThreshold,
      webhook_destination: stored.webhookDestination ?? null,
      public_url: ctx.publicUrl ?? null,
    };
  });

  router.post("/api/settings", async (rc) => {
    const body = asRecord(rc.body);
    const update: Record<string, unknown> = {};

    if (body["default_model"] !== undefined) {
      const model = optionalModel({ model: body["default_model"] });
      update["defaultModel"] = model ?? DEFAULT_IMAGE_MODEL;
    }
    if (body["default_preset_slug"] !== undefined) {
      update["defaultPresetSlug"] = optionalString(body, "default_preset_slug", 120);
    }
    if (body["default_tone"] !== undefined) {
      const tone = String(body["default_tone"]);
      if (!TONES.includes(tone as Tone)) {
        throw badRequest(`tone must be one of: ${TONES.join(", ")}`, "bad_tone");
      }
      update["defaultTone"] = tone;
    }
    if (body["default_language"] !== undefined) {
      const lang = String(body["default_language"]);
      if (!LANGUAGES.includes(lang as Language)) {
        throw badRequest(`language must be one of: ${LANGUAGES.join(", ")}`, "bad_language");
      }
      update["defaultLanguage"] = lang;
    }
    if (typeof body["auto_alt_text"] === "boolean") {
      update["autoAltText"] = body["auto_alt_text"];
    }
    if (typeof body["auto_approve_drafts"] === "boolean") {
      update["autoApproveDrafts"] = body["auto_approve_drafts"];
    }
    if (typeof body["auto_generate_on_new_product"] === "boolean") {
      update["autoGenerateOnNewProduct"] = body["auto_generate_on_new_product"];
    }
    if (body["auto_generate_kind"] !== undefined) {
      update["autoGenerateKind"] = WebhookHandler.autoGenerateKind(
        String(body["auto_generate_kind"])
      );
    }
    if (Array.isArray(body["auto_generate_scopes"])) {
      const scopes = (body["auto_generate_scopes"] as unknown[])
        .map(String)
        .filter((s) => (BC_PRODUCT_SCOPES as string[]).includes(s));
      update["autoGenerateScopes"] =
        scopes.length > 0 ? scopes : ["store/product/created"];
    }
    if (body["page_size"] !== undefined) {
      const size = Number(body["page_size"]);
      if (!Number.isFinite(size)) throw badRequest("page_size must be a number");
      update["pageSize"] = Math.min(100, Math.max(10, Math.round(size)));
    }
    if (body["draft_retention_days"] !== undefined) {
      const days = Number(body["draft_retention_days"]);
      if (!Number.isFinite(days)) throw badRequest("draft_retention_days must be a number");
      update["draftRetentionDays"] = Math.min(365, Math.max(1, Math.round(days)));
    }
    if (body["low_balance_threshold"] !== undefined) {
      const threshold = Number(body["low_balance_threshold"]);
      if (!Number.isFinite(threshold)) {
        throw badRequest("low_balance_threshold must be a number");
      }
      update["lowBalanceThreshold"] = Math.min(100_000, Math.max(0, Math.round(threshold)));
    }
    if (body["store_name"] !== undefined) {
      update["storeName"] = optionalString(body, "store_name", 200);
    }
    if (body["ui_language"] !== undefined) {
      update["uiLanguage"] = body["ui_language"] === "pl" ? "pl" : "en";
    }

    if (Object.keys(update).length === 0) throw badRequest("No known settings in the payload");
    ctx.config.write(update as never);
    ctx.invalidate();
    return { saved: true, updated: Object.keys(update) };
  });

  /* ---- BigCommerce webhook registration ------------------------------ */

  router.get("/api/webhooks", async () => {
    const destination = ctx.bcWebhookUrl();
    const hooks = await ctx.bc().listWebhooks();
    return {
      destination: destination ?? null,
      registered: hooks.filter((h) => h.destination === destination),
      all: hooks.map((h) => ({
        id: h.id,
        scope: h.scope,
        destination: h.destination,
        is_active: h.is_active,
      })),
      bridge_callback: ctx.bridgeCallbackUrl() ?? null,
    };
  });

  router.post("/api/webhooks/register", async () => {
    const destination = ctx.bcWebhookUrl();
    if (!destination) {
      throw badRequest(
        "PUBLIC_URL is not set, so BigCommerce has no address to call",
        "no_public_url"
      );
    }
    const stored = ctx.settings();
    let secret = stored.bcHookSecret;
    if (!secret) {
      secret = WebhookHandler.deriveHookSecret(
        `${stored.connectionId ?? ""}:${stored.callbackSecret ?? Date.now()}`
      );
      ctx.config.write({ bcHookSecret: secret });
      ctx.invalidate();
    }
    const scopes = stored.autoGenerateScopes ?? ["store/product/created"];
    const result = await ctx.bc().ensureWebhooks(scopes, destination, {
      "X-FotoHub-Hook-Secret": secret,
    });
    ctx.config.write({ webhookDestination: destination });
    return { destination, scopes, ...result };
  });

  router.delete("/api/webhooks/:id", async (rc) => {
    await ctx.bc().deleteWebhook(pathId(rc, "id"));
    return { deleted: true };
  });

  /* ---- Schedules ----------------------------------------------------- */

  router.get("/api/schedules", async () => {
    const scheduler = ctx.scheduler();
    return {
      schedules: scheduler?.list() ?? [],
      triggers: SCHEDULE_TRIGGERS,
      intervals: SCHEDULE_INTERVALS,
      enabled: Boolean(scheduler),
    };
  });

  router.post("/api/schedules", async (rc) => {
    const scheduler = requireScheduler(ctx);
    const body = asRecord(rc.body);
    return {
      schedule: scheduler.create({
        name: requireString(body, "name", 120),
        trigger: requireEnum(body, "trigger", SCHEDULE_TRIGGERS),
        interval: requireEnum(body, "interval", SCHEDULE_INTERVALS),
        ...(body["kind"] !== undefined ? { kind: requireJobKind(body) } : {}),
        ...(typeof body["enabled"] === "boolean" ? { enabled: body["enabled"] } : {}),
        ...numberIf(body, "credit_cap_per_run", "creditCapPerRun"),
        ...numberIf(body, "max_items_per_run", "maxItemsPerRun"),
        ...(body["model"] !== undefined ? { model: optionalModel(body) } : {}),
        ...(body["preset_slug"] !== undefined
          ? { presetSlug: optionalString(body, "preset_slug", 120) }
          : {}),
        ...(body["options"] !== undefined
          ? { options: parseJobOptions(body["options"]) }
          : {}),
        ...(Array.isArray(body["categories"])
          ? { categories: requireIdList(body, "categories", 50) }
          : {}),
      }),
    };
  });

  router.put("/api/schedules/:id", async (rc) => {
    const scheduler = requireScheduler(ctx);
    const body = asRecord(rc.body);
    const patch: Record<string, unknown> = {};
    if (body["name"] !== undefined) patch["name"] = requireString(body, "name", 120);
    if (body["trigger"] !== undefined) {
      patch["trigger"] = requireEnum(body, "trigger", SCHEDULE_TRIGGERS);
    }
    if (body["interval"] !== undefined) {
      patch["interval"] = requireEnum(body, "interval", SCHEDULE_INTERVALS);
    }
    if (body["kind"] !== undefined) patch["kind"] = requireJobKind(body);
    if (typeof body["enabled"] === "boolean") patch["enabled"] = body["enabled"];
    Object.assign(patch, numberIf(body, "credit_cap_per_run", "creditCapPerRun"));
    Object.assign(patch, numberIf(body, "max_items_per_run", "maxItemsPerRun"));
    if (body["model"] !== undefined) patch["model"] = optionalModel(body);
    if (body["preset_slug"] !== undefined) {
      patch["presetSlug"] = optionalString(body, "preset_slug", 120);
    }
    if (body["options"] !== undefined) patch["options"] = parseJobOptions(body["options"]);
    if (Array.isArray(body["categories"])) {
      patch["categories"] = requireIdList(body, "categories", 50);
    }
    try {
      return { schedule: scheduler.update(pathParam(rc, "id"), patch as never) };
    } catch (err) {
      throw notFound(message(err));
    }
  });

  router.delete("/api/schedules/:id", async (rc) => {
    requireScheduler(ctx).delete(pathParam(rc, "id"));
    return { deleted: true };
  });

  /** Preview what a schedule would act on, without spending anything. */
  router.get("/api/schedules/:id/preview", async (rc) => {
    const scheduler = requireScheduler(ctx);
    const id = pathParam(rc, "id");
    const record = scheduler.get(id);
    if (!record) throw notFound(`Schedule not found: ${id}`);
    const candidates = await scheduler.findCandidates(record);
    let estimate: unknown = null;
    if (candidates.length > 0) {
      estimate = await ctx
        .bridge()
        .estimate({
          kind: record.kind,
          ...(record.model ? { model: record.model } : {}),
          num_items: candidates.length,
          ...(record.options ? { options: record.options } : {}),
        })
        .catch(() => null);
    }
    return {
      schedule_id: id,
      candidates: candidates.length,
      sample_product_ids: candidates.slice(0, 20),
      next_run_at: record.nextRunAt ?? null,
      estimate,
    };
  });

  router.post("/api/schedules/:id/run", async (rc) => {
    return { result: await requireScheduler(ctx).runNow(pathParam(rc, "id")) };
  });

  /** Drive every due schedule. Safe for an external cron to hit. */
  router.post("/api/schedules/tick", async () => {
    const scheduler = ctx.scheduler();
    if (!scheduler) return { ran: 0, results: [], reason: "not connected" };
    const results = await scheduler.tick();
    return { ran: results.length, results };
  });

  /* ---- MCP + i18n ---------------------------------------------------- */

  router.get("/api/mcp-config", async () => {
    const key = ctx.credentials().fotohubApiKey;
    return {
      url: "https://apis.fotohub.app/mcp/",
      alt_url: "https://mcp.fotohub.app/",
      has_api_key: Boolean(key),
      // A masked hint only; the key itself never leaves the server.
      api_key_hint: key ? `${key.slice(0, 8)}…${key.slice(-4)}` : null,
      tool_count: 30,
      transport: "streamable-http",
    };
  });

  router.get("/api/i18n/:lang", async (rc) => {
    const lang = pathParam(rc, "lang");
    return { lang: lang === "pl" ? "pl" : "en", strings: getStrings(lang) };
  });

  router.post("/api/language", async (rc) => {
    const lang = asRecord(rc.body)["lang"] === "pl" ? "pl" : "en";
    ctx.config.write({ uiLanguage: lang });
    return { ui_language: lang };
  });

  /* ---- Dashboard ----------------------------------------------------- */

  router.get("/api/dashboard", async () => {
    const stored = ctx.settings();
    const defaults = ctx.defaults();
    const summary: Record<string, unknown> = {
      connected: Boolean(stored.connectionId),
      store_name: stored.storeName ?? null,
      default_preset_slug: defaults.presetSlug ?? null,
      has_api_key: Boolean(ctx.credentials().fotohubApiKey),
    };

    // Credits (best effort — the dashboard renders without them).
    try {
      const balance = await ctx.bridge().getBalance();
      summary["available_credits"] = balance.available_credits;
      summary["low_balance"] = balance.available_credits < defaults.lowBalanceThreshold;
    } catch {
      summary["available_credits"] = null;
    }

    const records = ctx.config.listJobs().slice(0, 8);
    let activeJobs = 0;
    try {
      const states = await ctx.bridge().getJobs(records.map((r) => r.jobId));
      summary["recent_jobs"] = records.map((record, index) => {
        const state = states[index];
        if (state && (state.status === "queued" || state.status === "processing")) {
          activeJobs += 1;
        }
        return {
          job_id: record.jobId,
          kind: record.kind,
          created_at: record.createdAt,
          total_items: state?.total_items ?? record.totalItems ?? record.productIds.length,
          done_items: state?.done_items ?? 0,
          failed_items: state?.failed_items ?? 0,
          status: state?.status ?? record.lastStatus ?? "unknown",
          spent_credits: state?.spent_credits ?? null,
        };
      });
    } catch {
      summary["recent_jobs"] = records.map((r) => ({
        job_id: r.jobId,
        kind: r.kind,
        created_at: r.createdAt,
        total_items: r.totalItems ?? r.productIds.length,
        done_items: r.doneItems ?? 0,
        failed_items: r.failedItems ?? 0,
        status: r.lastStatus ?? "unknown",
        spent_credits: r.spentCredits ?? null,
      }));
    }
    summary["active_jobs"] = activeJobs;

    // Pending drafts come straight off the local index — no API calls.
    try {
      const page = ctx.drafts().list({ status: "all", limit: 1 });
      summary["pending_drafts"] = page.counts.pending;
      summary["failed_drafts"] = page.counts.apply_failed;
    } catch {
      summary["pending_drafts"] = null;
    }

    // Catalog content gaps.
    try {
      const bc = ctx.bc();
      const [thin, total] = await Promise.all([
        bc.getProducts({
          maxDescriptionLength: THIN_DESCRIPTION_CHARS,
          limit: 250,
          include: [],
          includeFields: ["name", "description"],
        }),
        bc.getProducts({ limit: 1, include: [], includeFields: ["name"] }),
      ]);
      summary["missing_descriptions"] = thin.products.length;
      summary["missing_descriptions_capped"] = thin.pagination.total_pages > 1;
      summary["catalog_size"] = total.pagination.total;
    } catch {
      summary["missing_descriptions"] = null;
      summary["catalog_size"] = null;
    }

    const schedules = ctx.scheduler()?.list() ?? [];
    summary["schedules"] = {
      total: schedules.length,
      enabled: schedules.filter((s) => s.enabled).length,
      next_run_at:
        schedules
          .filter((s) => s.enabled)
          .map((s) => s.nextRunAt)
          .filter((v): v is string => Boolean(v))
          .sort()[0] ?? null,
    };
    return summary;
  });
}

/* -------------------------------------------------------------------- */
/* Small helpers                                                         */
/* -------------------------------------------------------------------- */

function pathParam(rc: RequestContext, name: string): string {
  const value = rc.params[name];
  if (!value) throw badRequest(`${name} is required in the path`);
  return value;
}

function pathId(rc: RequestContext, name: string): number {
  const raw = pathParam(rc, name);
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw badRequest(`${name} must be a positive integer`);
  }
  return value;
}

function requireEnum<T extends string>(
  body: Record<string, unknown>,
  key: string,
  allowed: readonly T[]
): T {
  const value = body[key];
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw badRequest(`${key} must be one of: ${allowed.join(", ")}`, `bad_${key}`);
  }
  return value as T;
}

function numberIf(
  body: Record<string, unknown>,
  key: string,
  target: string
): Record<string, number> {
  if (body[key] === undefined) return {};
  const value = Number(body[key]);
  if (!Number.isFinite(value)) throw badRequest(`${key} must be a number`);
  return { [target]: value };
}

function parseDraftRefs(raw: unknown): Array<{ product_id: number; item_id: string }> {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw badRequest("items must be a non-empty array of {product_id,item_id}");
  }
  if (raw.length > MAX_BULK_APPROVE) {
    throw badRequest(`items accepts at most ${MAX_BULK_APPROVE} entries`);
  }
  const out: Array<{ product_id: number; item_id: string }> = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const record = asRecord(entry);
    const productId = Number(record["product_id"]);
    const itemId = record["item_id"];
    if (!Number.isInteger(productId) || productId <= 0) continue;
    if (typeof itemId !== "string" || itemId.trim() === "") continue;
    // Dedupe so a double-submitted list cannot approve the same draft twice.
    const key = `${productId}:${itemId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ product_id: productId, item_id: itemId.slice(0, 120) });
  }
  if (out.length === 0) throw badRequest("items contains no valid {product_id,item_id} pairs");
  return out;
}

/** A filter object posted as JSON, flattened for URLSearchParams parsing. */
function asStringRecord(raw: unknown): Record<string, string> {
  const input = asRecord(raw);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) out[key] = value.map(String).join(",");
    else if (typeof value === "boolean") out[key] = value ? "1" : "0";
    else if (typeof value === "number" || typeof value === "string") out[key] = String(value);
  }
  return out;
}

function requireScheduler(ctx: AppContext): NonNullable<ReturnType<AppContext["scheduler"]>> {
  const scheduler = ctx.scheduler();
  if (!scheduler) {
    throw conflict("Connect the store before creating schedules", "not_connected");
  }
  return scheduler;
}

function safeCount(fn: () => number): number | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
