/**
 * HTTP plumbing for the admin server: routing, body limits, per-IP rate
 * limiting, CSRF, security headers, request-id correlation and log redaction.
 *
 * Kept separate from server.ts so every piece is unit-testable without opening
 * a socket.
 */

import { randomUUID, timingSafeEqual } from "crypto";
import type { IncomingMessage, ServerResponse } from "http";

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
    public readonly extra?: Record<string, unknown>
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export const badRequest = (message: string, code = "bad_request"): HttpError =>
  new HttpError(400, message, code);
export const unauthorized = (message: string, code = "unauthorized"): HttpError =>
  new HttpError(401, message, code);
export const notFound = (message = "not found", code = "not_found"): HttpError =>
  new HttpError(404, message, code);
export const conflict = (message: string, code = "conflict"): HttpError =>
  new HttpError(409, message, code);

/* ------------------------------------------------------------------ */
/* Secret redaction                                                    */
/* ------------------------------------------------------------------ */

/**
 * Redact anything that looks like a credential before it reaches a log sink:
 * FOTOhub keys, BigCommerce tokens, bearer headers, hex secrets and the values
 * of well-known secret-shaped JSON keys.
 */
export function redact(input: unknown, depth = 0): unknown {
  if (depth > 6) return "[deep]";
  if (typeof input === "string") return redactString(input);
  if (Array.isArray(input)) return input.map((v) => redact(v, depth + 1));
  if (input && typeof input === "object") {
    if (input instanceof Error) return redactString(input.message);
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      out[key] = SECRET_KEY_RE.test(key) ? maskValue(value) : redact(value, depth + 1);
    }
    return out;
  }
  return input;
}

const SECRET_KEY_RE =
  /(api[_-]?key|token|secret|password|passwd|authorization|access[_-]?token|signature|csrf)/i;

function maskValue(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) return "[redacted]";
  return value.length > 12 ? `${value.slice(0, 4)}…[redacted]` : "[redacted]";
}

export function redactString(text: string): string {
  return text
    .replace(/\bfh_(?:live|test)_[A-Za-z0-9_-]{6,}/g, (m) => `${m.slice(0, 11)}…[redacted]`)
    .replace(/\b(Bearer|X-Auth-Token:?)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]")
    .replace(/\b[a-f0-9]{40,}\b/gi, "[redacted-hex]")
    .replace(/([?&](?:token|key|signature|sig|secret)=)[^&\s]+/gi, "$1[redacted]");
}

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  (level: LogLevel, message: string, meta?: unknown): void;
}

/** JSON line logger that redacts every message and meta payload. */
export function createLogger(
  sink: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  minLevel: LogLevel = "info"
): Logger {
  const order: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
  return (level, message, meta) => {
    if (order[level] < order[minLevel]) return;
    const payload: Record<string, unknown> = {
      t: new Date().toISOString(),
      level,
      msg: redactString(message),
    };
    if (meta !== undefined) payload["meta"] = redact(meta);
    try {
      sink(JSON.stringify(payload));
    } catch {
      sink(`{"level":"${level}","msg":"unserialisable log payload"}`);
    }
  };
}

/* ------------------------------------------------------------------ */
/* Rate limiting                                                       */
/* ------------------------------------------------------------------ */

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
  limit: number;
}

/**
 * Fixed-window per-key counter. Bounded memory: keys are swept whenever the
 * map grows past `maxKeys`, so a spray of spoofed X-Forwarded-For values
 * cannot grow it without limit.
 */
export class RateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = () => Date.now(),
    private readonly maxKeys = 10_000
  ) {}

  check(key: string): RateLimitDecision {
    const at = this.now();
    const entry = this.hits.get(key);
    if (!entry || entry.resetAt <= at) {
      this.hits.set(key, { count: 1, resetAt: at + this.windowMs });
      this.sweep(at);
      return {
        allowed: true,
        remaining: this.limit - 1,
        retryAfterMs: 0,
        limit: this.limit,
      };
    }
    entry.count += 1;
    if (entry.count > this.limit) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterMs: Math.max(0, entry.resetAt - at),
        limit: this.limit,
      };
    }
    return {
      allowed: true,
      remaining: this.limit - entry.count,
      retryAfterMs: 0,
      limit: this.limit,
    };
  }

  private sweep(at: number): void {
    if (this.hits.size <= this.maxKeys) return;
    for (const [key, entry] of this.hits) {
      if (entry.resetAt <= at) this.hits.delete(key);
    }
    // Still oversized (all windows live): drop the oldest insertions.
    if (this.hits.size > this.maxKeys) {
      const drop = this.hits.size - this.maxKeys;
      let removed = 0;
      for (const key of this.hits.keys()) {
        this.hits.delete(key);
        removed += 1;
        if (removed >= drop) break;
      }
    }
  }

  get size(): number {
    return this.hits.size;
  }

  reset(): void {
    this.hits.clear();
  }
}

/**
 * Client key for rate limiting. Only trusts X-Forwarded-For when the app is
 * explicitly told it runs behind a proxy — otherwise the header is spoofable
 * and would let a caller dodge the limit.
 */
export function clientKey(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const raw = req.headers["x-forwarded-for"];
    const first = Array.isArray(raw) ? raw[0] : raw;
    const ip = first?.split(",")[0]?.trim();
    if (ip) return ip;
  }
  return req.socket.remoteAddress ?? "unknown";
}

/* ------------------------------------------------------------------ */
/* CSRF                                                                */
/* ------------------------------------------------------------------ */

/** Constant-time compare that never throws on a length mismatch. */
export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export interface CsrfCheckInput {
  method: string;
  headers: Record<string, string | string[] | undefined>;
  /** The token the server issued to the SPA. */
  expectedToken: string;
  /** Hostnames allowed as Origin/Referer. */
  allowedHosts: readonly string[];
}

export interface CsrfResult {
  ok: boolean;
  reason?: "missing_token" | "bad_token" | "bad_origin";
}

/**
 * Double-submit CSRF check for browser-originated mutations.
 *
 * A cross-site attacker can make the browser POST but cannot read the token
 * from our JSON response, so requiring the header defeats the forged submit.
 * The Origin/Referer host is verified as a second gate.
 */
export function checkCsrf(input: CsrfCheckInput): CsrfResult {
  const header = pickHeader(input.headers, "x-csrf-token");
  if (!header) return { ok: false, reason: "missing_token" };
  if (!safeEqual(header, input.expectedToken)) return { ok: false, reason: "bad_token" };

  const origin = pickHeader(input.headers, "origin") ?? pickHeader(input.headers, "referer");
  if (origin) {
    let host: string;
    try {
      host = new URL(origin).hostname.toLowerCase();
    } catch {
      return { ok: false, reason: "bad_origin" };
    }
    if (!input.allowedHosts.some((allowed) => allowed.toLowerCase() === host)) {
      return { ok: false, reason: "bad_origin" };
    }
  }
  return { ok: true };
}

export function pickHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string
): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(value)) return value[0];
  return value;
}

/* ------------------------------------------------------------------ */
/* Body reading with a hard limit                                      */
/* ------------------------------------------------------------------ */

export class PayloadTooLargeError extends HttpError {
  constructor(limit: number) {
    super(413, `Request body exceeds the ${limit}-byte limit`, "payload_too_large");
  }
}

/**
 * Read a request body, aborting as soon as the limit is exceeded so a large
 * upload cannot be buffered into memory.
 */
export function readBodyLimited(
  req: IncomingMessage,
  limitBytes: number
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] ?? "");
    if (Number.isFinite(declared) && declared > limitBytes) {
      reject(new PayloadTooLargeError(limitBytes));
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      req.removeAllListeners("data");
      req.removeAllListeners("end");
      reject(err);
    };
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > limitBytes) {
        fail(new PayloadTooLargeError(limitBytes));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (err) => fail(err instanceof Error ? err : new Error(String(err))));
    req.on("aborted", () => fail(new HttpError(400, "request aborted", "aborted")));
  });
}

/* ------------------------------------------------------------------ */
/* Responses                                                           */
/* ------------------------------------------------------------------ */

/** Locked-down headers for a same-origin JSON admin app with no CDN. */
export const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "SAMEORIGIN",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https://static.fotohub.app https://cdn11.bigcommerce.com https://cdn.fotohub.app",
    "connect-src 'self'",
    "font-src 'self' data:",
    "frame-ancestors 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
  ].join("; "),
};

export function applySecurityHeaders(res: ServerResponse): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!res.headersSent) res.setHeader(name, value);
  }
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): void {
  if (res.writableEnded) return;
  let payload: string;
  try {
    payload = JSON.stringify(body ?? null);
  } catch {
    payload = JSON.stringify({ error: "unserialisable_response" });
    status = 500;
  }
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(payload);
}

export function newRequestId(): string {
  return randomUUID().replace(/-/g, "").slice(0, 16);
}

/* ------------------------------------------------------------------ */
/* Router                                                              */
/* ------------------------------------------------------------------ */

export interface RequestContext {
  req: IncomingMessage;
  res: ServerResponse;
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
  /** Raw bytes — only populated for routes declared `raw: true`. */
  raw: Buffer;
  requestId: string;
  log: Logger;
}

export type RouteHandler = (ctx: RequestContext) => Promise<unknown> | unknown;

export interface RouteOptions {
  /** Skip CSRF + rate limiting (webhooks authenticate with their own HMAC). */
  public?: boolean;
  /** Hand the handler the raw body instead of parsed JSON. */
  raw?: boolean;
  /** Per-route body limit override. */
  bodyLimit?: number;
  /** Per-route rate limit override (requests per window). */
  rateLimit?: number;
}

export interface Route extends RouteOptions {
  method: string;
  path: string;
  pattern: RegExp;
  paramNames: string[];
  handler: RouteHandler;
}

export class Router {
  readonly routes: Route[] = [];

  add(
    method: string,
    path: string,
    handler: RouteHandler,
    options: RouteOptions = {}
  ): void {
    const paramNames: string[] = [];
    const pattern = new RegExp(
      `^${path
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        .replace(/:([A-Za-z0-9_]+)/g, (_m, name: string) => {
          paramNames.push(name);
          return "([^/]+)";
        })}/?$`
    );
    this.routes.push({ method, path, pattern, paramNames, handler, ...options });
  }

  get(path: string, handler: RouteHandler, options: RouteOptions = {}): void {
    this.add("GET", path, handler, options);
  }

  post(path: string, handler: RouteHandler, options: RouteOptions = {}): void {
    this.add("POST", path, handler, options);
  }

  put(path: string, handler: RouteHandler, options: RouteOptions = {}): void {
    this.add("PUT", path, handler, options);
  }

  delete(path: string, handler: RouteHandler, options: RouteOptions = {}): void {
    this.add("DELETE", path, handler, options);
  }

  /** Resolve a method+path to a route and its extracted params. */
  match(
    method: string,
    urlPath: string
  ): { route: Route; params: Record<string, string> } | { methodMismatch: true } | null {
    let pathMatched = false;
    for (const route of this.routes) {
      const match = route.pattern.exec(urlPath);
      if (!match) continue;
      pathMatched = true;
      if (route.method !== method) continue;
      const params: Record<string, string> = {};
      route.paramNames.forEach((name, i) => {
        try {
          params[name] = decodeURIComponent(match[i + 1] ?? "");
        } catch {
          params[name] = match[i + 1] ?? "";
        }
      });
      return { route, params };
    }
    return pathMatched ? { methodMismatch: true } : null;
  }
}

/* ------------------------------------------------------------------ */
/* Query parsing helpers                                               */
/* ------------------------------------------------------------------ */

export function intParam(
  query: URLSearchParams,
  name: string,
  fallback: number,
  min: number,
  max: number
): number {
  const raw = query.get(name);
  if (raw === null || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function numberParam(query: URLSearchParams, name: string): number | undefined {
  const raw = query.get(name);
  if (raw === null || raw === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

export function boolParam(query: URLSearchParams, name: string): boolean | undefined {
  const raw = query.get(name);
  if (raw === null || raw === "") return undefined;
  return raw === "1" || raw.toLowerCase() === "true";
}

export function idListParam(query: URLSearchParams, name: string): number[] | undefined {
  const raw = query.get(name);
  if (!raw) return undefined;
  const ids = raw
    .split(",")
    .map((part) => Number(part.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  return ids.length > 0 ? ids : undefined;
}

/** Narrow an untrusted body to a record without throwing. */
export function asRecord(body: unknown): Record<string, unknown> {
  return body && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}

export function requireString(
  body: Record<string, unknown>,
  key: string,
  maxLength = 500
): string {
  const value = body[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw badRequest(`${key} is required`);
  }
  if (value.length > maxLength) {
    throw badRequest(`${key} must be at most ${maxLength} characters`);
  }
  return value.trim();
}

export function optionalString(
  body: Record<string, unknown>,
  key: string,
  maxLength = 500
): string | undefined {
  const value = body[key];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw badRequest(`${key} must be a string`);
  if (value.length > maxLength) {
    throw badRequest(`${key} must be at most ${maxLength} characters`);
  }
  return value.trim();
}

export function requireIdList(
  body: Record<string, unknown>,
  key: string,
  max = 5000
): number[] {
  const value = body[key];
  if (!Array.isArray(value) || value.length === 0) {
    throw badRequest(`${key} must be a non-empty array`);
  }
  if (value.length > max) throw badRequest(`${key} accepts at most ${max} entries`);
  const ids = value.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (ids.length === 0) throw badRequest(`${key} contains no valid ids`);
  return [...new Set(ids)];
}
