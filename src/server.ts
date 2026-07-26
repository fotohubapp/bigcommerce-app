/**
 * Admin server for the BigCommerce integration.
 *
 * Zero-dependency Node HTTP server. It serves the SPA in public/ and the JSON
 * API in routes.ts, plus the two webhook receivers.
 *
 * Security posture (see http.ts for the primitives):
 *  - binds to 127.0.0.1 by default (a reverse proxy terminates TLS),
 *  - hard body limits, enforced while streaming, not after buffering,
 *  - per-IP fixed-window rate limiting on every mutation,
 *  - double-submit CSRF on browser-originated mutations, with Origin/Referer
 *    host verification,
 *  - strict security headers incl. a CSP with no inline script,
 *  - a request id on every response, echoed into every log line,
 *  - credential redaction in the log sink,
 *  - graceful shutdown that drains in-flight requests.
 *
 * Env:
 *   PORT                    default 8807
 *   HOST                    default 127.0.0.1
 *   BC_STORE_HASH           BigCommerce store hash
 *   BC_ACCESS_TOKEN         BigCommerce store API account token
 *   FOTOHUB_API_KEY         fh_live_* / fh_test_* key
 *   FOTOHUB_CONFIG_SECRET   passphrase encrypting the local config
 *   PUBLIC_URL              externally reachable https base URL (webhooks)
 *   TRUST_PROXY             "1" when behind a reverse proxy (X-Forwarded-For)
 *   ALLOWED_HOSTS           comma-separated extra hostnames for CSRF/Origin
 *   LOG_LEVEL               debug|info|warn|error (default info)
 *   SCHEDULER_ENABLED       "1" to run the in-process schedule ticker
 *   FOTOHUB_IMAGE_HOSTS     extra hosts allowed as write-back image sources
 *
 * Values entered through the connection wizard are stored encrypted and take
 * precedence over env values.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "http";
import { readFileSync, existsSync, statSync } from "fs";
import { extname, join, normalize, resolve, sep } from "path";
import { AppContext } from "./app-context";
import {
  applySecurityHeaders,
  checkCsrf,
  clientKey,
  createLogger,
  HttpError,
  newRequestId,
  PayloadTooLargeError,
  RateLimiter,
  readBodyLimited,
  Router,
  sendJson,
  type LogLevel,
  type Logger,
  type RequestContext,
} from "./http";
import { registerRoutes } from "./routes";
import { registerWebhookRoutes } from "./webhook-routes";
import { InsufficientCreditsError, FotoHubBridgeError } from "./types";
import { BigCommerceApiError } from "./types";

export const VERSION = "1.2.0";

/** Default JSON body limit. Webhooks and bulk lists override per route. */
const DEFAULT_BODY_LIMIT = 256 * 1024;
/** Mutations allowed per IP per window. */
const MUTATION_RATE_LIMIT = 60;
const RATE_LIMIT_WINDOW_MS = 60_000;
/** Read requests are cheap but still bounded. */
const READ_RATE_LIMIT = 600;
/** Grace period for in-flight requests during shutdown. */
const SHUTDOWN_GRACE_MS = 10_000;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

export interface CreateAppOptions {
  ctx?: AppContext;
  log?: Logger;
  publicDir?: string;
  trustProxy?: boolean;
  allowedHosts?: string[];
  env?: Record<string, string | undefined>;
}

export interface App {
  server: Server;
  ctx: AppContext;
  router: Router;
  log: Logger;
  /** Handle one request — exposed so tests can drive it without a socket. */
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  /** Stop accepting connections and drain in-flight work. */
  close: () => Promise<void>;
}

/* -------------------------------------------------------------------- */
/* Static file serving                                                   */
/* -------------------------------------------------------------------- */

function serveStatic(res: ServerResponse, urlPath: string, publicDir: string): boolean {
  // Decode first so "%2e%2e%2f" cannot smuggle a traversal past normalize().
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return false;
  }
  if (decoded.includes("\0")) return false;
  const rel = decoded === "/" || decoded === "" ? "/index.html" : decoded;
  const root = resolve(publicDir);
  const filePath = resolve(root, `.${normalize(rel)}`);
  // Must stay strictly inside the public dir.
  if (filePath !== root && !filePath.startsWith(root + sep)) return false;
  if (!existsSync(filePath)) return false;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return false;
    const data = readFileSync(filePath);
    const ext = extname(filePath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME[ext] ?? "application/octet-stream",
      "Content-Length": data.length,
      // The SPA shell must never be cached stale; hashed assets are immutable.
      "Cache-Control": ext === ".html" ? "no-store" : "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(data);
    return true;
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------- */
/* Error rendering                                                       */
/* -------------------------------------------------------------------- */

function renderError(
  res: ServerResponse,
  err: unknown,
  requestId: string,
  log: Logger
): void {
  const headers = { "X-Request-Id": requestId };

  if (err instanceof InsufficientCreditsError) {
    sendJson(
      res,
      402,
      {
        error: "insufficient_credits",
        message: `This batch needs ${err.requiredCredits} credits but only ${err.availableCredits} are available.`,
        required_credits: err.requiredCredits,
        available_credits: err.availableCredits,
        request_id: requestId,
      },
      headers
    );
    return;
  }

  if (err instanceof PayloadTooLargeError || err instanceof HttpError) {
    sendJson(
      res,
      err.status,
      {
        error: err.code ?? "error",
        message: err.message,
        ...(err.extra ?? {}),
        request_id: requestId,
      },
      headers
    );
    return;
  }

  if (err instanceof BigCommerceApiError) {
    // Surface BigCommerce's own status so the UI can distinguish a missing
    // OAuth scope (403) from a deleted product (404).
    const status = err.status >= 400 && err.status < 600 ? err.status : 502;
    sendJson(
      res,
      status,
      {
        error: "bigcommerce_error",
        message: err.message,
        ...(err.fieldErrors ? { field_errors: err.fieldErrors } : {}),
        request_id: requestId,
      },
      headers
    );
    return;
  }

  if (err instanceof FotoHubBridgeError) {
    const status = err.status >= 400 && err.status < 600 ? err.status : 502;
    sendJson(
      res,
      status,
      { error: "bridge_error", message: err.message, request_id: requestId },
      headers
    );
    return;
  }

  // Unknown failure: log the detail, return a generic message. Internal error
  // text can leak file paths and query fragments.
  log("error", "unhandled request error", {
    error: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error ? err.stack : undefined,
    requestId,
  });
  sendJson(
    res,
    500,
    { error: "internal_error", message: "Something went wrong.", request_id: requestId },
    headers
  );
}

/* -------------------------------------------------------------------- */
/* App factory                                                           */
/* -------------------------------------------------------------------- */

export function createApp(options: CreateAppOptions = {}): App {
  const env = options.env ?? process.env;
  const log =
    options.log ??
    createLogger(undefined, (env["LOG_LEVEL"] as LogLevel | undefined) ?? "info");
  const ctx = options.ctx ?? new AppContext({ log, ...(env ? { env } : {}) });
  const publicDir = options.publicDir ?? join(__dirname, "..", "public");
  const trustProxy = options.trustProxy ?? env["TRUST_PROXY"] === "1";

  // Hosts accepted as Origin/Referer on mutations.
  const allowedHosts = new Set<string>(["localhost", "127.0.0.1", "[::1]", "::1"]);
  for (const host of options.allowedHosts ?? []) allowedHosts.add(host.toLowerCase());
  for (const host of (env["ALLOWED_HOSTS"] ?? "").split(",")) {
    const trimmed = host.trim().toLowerCase();
    if (trimmed) allowedHosts.add(trimmed);
  }
  if (ctx.publicUrl) {
    try {
      allowedHosts.add(new URL(ctx.publicUrl).hostname.toLowerCase());
    } catch {
      log("warn", "PUBLIC_URL is not a valid URL; ignoring it for CSRF origins");
    }
  }

  const router = new Router();
  const startedAt = Date.now();
  registerRoutes(router, {
    ctx,
    csrfToken: () => ctx.config.csrfToken(),
    startedAt,
    version: VERSION,
  });
  registerWebhookRoutes(router, { ctx });

  const mutationLimiter = new RateLimiter(MUTATION_RATE_LIMIT, RATE_LIMIT_WINDOW_MS);
  const readLimiter = new RateLimiter(READ_RATE_LIMIT, RATE_LIMIT_WINDOW_MS);

  let inFlight = 0;
  let shuttingDown = false;

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const requestId = newRequestId();
    const method = req.method ?? "GET";
    const rawUrl = req.url ?? "/";
    const questionMark = rawUrl.indexOf("?");
    const urlPath = questionMark >= 0 ? rawUrl.slice(0, questionMark) : rawUrl;
    const query = new URLSearchParams(questionMark >= 0 ? rawUrl.slice(questionMark + 1) : "");

    inFlight += 1;
    applySecurityHeaders(res);
    res.setHeader("X-Request-Id", requestId);

    const requestLog: Logger = (level, message, meta) =>
      log(level, message, { ...(meta && typeof meta === "object" ? meta : { meta }), requestId });

    try {
      if (shuttingDown) {
        // Tell a load balancer to retry elsewhere rather than half-serving.
        sendJson(res, 503, { error: "shutting_down", request_id: requestId }, {
          Connection: "close",
        });
        return;
      }

      const matched = router.match(method, urlPath);

      if (matched === null) {
        // No route: fall through to the SPA/static assets.
        if ((method === "GET" || method === "HEAD") && serveStatic(res, urlPath, publicDir)) {
          return;
        }
        sendJson(res, 404, { error: "not_found", path: urlPath, request_id: requestId });
        return;
      }
      if ("methodMismatch" in matched) {
        sendJson(res, 405, { error: "method_not_allowed", request_id: requestId });
        return;
      }

      const { route, params } = matched;
      const isMutation = method !== "GET" && method !== "HEAD";
      const key = clientKey(req, trustProxy);

      // Rate limiting. Webhooks are `public` but still limited — a leaked
      // secret should not become an unbounded amplifier.
      const limiter = isMutation ? mutationLimiter : readLimiter;
      const perRoute = route.rateLimit;
      const decision = limiter.check(perRoute ? `${route.path}:${key}` : key);
      if (!decision.allowed) {
        sendJson(
          res,
          429,
          { error: "rate_limited", retry_after_ms: decision.retryAfterMs, request_id: requestId },
          { "Retry-After": String(Math.ceil(decision.retryAfterMs / 1000)) }
        );
        requestLog("warn", "rate limited", { path: urlPath, key: "[client]" });
        return;
      }

      // CSRF for browser mutations. Public routes carry their own HMAC.
      if (isMutation && !route.public) {
        const csrf = checkCsrf({
          method,
          headers: req.headers,
          expectedToken: ctx.config.csrfToken(),
          allowedHosts: [...allowedHosts],
        });
        if (!csrf.ok) {
          requestLog("warn", "csrf rejected", { path: urlPath, reason: csrf.reason });
          sendJson(res, 403, {
            error: "csrf_failed",
            message:
              csrf.reason === "bad_origin"
                ? "Request origin is not allowed."
                : "Missing or invalid CSRF token. Reload the page.",
            reason: csrf.reason,
            request_id: requestId,
          });
          return;
        }
      }

      // Body.
      let raw: Buffer = Buffer.alloc(0);
      let body: unknown;
      if (method === "POST" || method === "PUT" || method === "PATCH") {
        raw = await readBodyLimited(req, route.bodyLimit ?? DEFAULT_BODY_LIMIT);
        if (route.raw) {
          body = raw;
        } else if (raw.length > 0) {
          const contentType = String(req.headers["content-type"] ?? "");
          if (contentType && !/application\/json/i.test(contentType)) {
            throw new HttpError(
              415,
              "Content-Type must be application/json",
              "unsupported_media_type"
            );
          }
          try {
            body = JSON.parse(raw.toString("utf8"));
          } catch {
            throw new HttpError(400, "Request body is not valid JSON", "bad_json");
          }
        }
      } else {
        // Drain so keep-alive connections stay usable.
        req.resume();
      }

      const rc: RequestContext = {
        req,
        res,
        params,
        query,
        body,
        raw,
        requestId,
        log: requestLog,
      };
      const result = await route.handler(rc);
      if (!res.writableEnded) sendJson(res, 200, result ?? { ok: true });
    } catch (err) {
      renderError(res, err, requestId, requestLog);
    } finally {
      inFlight -= 1;
    }
  };

  const server = createServer((req, res) => {
    void handle(req, res);
  });
  // Slowloris mitigation: cap how long a client may take to send headers/body.
  server.headersTimeout = 20_000;
  server.requestTimeout = 60_000;
  server.keepAliveTimeout = 5_000;

  const close = async (): Promise<void> => {
    shuttingDown = true;
    ctx.stopScheduler();
    await new Promise<void>((resolveClose) => {
      const timer = setTimeout(() => resolveClose(), SHUTDOWN_GRACE_MS);
      timer.unref?.();
      server.close(() => {
        clearTimeout(timer);
        resolveClose();
      });
      // Nudge idle keep-alive sockets shut so close() can complete.
      server.closeIdleConnections?.();
    });
    // Give in-flight handlers a moment to finish writing.
    const deadline = Date.now() + SHUTDOWN_GRACE_MS;
    while (inFlight > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    log("info", "server closed", { inFlight });
  };

  return { server, ctx, router, log, handle, close };
}

/* -------------------------------------------------------------------- */
/* Entry point                                                           */
/* -------------------------------------------------------------------- */

function main(): void {
  const app = createApp();
  const port = Number(process.env["PORT"] ?? 8807);
  const host = process.env["HOST"] ?? "127.0.0.1";

  app.server.listen(port, host, () => {
    app.log("info", `FOTOhub for BigCommerce admin listening on http://${host}:${port}`, {
      version: VERSION,
      publicUrl: app.ctx.publicUrl ?? null,
    });

    // Optional in-process schedule ticker (an external cron is the alternative:
    // POST /api/schedules/tick).
    if (process.env["SCHEDULER_ENABLED"] === "1") {
      try {
        const scheduler = app.ctx.scheduler();
        if (scheduler) {
          scheduler.start();
          app.log("info", "schedule ticker started");
        } else {
          app.log("warn", "scheduler not started — store is not connected yet");
        }
      } catch (err) {
        app.log("error", "scheduler could not start", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Pick up jobs that finished while the process was down.
    try {
      void app.ctx
        .workflows()
        .resumePendingJobs({ limit: 25 })
        .then((results) => {
          if (results.length > 0) {
            app.log("info", "resumed pending jobs", { count: results.length });
          }
        })
        .catch((err) =>
          app.log("warn", "could not resume pending jobs", {
            error: err instanceof Error ? err.message : String(err),
          })
        );
    } catch {
      /* not connected yet — nothing to resume */
    }
  });

  let closing = false;
  const shutdown = (signal: string): void => {
    if (closing) return;
    closing = true;
    app.log("info", `received ${signal}, shutting down`);
    void app.close().then(() => process.exit(0));
    // Hard exit if the drain stalls.
    const timer = setTimeout(() => process.exit(1), SHUTDOWN_GRACE_MS * 2);
    timer.unref?.();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("unhandledRejection", (reason) => {
    app.log("error", "unhandled promise rejection", {
      error: reason instanceof Error ? reason.message : String(reason),
    });
  });
}

if (require.main === module) main();
