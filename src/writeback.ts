/**
 * Write-back: the single place where generated content lands on a live
 * BigCommerce product.
 *
 * Images
 *   Primary path is BigCommerce's native remote fetch (`image_url`) — the
 *   platform downloads the URL itself, so there is no upload round-trip. The
 *   URL is validated first (https, host allowlist, no credentials, no private
 *   address literal). If BigCommerce refuses to fetch it (422/400 with a
 *   fetch-style error) we download the bytes ourselves and fall back to a
 *   multipart upload.
 *
 * Text
 *   description / page_title / meta_description / meta_keywords /
 *   search_keywords go through a single PUT. Alt text goes to the image
 *   `description` field. FAQ and JSON-LD go into the `fotohub` metafield
 *   namespace (custom fields cap at 255 chars).
 *
 * Idempotency
 *   Every write records a marker metafield `applied_{bridge_item_id}` holding
 *   the WriteBackResult. A second call for the same item is a no-op and
 *   returns the recorded result with `skipped_idempotent: true` — safe under
 *   webhook redelivery and double-clicked Approve buttons.
 */

import { BigCommerceClient, FOTOHUB_NAMESPACE } from "./bc-client";
import {
  BigCommerceApiError,
  BCProductUpdate,
  DraftImage,
  DraftRecord,
  ItemResultText,
  WriteBackFailedError,
  WriteBackOptions,
  WriteBackResult,
} from "./types";

const APPLIED_KEY_PREFIX = "applied_";
export const FAQ_METAFIELD_KEY = "faq";
export const JSON_LD_METAFIELD_KEY = "json_ld";
const DEFAULT_MAX_IMAGES = 8;
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const MAX_ALT_TEXT_LENGTH = 255;
const MAX_PAGE_TITLE_LENGTH = 255;
const MAX_META_DESCRIPTION_LENGTH = 255;
const MAX_SEARCH_KEYWORDS_LENGTH = 255;

/** Hosts we are willing to hand to BigCommerce's remote fetcher. */
const DEFAULT_ALLOWED_IMAGE_HOSTS = [
  "static.fotohub.app",
  "fotohub.app",
  "apis.fotohub.app",
  "s1.fotohub.app",
  "s3point.fotohub.app",
  "cdn.fotohub.app",
];

export interface ImageUrlValidation {
  ok: boolean;
  reason?: string;
  url?: URL;
}

/**
 * Validate a generated image URL before handing it to BigCommerce.
 *
 * Rejects non-https, embedded credentials, non-default ports, private/loopback
 * literals (SSRF via our own write-back path) and hosts outside the allowlist.
 */
export function validateImageUrl(
  raw: string,
  allowedHosts: readonly string[] = DEFAULT_ALLOWED_IMAGE_HOSTS
): ImageUrlValidation {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "not a valid URL" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "only https URLs allowed" };
  if (url.username || url.password) {
    return { ok: false, reason: "URL must not embed credentials" };
  }
  if (url.port && url.port !== "443") {
    return { ok: false, reason: `unexpected port ${url.port}` };
  }
  const host = url.hostname.toLowerCase();
  if (isPrivateHost(host)) return { ok: false, reason: "private/loopback host" };
  const allowed = allowedHosts.some(
    (candidate) => host === candidate || host.endsWith(`.${candidate}`)
  );
  if (!allowed) return { ok: false, reason: `host not allowed: ${host}` };
  return { ok: true, url };
}

function isPrivateHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    return true;
  }
  // IPv6 loopback / link-local / unique-local.
  if (host === "::1" || host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd")) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!v4) return false;
  const octets = v4.slice(1, 5).map(Number);
  const [a, b] = octets as [number, number, number, number];
  if (octets.some((o) => !Number.isInteger(o) || o > 255)) return true;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export interface WriteBackConfig {
  bc: BigCommerceClient;
  /** Override the image-URL host allowlist. */
  allowedImageHosts?: readonly string[];
  /** Allow the base64/multipart fallback when the remote fetch fails. */
  allowUploadFallback?: boolean;
  logger?: (level: "debug" | "warn" | "error", message: string, meta?: unknown) => void;
}

export class WriteBack {
  private readonly bc: BigCommerceClient;
  private readonly allowedImageHosts: readonly string[];
  private readonly allowUploadFallback: boolean;
  private readonly logger: WriteBackConfig["logger"];

  constructor(config: WriteBackConfig) {
    this.bc = config.bc;
    this.allowedImageHosts = config.allowedImageHosts ?? DEFAULT_ALLOWED_IMAGE_HOSTS;
    this.allowUploadFallback = config.allowUploadFallback ?? true;
    this.logger = config.logger;
  }

  private appliedKey(bridgeItemId: string): string {
    return `${APPLIED_KEY_PREFIX}${bridgeItemId}`.slice(0, 64);
  }

  /** Marker for a completed write, keyed by bridge item id. */
  async getAppliedMarker(
    productId: number,
    bridgeItemId: string
  ): Promise<WriteBackResult | null> {
    const mf = await this.bc.getMetafield(
      productId,
      this.appliedKey(bridgeItemId),
      FOTOHUB_NAMESPACE
    );
    if (!mf) return null;
    try {
      return JSON.parse(mf.value) as WriteBackResult;
    } catch {
      return null;
    }
  }

  private async setAppliedMarker(
    productId: number,
    bridgeItemId: string,
    result: WriteBackResult
  ): Promise<void> {
    await this.bc.setMetafield(
      productId,
      this.appliedKey(bridgeItemId),
      JSON.stringify({ ...result, applied_at: new Date().toISOString() }),
      FOTOHUB_NAMESPACE,
      "FOTOhub write-back marker"
    );
  }

  /* ---------------------------------------------------------------- */
  /* Whole-draft application                                           */
  /* ---------------------------------------------------------------- */

  /**
   * Apply a draft to the live product. Idempotent by `draft.item_id`.
   *
   * On any hard failure this throws `WriteBackFailedError` carrying everything
   * written so far, so the caller can roll it back. Without that, a partial
   * write would leave orphan images behind and a retry would duplicate them.
   */
  async applyDraft(
    draft: DraftRecord,
    options: WriteBackOptions = {}
  ): Promise<WriteBackResult> {
    const existing = await this.getAppliedMarker(draft.product_id, draft.item_id);
    if (existing) {
      return { ...existing, skipped_idempotent: true };
    }

    const result: WriteBackResult = {
      product_id: draft.product_id,
      created_image_ids: [],
      updated_image_ids: [],
      updated_fields: [],
      metafields: [],
      updated_variant_ids: [],
      warnings: [],
    };

    const wantsImages =
      (options.images ?? true) && Boolean(draft.images && draft.images.length > 0);
    const wantsText = (options.text ?? true) && Boolean(draft.text);
    if (!wantsImages && !wantsText) {
      throw new WriteBackFailedError(
        "This draft has nothing to apply (no images and no text)",
        result
      );
    }

    try {
      if (wantsImages && draft.images) {
        const imageResult = await this.writeImages(
          draft.product_id,
          draft.images,
          draft.text?.alt_text,
          options
        );
        result.created_image_ids.push(...imageResult.created_image_ids);
        result.updated_variant_ids.push(...imageResult.updated_variant_ids);
        result.warnings.push(...imageResult.warnings);

        // Every image was rejected: that is a failure, not a warning. Marking
        // it approved would hide the problem and burn the draft.
        if (
          imageResult.created_image_ids.length === 0 &&
          imageResult.updated_variant_ids.length === 0
        ) {
          throw new WriteBackFailedError(
            `None of the ${draft.images.length} generated image(s) could be written: ${
              imageResult.warnings.join("; ") || "unknown reason"
            }`,
            result
          );
        }

        if (options.deleteReplaced) {
          for (const image of draft.images) {
            if (image.replaces_image_id === undefined) continue;
            try {
              await this.bc.deleteProductImage(draft.product_id, image.replaces_image_id);
            } catch (err) {
              // Non-fatal: the new image is in place, the old one just lingers.
              result.warnings.push(
                `could not delete replaced image ${image.replaces_image_id}: ${message(err)}`
              );
            }
          }
        }
      }

      if (wantsText && draft.text) {
        const textResult = await this.writeText(draft.product_id, draft.text, {
          ...options,
          // If the draft brought new images, their alt text was already applied.
          altTextToExistingImages:
            options.altTextToExistingImages ??
            !(draft.images && draft.images.length > 0),
        });
        result.updated_fields.push(...textResult.updated_fields);
        result.updated_image_ids.push(...textResult.updated_image_ids);
        result.metafields.push(...textResult.metafields);
        result.warnings.push(...textResult.warnings);

        // Text-only draft where the product PUT failed: nothing landed.
        if (
          !wantsImages &&
          textResult.updated_fields.length === 0 &&
          textResult.updated_image_ids.length === 0 &&
          textResult.metafields.length === 0
        ) {
          throw new WriteBackFailedError(
            `No text field could be written: ${
              textResult.warnings.join("; ") || "the draft carried no usable copy"
            }`,
            result
          );
        }
      }
    } catch (err) {
      if (err instanceof WriteBackFailedError) throw err;
      throw new WriteBackFailedError(
        `Write-back failed on product ${draft.product_id}: ${message(err)}`,
        result,
        err
      );
    }

    try {
      await this.setAppliedMarker(draft.product_id, draft.item_id, result);
    } catch (err) {
      // The content is live but unrecorded. Without the marker a retry would
      // duplicate it, so surface it as a failure and let the caller roll back.
      throw new WriteBackFailedError(
        `Content was written to product ${draft.product_id} but the idempotency marker could not be saved: ${message(
          err
        )}`,
        result,
        err
      );
    }
    return result;
  }

  /* ---------------------------------------------------------------- */
  /* Images                                                            */
  /* ---------------------------------------------------------------- */

  /**
   * Write images to a product (and to variants when the draft targets one).
   * Native remote fetch first, multipart upload as the fallback.
   */
  async writeImages(
    productId: number,
    images: DraftImage[],
    fallbackAltText: string | undefined,
    options: WriteBackOptions = {}
  ): Promise<
    Pick<WriteBackResult, "created_image_ids" | "updated_variant_ids" | "warnings">
  > {
    const created: number[] = [];
    const variants: number[] = [];
    const warnings: string[] = [];
    const limit = options.maxImages ?? DEFAULT_MAX_IMAGES;

    let index = 0;
    for (const image of images.slice(0, limit)) {
      const validation = validateImageUrl(image.url, this.allowedImageHosts);
      if (!validation.ok) {
        warnings.push(`skipped image (${validation.reason}): ${redactUrl(image.url)}`);
        continue;
      }
      const altText = clip(image.alt_text ?? fallbackAltText ?? "", MAX_ALT_TEXT_LENGTH);

      // Variant-scoped image: BigCommerce fetches image_url for variants too.
      if (image.variant_id !== undefined) {
        try {
          await this.bc.setVariantImage(productId, image.variant_id, image.url);
          variants.push(image.variant_id);
          index += 1;
          continue;
        } catch (err) {
          warnings.push(`variant ${image.variant_id} image failed: ${message(err)}`);
          continue;
        }
      }

      const isThumbnail =
        image.is_thumbnail ?? (options.setThumbnail === true && index === 0);
      try {
        const record = await this.bc.createProductImage(productId, image.url, {
          altText,
          isThumbnail,
          ...(image.sort_order !== undefined ? { sortOrder: image.sort_order } : {}),
        });
        created.push(record.id);
      } catch (err) {
        if (!this.allowUploadFallback || !isRemoteFetchFailure(err)) {
          warnings.push(`image failed: ${message(err)}`);
          continue;
        }
        // BigCommerce could not fetch the URL — pull the bytes and upload.
        this.log("warn", "remote image fetch rejected; falling back to upload", {
          productId,
        });
        try {
          const file = await downloadImage(image.url);
          const record = await this.bc.uploadProductImage(productId, file, {
            altText,
            isThumbnail,
            ...(image.sort_order !== undefined ? { sortOrder: image.sort_order } : {}),
          });
          created.push(record.id);
        } catch (inner) {
          warnings.push(`image upload fallback failed: ${message(inner)}`);
        }
      }
      index += 1;
    }

    if (images.length > limit) {
      warnings.push(`only the first ${limit} images were written`);
    }
    return { created_image_ids: created, updated_variant_ids: variants, warnings };
  }

  /* ---------------------------------------------------------------- */
  /* Text                                                              */
  /* ---------------------------------------------------------------- */

  /** Map generated copy onto BigCommerce product fields. */
  static toProductUpdate(
    text: ItemResultText,
    options: { overwriteDescription?: boolean } = {}
  ): BCProductUpdate {
    const update: BCProductUpdate = {};
    // `title` intentionally does NOT rename the product — merchants rely on
    // the catalog name. It becomes the SEO page title when none was generated.
    if (options.overwriteDescription !== false) {
      if (text.description) update.description = text.description;
      else if (text.short_description) update.description = text.short_description;
    }
    const pageTitle = text.meta_title ?? text.title;
    if (pageTitle) update.page_title = clip(pageTitle, MAX_PAGE_TITLE_LENGTH);
    if (text.meta_description) {
      update.meta_description = clip(text.meta_description, MAX_META_DESCRIPTION_LENGTH);
    }
    return update;
  }

  /** Derive search keywords from the generated copy when none were supplied. */
  static deriveSearchKeywords(text: ItemResultText): string | undefined {
    const source = text.meta_description ?? text.short_description ?? text.title;
    if (!source) return undefined;
    const stop = new Set([
      "the", "and", "for", "with", "this", "that", "from", "your", "our",
      "are", "was", "has", "have", "will", "can", "all", "any", "you",
      "its", "into", "more", "than", "when", "which", "these", "those",
    ]);
    const words = source
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, " ")
      .split(/\s+/)
      .filter((w) => w.length > 3 && !stop.has(w));
    const unique = [...new Set(words)].slice(0, 12);
    if (unique.length === 0) return undefined;
    return clip(unique.join(","), MAX_SEARCH_KEYWORDS_LENGTH);
  }

  /**
   * Write text fields: description / page_title / meta_description /
   * meta_keywords / search_keywords, image alt text, FAQ + JSON-LD metafields.
   */
  async writeText(
    productId: number,
    text: ItemResultText,
    options: WriteBackOptions = {}
  ): Promise<
    Pick<WriteBackResult, "updated_fields" | "updated_image_ids" | "metafields" | "warnings">
  > {
    const updatedFields: string[] = [];
    const updatedImageIds: number[] = [];
    const metafields: string[] = [];
    const warnings: string[] = [];

    const update: BCProductUpdate = WriteBack.toProductUpdate(text, {
      ...(options.overwriteDescription !== undefined
        ? { overwriteDescription: options.overwriteDescription }
        : {}),
    });
    const keywords = WriteBack.deriveSearchKeywords(text);
    if (keywords) {
      update.search_keywords = keywords;
      update.meta_keywords = keywords.split(",").slice(0, 10);
    }

    if (Object.keys(update).length > 0) {
      try {
        await this.bc.updateProduct(productId, update);
        updatedFields.push(...Object.keys(update));
      } catch (err) {
        warnings.push(`product fields failed: ${message(err)}`);
      }
    }

    // Alt text onto the existing images (alt-text-only jobs).
    if (text.alt_text && options.altTextToExistingImages !== false) {
      const alt = clip(text.alt_text, MAX_ALT_TEXT_LENGTH);
      try {
        const images = await this.bc.listProductImages(productId);
        for (const image of images) {
          if (image.description === alt) continue;
          await this.bc.setImageAltText(productId, image.id, alt);
          updatedImageIds.push(image.id);
        }
        if (updatedImageIds.length > 0) updatedFields.push("alt_text");
      } catch (err) {
        warnings.push(`alt text failed: ${message(err)}`);
      }
    }

    if (options.structuredData !== false) {
      if (text.faq) {
        const value =
          typeof text.faq === "string" ? text.faq : JSON.stringify(text.faq);
        try {
          await this.bc.setMetafield(
            productId,
            FAQ_METAFIELD_KEY,
            value,
            FOTOHUB_NAMESPACE,
            "FOTOhub generated FAQ"
          );
          metafields.push(FAQ_METAFIELD_KEY);
        } catch (err) {
          warnings.push(`faq metafield failed: ${message(err)}`);
        }
      }
      if (text.json_ld) {
        const value = normalizeJsonLd(text.json_ld);
        try {
          await this.bc.setMetafield(
            productId,
            JSON_LD_METAFIELD_KEY,
            value,
            FOTOHUB_NAMESPACE,
            "FOTOhub generated JSON-LD (Product schema)"
          );
          metafields.push(JSON_LD_METAFIELD_KEY);
        } catch (err) {
          warnings.push(`json_ld metafield failed: ${message(err)}`);
        }
      }
    }

    return {
      updated_fields: updatedFields,
      updated_image_ids: updatedImageIds,
      metafields,
      warnings,
    };
  }

  /**
   * Best-effort rollback of a failed apply: removes the images this call
   * created and restores the text snapshot taken before the write.
   */
  async rollback(
    draft: DraftRecord,
    partial: WriteBackResult
  ): Promise<{ removed_images: number[]; restored_fields: string[]; warnings: string[] }> {
    const removed: number[] = [];
    const restored: string[] = [];
    const warnings: string[] = [];

    for (const imageId of partial.created_image_ids) {
      try {
        await this.bc.deleteProductImage(draft.product_id, imageId);
        removed.push(imageId);
      } catch (err) {
        warnings.push(`rollback: could not delete image ${imageId}: ${message(err)}`);
      }
    }

    const before = draft.before;
    if (before && partial.updated_fields.length > 0) {
      const restore: BCProductUpdate = {};
      if (partial.updated_fields.includes("description")) {
        restore.description = before.description ?? "";
      }
      if (partial.updated_fields.includes("page_title")) {
        restore.page_title = before.page_title ?? "";
      }
      if (partial.updated_fields.includes("meta_description")) {
        restore.meta_description = before.meta_description ?? "";
      }
      if (partial.updated_fields.includes("search_keywords")) {
        restore.search_keywords = before.search_keywords ?? "";
      }
      if (partial.updated_fields.includes("meta_keywords")) {
        restore.meta_keywords = before.meta_keywords ?? [];
      }
      if (Object.keys(restore).length > 0) {
        try {
          await this.bc.updateProduct(draft.product_id, restore);
          restored.push(...Object.keys(restore));
        } catch (err) {
          warnings.push(`rollback: could not restore fields: ${message(err)}`);
        }
      }
    }

    if (before?.image_alts && partial.updated_image_ids.length > 0) {
      for (const entry of before.image_alts) {
        if (!partial.updated_image_ids.includes(entry.id)) continue;
        try {
          await this.bc.setImageAltText(draft.product_id, entry.id, entry.description);
          restored.push(`alt:${entry.id}`);
        } catch (err) {
          warnings.push(`rollback: alt text ${entry.id}: ${message(err)}`);
        }
      }
    }

    return { removed_images: removed, restored_fields: restored, warnings };
  }

  /** Remove the idempotency marker so an item can be re-applied deliberately. */
  async clearAppliedMarker(productId: number, bridgeItemId: string): Promise<void> {
    const mf = await this.bc.getMetafield(
      productId,
      this.appliedKey(bridgeItemId),
      FOTOHUB_NAMESPACE
    );
    if (mf) await this.bc.deleteMetafield(productId, mf.id);
  }

  private log(
    level: "debug" | "warn" | "error",
    msg: string,
    meta?: unknown
  ): void {
    if (this.logger) this.logger(level, msg, meta);
  }
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/** True when BigCommerce rejected the request because it could not fetch the URL. */
export function isRemoteFetchFailure(err: unknown): boolean {
  if (!(err instanceof BigCommerceApiError)) return false;
  if (err.status !== 400 && err.status !== 422 && err.status !== 415) return false;
  const haystack = `${err.message} ${JSON.stringify(err.body ?? "")} ${JSON.stringify(
    err.fieldErrors ?? ""
  )}`.toLowerCase();
  return (
    haystack.includes("image_url") ||
    haystack.includes("unable to download") ||
    haystack.includes("could not be downloaded") ||
    haystack.includes("invalid image") ||
    haystack.includes("unsupported")
  );
}

const IMAGE_MIME_EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
};

/** Download an image for the multipart fallback, size- and type-checked. */
export async function downloadImage(
  url: string
): Promise<{ data: Buffer; filename: string; contentType: string }> {
  const response = await (globalThis.fetch as typeof fetch)(url, {
    redirect: "follow",
    headers: { Accept: "image/*" },
  });
  if (!response.ok) {
    throw new Error(`image download failed with ${response.status}`);
  }
  const contentType = (response.headers.get("content-type") ?? "")
    .split(";")[0]
    ?.trim()
    .toLowerCase();
  if (!contentType || !IMAGE_MIME_EXT[contentType]) {
    throw new Error(`unsupported image content-type: ${contentType || "unknown"}`);
  }
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
    throw new Error(`image too large (${declared} bytes)`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength > MAX_DOWNLOAD_BYTES) {
    throw new Error(`image too large (${buffer.byteLength} bytes)`);
  }
  const ext = IMAGE_MIME_EXT[contentType] ?? "jpg";
  const base =
    new URL(url).pathname.split("/").pop()?.replace(/[^\w.-]/g, "") || "fotohub";
  const filename = base.includes(".") ? base : `${base}.${ext}`;
  return { data: buffer, filename, contentType };
}

/** Ensure JSON-LD is a compact JSON string (never a fenced code block). */
function normalizeJsonLd(value: string): string {
  const stripped = value
    .replace(/^\s*```(?:json|ld\+json)?\s*/i, "")
    .replace(/```\s*$/, "")
    .replace(/<\/?script[^>]*>/gi, "")
    .trim();
  try {
    return JSON.stringify(JSON.parse(stripped));
  } catch {
    return stripped;
  }
}

function clip(value: string, max: number): string {
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max - 1).trimEnd();
}

/** Query strings on generated URLs can carry signatures — drop them in logs. */
function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname}`;
  } catch {
    return raw.split("?")[0] ?? "(unparseable url)";
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
