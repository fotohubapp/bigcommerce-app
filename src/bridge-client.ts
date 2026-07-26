/**
 * FOTOhub commerce-bridge REST client.
 *
 * Base: https://apis.fotohub.app/v1/commerce
 * Auth: Bearer fh_live_* / fh_test_*
 *
 * Standalone implementation of the frozen bridge contract (shares its shape
 * with the Shopify integration but has no cross-package dependency).
 *
 * Contract surface:
 *   POST   /connections              GET /connections    DELETE /connections/{id}
 *   POST   /jobs                     GET /jobs/{id}      GET /jobs/{id}/items
 *   POST   /jobs/{id}/retry-failed   POST /jobs/{id}/cancel
 *   GET    /presets                  POST /estimate
 *   GET    /v1/billing/balance       (api-server root)
 */

import { createHash, createHmac, timingSafeEqual } from "crypto";
import {
  BillingBalance,
  Connection,
  CreateConnectionRequest,
  CreateJobRequest,
  CreateJobResponse,
  EstimateRequest,
  EstimateResponse,
  FetchLike,
  FotoHubBridgeError,
  InsufficientCreditsError,
  JobItem,
  JobItemsQuery,
  JobKind,
  JobOptions,
  JobState,
  Preset,
  PresetQuery,
  WebhookPayload,
} from "./types";

const DEFAULT_API_ROOT = "https://apis.fotohub.app";
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 60_000;
/** Bridge accepts at most this many items per job. */
export const MAX_ITEMS_PER_JOB = 500;

export interface BridgeClientConfig {
  /** FOTOhub API key (fh_live_* or fh_test_*). */
  apiKey: string;
  /** Override the API root (testing). Default: https://apis.fotohub.app */
  apiRoot?: string;
  /** Retries on 429/5xx/network errors. Default: 3 */
  maxRetries?: number;
  /** Per-request timeout. Default: 60000 */
  timeoutMs?: number;
  /** Injectable fetch (tests). */
  fetchImpl?: FetchLike;
  /** Injectable sleep (tests). */
  sleepImpl?: (ms: number) => Promise<void>;
  logger?: (level: "debug" | "warn" | "error", message: string, meta?: unknown) => void;
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Deterministic idempotency key. The same (connection, kind, model, preset,
 * options, item set) always produces the same key, so a retried submit after a
 * dropped response cannot double-charge credits.
 */
export function stableIdempotencyKey(input: {
  connectionId: string;
  kind: JobKind;
  model?: string;
  presetSlug?: string;
  options?: JobOptions;
  externalIds: string[];
  /** Optional discriminator (e.g. schedule run timestamp) when repeats are legitimate. */
  salt?: string;
}): string {
  const canonical = JSON.stringify({
    c: input.connectionId,
    k: input.kind,
    m: input.model ?? null,
    p: input.presetSlug ?? null,
    o: canonicalize(input.options ?? {}),
    i: [...input.externalIds].sort(),
    s: input.salt ?? null,
  });
  return `bc_${createHash("sha256").update(canonical).digest("hex").slice(0, 40)}`;
}

/** Stable key ordering so semantically equal option objects hash the same. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return entries.map(([k, v]) => [k, canonicalize(v)]);
  }
  return value;
}

export class CommerceBridgeClient {
  private readonly apiRoot: string;
  private readonly apiKey: string;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly logger: BridgeClientConfig["logger"];

  constructor(config: BridgeClientConfig) {
    if (!config.apiKey) throw new Error("apiKey is required");
    this.apiKey = config.apiKey;
    this.apiRoot = (config.apiRoot ?? DEFAULT_API_ROOT).replace(/\/+$/, "");
    this.maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = config.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    this.sleep = config.sleepImpl ?? defaultSleep;
    this.logger = config.logger;
  }

  private get bridgeBase(): string {
    return `${this.apiRoot}/v1/commerce`;
  }

  /** Masked key for logs/UI. Never returns enough to authenticate. */
  get keyHint(): string {
    return this.apiKey.length > 12
      ? `${this.apiKey.slice(0, 8)}…${this.apiKey.slice(-4)}`
      : "…";
  }

  private async request<T>(
    method: string,
    path: string,
    options: {
      query?: Record<string, string | number | undefined>;
      body?: unknown;
      /** Path is absolute under the API root, not under /v1/commerce. */
      root?: boolean;
      /** Extra request headers (e.g. Idempotency-Key). */
      headers?: Record<string, string>;
      /** Retry even for non-idempotent verbs (only for safe endpoints). */
      retry?: boolean;
    } = {}
  ): Promise<T> {
    const base = options.root ? this.apiRoot : this.bridgeBase;
    const url = new URL(`${base}${path}`);
    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined && value !== "") url.searchParams.set(key, String(value));
      }
    }
    const retryable = options.retry ?? method === "GET";
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;

    let attempt = 0;
    for (;;) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      let response: Awaited<ReturnType<FetchLike>>;
      try {
        response = await this.fetchImpl(url.toString(), {
          method,
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Type": "application/json",
            Accept: "application/json",
            "User-Agent": "fotohub-bigcommerce/1.1",
            ...(options.headers ?? {}),
          },
          body: payload,
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        // POST /jobs carries an idempotency key, so retrying it is safe.
        if (retryable && attempt < this.maxRetries) {
          attempt += 1;
          this.log("warn", `retrying ${method} ${path}`, { attempt });
          await this.sleep(jitter(attempt));
          continue;
        }
        const aborted = (err as { name?: string }).name === "AbortError";
        throw new FotoHubBridgeError(
          aborted
            ? `commerce-bridge ${method} ${path} timed out after ${this.timeoutMs}ms`
            : `commerce-bridge ${method} ${path} network error: ${
                err instanceof Error ? err.message : String(err)
              }`,
          aborted ? 408 : 0
        );
      }
      clearTimeout(timer);

      if (
        (response.status === 429 || response.status >= 500) &&
        retryable &&
        attempt < this.maxRetries
      ) {
        attempt += 1;
        const retryAfter = Number(response.headers.get("Retry-After") ?? "");
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : jitter(attempt);
        this.log("warn", `retrying ${method} ${path} after ${response.status}`, {
          attempt,
          waitMs,
        });
        await this.sleep(waitMs);
        continue;
      }

      const text = await response.text();
      let body: unknown = text;
      try {
        body = text ? JSON.parse(text) : undefined;
      } catch {
        /* leave raw text */
      }

      if (!response.ok) {
        if (response.status === 402) {
          const b = body as
            | { required_credits?: number; available_credits?: number }
            | undefined;
          throw new InsufficientCreditsError(
            b?.required_credits ?? 0,
            b?.available_credits ?? 0,
            body
          );
        }
        throw new FotoHubBridgeError(
          `commerce-bridge ${method} ${path} failed with ${response.status}${
            describeDetail(body) ? `: ${describeDetail(body)}` : ""
          }`,
          response.status,
          body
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
  /* Connections                                                       */
  /* ---------------------------------------------------------------- */

  async createConnection(req: CreateConnectionRequest): Promise<Connection> {
    const res = await this.request<Connection | { connection: Connection }>(
      "POST",
      "/connections",
      { body: req }
    );
    return "connection" in (res as object)
      ? (res as { connection: Connection }).connection
      : (res as Connection);
  }

  async listConnections(): Promise<Connection[]> {
    const res = await this.request<Connection[] | { connections: Connection[] }>(
      "GET",
      "/connections"
    );
    return Array.isArray(res) ? res : (res.connections ?? []);
  }

  async getConnection(connectionId: string): Promise<Connection | null> {
    const all = await this.listConnections();
    return all.find((c) => c.id === connectionId) ?? null;
  }

  async deleteConnection(connectionId: string): Promise<void> {
    await this.request<void>("DELETE", `/connections/${encodeURIComponent(connectionId)}`);
  }

  /**
   * Connection health: does the key work, is the connection still registered,
   * and is it active. Never throws — the UI renders the diagnosis.
   */
  async connectionHealth(connectionId: string | undefined): Promise<{
    ok: boolean;
    key_valid: boolean;
    connection_found: boolean;
    connection_status?: string;
    available_credits?: number;
    error?: string;
  }> {
    let keyValid = false;
    let credits: number | undefined;
    try {
      const balance = await this.getBalance();
      keyValid = true;
      credits = balance.available_credits;
    } catch (err) {
      return {
        ok: false,
        key_valid: false,
        connection_found: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    if (!connectionId) {
      return {
        ok: false,
        key_valid: keyValid,
        connection_found: false,
        available_credits: credits,
        error: "no connection registered",
      };
    }
    try {
      const connection = await this.getConnection(connectionId);
      if (!connection) {
        return {
          ok: false,
          key_valid: true,
          connection_found: false,
          available_credits: credits,
          error: "connection id not found on the bridge — reconnect",
        };
      }
      const active = connection.status === "active" || connection.status === "connected";
      return {
        ok: active,
        key_valid: true,
        connection_found: true,
        connection_status: connection.status,
        available_credits: credits,
        ...(active ? {} : { error: `connection status is "${connection.status}"` }),
      };
    } catch (err) {
      return {
        ok: false,
        key_valid: true,
        connection_found: false,
        available_credits: credits,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /* ---------------------------------------------------------------- */
  /* Jobs                                                              */
  /* ---------------------------------------------------------------- */

  /**
   * Submit a job. The idempotency key is sent both in the body (per contract)
   * and as an Idempotency-Key header, so a retry after a dropped response is
   * de-duplicated server-side either way.
   */
  async createJob(req: CreateJobRequest): Promise<CreateJobResponse> {
    if (!req.items || req.items.length === 0) {
      throw new FotoHubBridgeError("createJob requires at least one item", 400);
    }
    if (req.items.length > MAX_ITEMS_PER_JOB) {
      throw new FotoHubBridgeError(
        `createJob accepts at most ${MAX_ITEMS_PER_JOB} items (got ${req.items.length}); chunk the batch`,
        400
      );
    }
    const key =
      req.idempotency_key ??
      stableIdempotencyKey({
        connectionId: req.connection_id,
        kind: req.kind,
        model: req.model,
        presetSlug: req.preset_slug,
        options: req.options,
        externalIds: req.items.map((i) => i.external_id),
      });
    return this.request<CreateJobResponse>("POST", "/jobs", {
      body: { ...req, idempotency_key: key },
      headers: { "Idempotency-Key": key },
      // Safe to retry: the idempotency key collapses duplicates.
      retry: true,
    });
  }

  async getJob(jobId: string): Promise<JobState> {
    const res = await this.request<JobState | { job: JobState }>(
      "GET",
      `/jobs/${encodeURIComponent(jobId)}`
    );
    return "job" in (res as object) ? (res as { job: JobState }).job : (res as JobState);
  }

  /** Fetch several job states concurrently, tolerating individual failures. */
  async getJobs(jobIds: string[]): Promise<Array<JobState | null>> {
    return Promise.all(jobIds.map((id) => this.getJob(id).catch(() => null)));
  }

  async getJobItems(jobId: string, query: JobItemsQuery = {}): Promise<JobItem[]> {
    const res = await this.request<{ items?: JobItem[] } | JobItem[]>(
      "GET",
      `/jobs/${encodeURIComponent(jobId)}/items`,
      {
        query: {
          status: query.status,
          limit: query.limit,
          offset: query.offset,
        },
      }
    );
    if (Array.isArray(res)) return res;
    return res.items ?? [];
  }

  /** Fetch every item, paging through the collection. */
  async getAllJobItems(
    jobId: string,
    pageSize = 100,
    filter?: JobItemsQuery["status"]
  ): Promise<JobItem[]> {
    const all: JobItem[] = [];
    let offset = 0;
    for (let guard = 0; guard < 500; guard += 1) {
      const page = await this.getJobItems(jobId, {
        limit: pageSize,
        offset,
        ...(filter ? { status: filter } : {}),
      });
      all.push(...page);
      if (page.length < pageSize) break;
      offset += pageSize;
    }
    return all;
  }

  /** Async iterator over job items (memory-friendly for 500-item jobs). */
  async *iterateJobItems(
    jobId: string,
    query: JobItemsQuery = {}
  ): AsyncGenerator<JobItem, void, void> {
    const pageSize = query.limit ?? 100;
    let offset = query.offset ?? 0;
    for (let guard = 0; guard < 500; guard += 1) {
      const page = await this.getJobItems(jobId, { ...query, limit: pageSize, offset });
      for (const item of page) yield item;
      if (page.length < pageSize) return;
      offset += pageSize;
    }
  }

  async retryFailed(jobId: string): Promise<{ requeued: number }> {
    const res = await this.request<{ requeued?: number } | undefined>(
      "POST",
      `/jobs/${encodeURIComponent(jobId)}/retry-failed`
    );
    return { requeued: res?.requeued ?? 0 };
  }

  async cancelJob(jobId: string): Promise<void> {
    await this.request<void>("POST", `/jobs/${encodeURIComponent(jobId)}/cancel`);
  }

  /** Poll until the job reaches a terminal state. */
  async waitForJob(
    jobId: string,
    options: {
      intervalMs?: number;
      timeoutMs?: number;
      onState?: (state: JobState) => void;
      signal?: { aborted: boolean };
    } = {}
  ): Promise<JobState> {
    const intervalMs = options.intervalMs ?? 3000;
    const deadline = Date.now() + (options.timeoutMs ?? 60 * 60 * 1000);
    const terminal = new Set([
      "completed",
      "completed_with_errors",
      "failed",
      "cancelled",
    ]);
    for (;;) {
      const state = await this.getJob(jobId);
      options.onState?.(state);
      if (terminal.has(state.status)) return state;
      if (options.signal?.aborted) return state;
      if (Date.now() > deadline) {
        throw new FotoHubBridgeError(`Job ${jobId} did not finish in time`, 408);
      }
      await this.sleep(intervalMs);
    }
  }

  /* ---------------------------------------------------------------- */
  /* Presets & estimates                                               */
  /* ---------------------------------------------------------------- */

  async getPresets(query: PresetQuery = {}): Promise<Preset[]> {
    const res = await this.request<{ presets?: Preset[] } | Preset[]>("GET", "/presets", {
      query: {
        category: query.category,
        vertical: query.vertical,
        platform: query.platform,
      },
    });
    if (Array.isArray(res)) return res;
    return res.presets ?? [];
  }

  /** Presets grouped by category, bundles first (the gallery's shape). */
  async getPresetsByCategory(
    query: PresetQuery = {}
  ): Promise<Record<string, Preset[]>> {
    const presets = await this.getPresets(query);
    const grouped: Record<string, Preset[]> = {};
    for (const preset of presets) {
      const bucket = grouped[preset.category] ?? (grouped[preset.category] = []);
      bucket.push(preset);
    }
    for (const list of Object.values(grouped)) {
      list.sort((a, b) => a.name.localeCompare(b.name));
    }
    return grouped;
  }

  async estimate(req: EstimateRequest): Promise<EstimateResponse> {
    if (req.num_items <= 0) {
      throw new FotoHubBridgeError("estimate requires num_items > 0", 400);
    }
    return this.request<EstimateResponse>("POST", "/estimate", {
      body: req,
      retry: true,
    });
  }

  /* ---------------------------------------------------------------- */
  /* Health & billing (api-server root endpoints)                      */
  /* ---------------------------------------------------------------- */

  async health(): Promise<{ ok: boolean; detail?: unknown; latencyMs?: number }> {
    const started = Date.now();
    try {
      const res = await this.request<unknown>("GET", "/health");
      return { ok: true, detail: res, latencyMs: Date.now() - started };
    } catch (err) {
      return {
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
        latencyMs: Date.now() - started,
      };
    }
  }

  /** GET /v1/billing/balance — also serves as the API-key validation call. */
  async getBalance(): Promise<BillingBalance> {
    return this.request<BillingBalance>("GET", "/v1/billing/balance", { root: true });
  }

  /* ---------------------------------------------------------------- */
  /* Webhook signature verification                                    */
  /* ---------------------------------------------------------------- */

  /**
   * Verify X-FotoHub-Signature (HMAC-SHA256 of the raw request body, keyed
   * with the connection's callback_secret). Accepts hex or base64 digests and
   * the "sha256=" prefix. Constant-time compare on equal-length buffers only.
   */
  static verifyWebhookSignature(
    rawBody: string | Buffer,
    signatureHeader: string | undefined,
    callbackSecret: string
  ): boolean {
    if (!signatureHeader || !callbackSecret) return false;
    const provided = signatureHeader.trim().replace(/^sha256=/i, "");
    if (provided.length === 0) return false;

    const digest = createHmac("sha256", callbackSecret).update(rawBody).digest();
    // hex is compared case-insensitively; base64 is case-sensitive.
    const candidates: Array<[expected: string, actual: string]> = [
      [digest.toString("hex"), provided.toLowerCase()],
      [digest.toString("base64"), provided],
    ];

    for (const [expected, actual] of candidates) {
      const a = Buffer.from(expected, "utf8");
      const b = Buffer.from(actual, "utf8");
      // timingSafeEqual throws on length mismatch, so the length is checked
      // first — that leaks only the digest encoding, never the secret.
      if (a.length === b.length && timingSafeEqual(a, b)) return true;
    }
    return false;
  }

  /** Parse + verify a webhook. Returns null when the signature is invalid. */
  static parseWebhook(
    rawBody: string | Buffer,
    signatureHeader: string | undefined,
    callbackSecret: string
  ): WebhookPayload | null {
    if (
      !CommerceBridgeClient.verifyWebhookSignature(
        rawBody,
        signatureHeader,
        callbackSecret
      )
    ) {
      return null;
    }
    const text = typeof rawBody === "string" ? rawBody : rawBody.toString("utf8");
    try {
      return JSON.parse(text) as WebhookPayload;
    } catch {
      return null;
    }
  }
}

function jitter(attempt: number, base = 600, cap = 20_000): number {
  const exp = Math.min(cap, base * 2 ** Math.max(0, attempt - 1));
  return Math.floor(exp / 2 + Math.random() * (exp / 2));
}

function describeDetail(body: unknown): string | undefined {
  if (!body) return undefined;
  if (typeof body === "string") return body.slice(0, 200);
  if (typeof body === "object") {
    const rec = body as Record<string, unknown>;
    for (const key of ["detail", "error", "message", "title"]) {
      const value = rec[key];
      if (typeof value === "string") return value.slice(0, 200);
    }
  }
  return undefined;
}
