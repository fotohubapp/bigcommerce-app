/**
 * Webhook receivers.
 *
 * Two inbound sources, two verification models:
 *
 *  1. FOTOhub commerce-bridge callbacks (item/job completion). Verified with
 *     HMAC-SHA256 over the raw body keyed by the connection's callback_secret,
 *     compared in constant time. Replay-protected by a bounded LRU of seen
 *     signatures plus an optional timestamp window.
 *
 *  2. BigCommerce store webhooks (store/product/created|updated|deleted).
 *     BigCommerce does not sign these, so the app registers each hook with a
 *     shared-secret custom header and we verify that header in constant time.
 *     Product events optionally trigger auto-generation, debounced per product
 *     so a bulk import does not fan out into hundreds of jobs.
 *
 * Both receivers are transport-agnostic: they take (rawBody, headers) and
 * return a decision, so the HTTP layer stays thin and testable.
 */

import { createHmac, timingSafeEqual } from "crypto";
import { CommerceBridgeClient } from "./bridge-client";
import {
  BCWebhookPayload,
  BCWebhookScope,
  JobKind,
  WebhookPayload,
  WebhookVerifyResult,
} from "./types";

export const BRIDGE_SIGNATURE_HEADER = "x-fotohub-signature";
export const BRIDGE_TIMESTAMP_HEADER = "x-fotohub-timestamp";
export const BC_SECRET_HEADER = "x-fotohub-hook-secret";

/** Reject bridge callbacks whose timestamp is older than this. */
const DEFAULT_TIMESTAMP_TOLERANCE_MS = 5 * 60 * 1000;
/** How many signatures to remember for replay detection. */
const DEFAULT_REPLAY_CACHE_SIZE = 2000;
/** Product events for the same product collapse inside this window. */
const DEFAULT_DEBOUNCE_MS = 60_000;
/** Largest webhook body we will parse. */
export const MAX_WEBHOOK_BODY_BYTES = 512 * 1024;
/** SHA-256 digest lengths: 32 bytes as hex, and as base64 with padding. */
const HEX_DIGEST_LENGTH = 64;
const B64_DIGEST_LENGTH = 44;

export const BC_PRODUCT_SCOPES: BCWebhookScope[] = [
  "store/product/created",
  "store/product/updated",
  "store/product/deleted",
];

/**
 * Bounded set of recently seen ids with a time window — replay protection
 * without unbounded memory growth.
 */
export class ReplayGuard {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly maxEntries = DEFAULT_REPLAY_CACHE_SIZE,
    private readonly ttlMs = 15 * 60 * 1000,
    private readonly now: () => number = () => Date.now()
  ) {}

  /** True when this id has already been accepted inside the TTL. */
  isReplay(id: string): boolean {
    const at = this.seen.get(id);
    if (at === undefined) return false;
    if (this.now() - at > this.ttlMs) {
      this.seen.delete(id);
      return false;
    }
    return true;
  }

  remember(id: string): void {
    this.seen.set(id, this.now());
    if (this.seen.size <= this.maxEntries) return;
    // Drop the oldest ~10% (Map preserves insertion order).
    const drop = Math.ceil(this.maxEntries * 0.1);
    let removed = 0;
    for (const key of this.seen.keys()) {
      this.seen.delete(key);
      removed += 1;
      if (removed >= drop) break;
    }
  }

  get size(): number {
    return this.seen.size;
  }
}

/** Constant-time string compare that never throws on length mismatch. */
export function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export type HeaderBag = Record<string, string | string[] | undefined>;

function header(headers: HeaderBag, name: string): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(value)) return value[0];
  return value;
}

export interface WebhookHandlerConfig {
  /** Bridge connection callback secret. */
  callbackSecret?: string | undefined;
  /** Shared secret registered on the BigCommerce hooks. */
  bcHookSecret?: string | undefined;
  /** Reject bridge callbacks older than this. 0 disables the check. */
  timestampToleranceMs?: number;
  debounceMs?: number;
  logger?: (level: "debug" | "warn" | "error", message: string, meta?: unknown) => void;
  now?: () => number;
}

export interface BridgeCallbackDecision {
  verified: boolean;
  reason?: WebhookVerifyResult["reason"];
  payload?: WebhookPayload;
  /** Set when the event asks us to collect drafts for a finished job. */
  collectDraftsForJob?: string;
  /** Set when the job stalled waiting for credits. */
  needsCredits?: boolean;
}

export interface ProductEventDecision {
  verified: boolean;
  reason?: WebhookVerifyResult["reason"];
  scope?: string;
  productId?: number;
  /** True when auto-generation should run for this product. */
  shouldTrigger: boolean;
  /** Why it was not triggered (debounce, wrong scope, disabled). */
  skipReason?: string;
}

export class WebhookHandler {
  private readonly bridgeReplay: ReplayGuard;
  private readonly bcReplay: ReplayGuard;
  /** productId -> last trigger timestamp (debounce). */
  private readonly lastTrigger = new Map<number, number>();
  private readonly timestampToleranceMs: number;
  private readonly debounceMs: number;
  private readonly logger: WebhookHandlerConfig["logger"];
  private readonly now: () => number;
  private callbackSecret: string | undefined;
  private bcHookSecret: string | undefined;

  constructor(config: WebhookHandlerConfig = {}) {
    this.callbackSecret = config.callbackSecret;
    this.bcHookSecret = config.bcHookSecret;
    this.timestampToleranceMs =
      config.timestampToleranceMs ?? DEFAULT_TIMESTAMP_TOLERANCE_MS;
    this.debounceMs = config.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.logger = config.logger;
    this.now = config.now ?? (() => Date.now());
    this.bridgeReplay = new ReplayGuard(DEFAULT_REPLAY_CACHE_SIZE, 15 * 60 * 1000, this.now);
    this.bcReplay = new ReplayGuard(DEFAULT_REPLAY_CACHE_SIZE, 5 * 60 * 1000, this.now);
  }

  /** Rotate secrets without recreating the handler (reconnect flow). */
  setSecrets(secrets: { callbackSecret?: string; bcHookSecret?: string }): void {
    if (secrets.callbackSecret !== undefined) this.callbackSecret = secrets.callbackSecret;
    if (secrets.bcHookSecret !== undefined) this.bcHookSecret = secrets.bcHookSecret;
  }

  /** Deterministic shared secret for the BigCommerce hook headers. */
  static deriveHookSecret(seed: string): string {
    return createHmac("sha256", seed).update("bigcommerce-hook-header").digest("hex");
  }

  /* ---------------------------------------------------------------- */
  /* 1. FOTOhub bridge callbacks                                      */
  /* ---------------------------------------------------------------- */

  /**
   * Verify and interpret a bridge callback.
   *
   * Order matters: size -> signature presence -> HMAC -> timestamp -> replay.
   * An unverified body is never parsed as JSON beyond what verification needs.
   */
  handleBridgeCallback(rawBody: Buffer, headers: HeaderBag): BridgeCallbackDecision {
    if (!this.callbackSecret) {
      return { verified: false, reason: "missing_signature" };
    }
    if (rawBody.byteLength === 0 || rawBody.byteLength > MAX_WEBHOOK_BODY_BYTES) {
      return { verified: false, reason: "bad_json" };
    }
    const signature = header(headers, BRIDGE_SIGNATURE_HEADER);
    if (!signature) return { verified: false, reason: "missing_signature" };

    // Length mismatch is reported distinctly so operators can tell a wrong
    // digest encoding apart from a wrong secret. SHA-256 is 32 bytes: 64 hex
    // chars or 44 base64 chars.
    const expectedHex = createHmac("sha256", this.callbackSecret)
      .update(rawBody)
      .digest("hex");
    const provided = signature.trim().replace(/^sha256=/i, "");
    if (provided.length !== HEX_DIGEST_LENGTH && provided.length !== B64_DIGEST_LENGTH) {
      return { verified: false, reason: "length_mismatch" };
    }
    if (
      !CommerceBridgeClient.verifyWebhookSignature(
        rawBody,
        signature,
        this.callbackSecret
      )
    ) {
      return { verified: false, reason: "bad_signature" };
    }

    // Optional timestamp window (only enforced when the header is present).
    const timestamp = header(headers, BRIDGE_TIMESTAMP_HEADER);
    if (timestamp && this.timestampToleranceMs > 0) {
      const parsed = Number(timestamp);
      const ms = Number.isFinite(parsed)
        ? parsed < 1e12
          ? parsed * 1000
          : parsed
        : Date.parse(timestamp);
      if (!Number.isFinite(ms)) return { verified: false, reason: "stale_timestamp" };
      if (Math.abs(this.now() - ms) > this.timestampToleranceMs) {
        return { verified: false, reason: "stale_timestamp" };
      }
    }

    // Replay: the HMAC of a given body is unique per payload, so it doubles as
    // the delivery id when the bridge does not send one.
    if (this.bridgeReplay.isReplay(expectedHex)) {
      return { verified: true, reason: "replay" };
    }

    let payload: WebhookPayload;
    try {
      payload = JSON.parse(rawBody.toString("utf8")) as WebhookPayload;
    } catch {
      return { verified: false, reason: "bad_json" };
    }
    if (!payload || typeof payload !== "object" || typeof payload.event !== "string") {
      return { verified: false, reason: "bad_json" };
    }
    this.bridgeReplay.remember(expectedHex);

    const decision: BridgeCallbackDecision = { verified: true, payload };
    if (
      payload.event === "commerce.job.completed" ||
      payload.event === "commerce.job.failed"
    ) {
      if (typeof payload.job_id === "string" && payload.job_id) {
        decision.collectDraftsForJob = payload.job_id;
      }
    }
    if (payload.event === "commerce.job.awaiting_credits") {
      decision.needsCredits = true;
    }
    return decision;
  }

  /* ---------------------------------------------------------------- */
  /* 2. BigCommerce store webhooks                                    */
  /* ---------------------------------------------------------------- */

  /**
   * Verify and interpret a BigCommerce product event.
   *
   * BigCommerce sends no signature, so the hook is registered with a custom
   * header carrying a shared secret. Without a configured secret every request
   * is rejected — an unauthenticated trigger endpoint would let anyone burn
   * the merchant's credits.
   */
  handleProductEvent(
    rawBody: Buffer,
    headers: HeaderBag,
    options: { autoGenerateEnabled: boolean; scopes?: string[] } = {
      autoGenerateEnabled: false,
    }
  ): ProductEventDecision {
    if (!this.bcHookSecret) {
      return { verified: false, reason: "missing_signature", shouldTrigger: false };
    }
    const provided = header(headers, BC_SECRET_HEADER);
    if (!provided) {
      return { verified: false, reason: "missing_signature", shouldTrigger: false };
    }
    if (provided.length !== this.bcHookSecret.length) {
      return { verified: false, reason: "length_mismatch", shouldTrigger: false };
    }
    if (!safeCompare(provided, this.bcHookSecret)) {
      return { verified: false, reason: "bad_signature", shouldTrigger: false };
    }
    if (rawBody.byteLength > MAX_WEBHOOK_BODY_BYTES) {
      return { verified: false, reason: "bad_json", shouldTrigger: false };
    }

    let payload: BCWebhookPayload;
    try {
      payload = JSON.parse(rawBody.toString("utf8")) as BCWebhookPayload;
    } catch {
      return { verified: false, reason: "bad_json", shouldTrigger: false };
    }
    const scope = typeof payload?.scope === "string" ? payload.scope : undefined;
    const productId = Number(payload?.data?.id);
    if (!scope || !Number.isInteger(productId) || productId <= 0) {
      return { verified: false, reason: "bad_json", shouldTrigger: false };
    }

    // BigCommerce retries deliveries; `hash` identifies one.
    const deliveryId = payload.hash ?? `${scope}:${productId}:${payload.created_at ?? ""}`;
    if (this.bcReplay.isReplay(deliveryId)) {
      return { verified: true, scope, productId, shouldTrigger: false, skipReason: "replay" };
    }
    this.bcReplay.remember(deliveryId);

    const allowedScopes = options.scopes ?? ["store/product/created"];
    if (!allowedScopes.includes(scope)) {
      return {
        verified: true,
        scope,
        productId,
        shouldTrigger: false,
        skipReason: `scope ${scope} is not configured to trigger`,
      };
    }
    if (!options.autoGenerateEnabled) {
      return {
        verified: true,
        scope,
        productId,
        shouldTrigger: false,
        skipReason: "auto-generation is disabled",
      };
    }

    // Debounce: a product save often fires several updated events.
    const last = this.lastTrigger.get(productId);
    if (last !== undefined && this.now() - last < this.debounceMs) {
      return {
        verified: true,
        scope,
        productId,
        shouldTrigger: false,
        skipReason: "debounced",
      };
    }
    this.lastTrigger.set(productId, this.now());
    this.pruneDebounce();

    return { verified: true, scope, productId, shouldTrigger: true };
  }

  private pruneDebounce(): void {
    if (this.lastTrigger.size < 5000) return;
    const cutoff = this.now() - this.debounceMs;
    for (const [productId, at] of this.lastTrigger) {
      if (at < cutoff) this.lastTrigger.delete(productId);
    }
  }

  /** Job kind an auto-generation trigger should submit. */
  static autoGenerateKind(setting: string | undefined): JobKind {
    switch (setting) {
      case "image_generate":
      case "bg_remove":
      case "description":
      case "alt_text":
      case "complete_listing":
        return setting;
      default:
        return "description";
    }
  }

  /** Diagnostics for the health endpoint. */
  stats(): Record<string, unknown> {
    return {
      bridge_secret_configured: Boolean(this.callbackSecret),
      bc_secret_configured: Boolean(this.bcHookSecret),
      bridge_replay_cache: this.bridgeReplay.size,
      bc_replay_cache: this.bcReplay.size,
      debounce_tracked: this.lastTrigger.size,
      debounce_ms: this.debounceMs,
      timestamp_tolerance_ms: this.timestampToleranceMs,
    };
  }
}
