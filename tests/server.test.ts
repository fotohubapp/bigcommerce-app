/**
 * Server integration: the middleware chain (security headers, CSRF, rate limit,
 * body limits, error mapping) exercised through `app.handle` with fake req/res
 * objects. No socket is opened and no network call is made.
 */

import { EventEmitter } from "events";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, type App } from "../src/server";
import { AppContext } from "../src/app-context";
import { ConfigStore } from "../src/config-store";
import { HttpError, Router } from "../src/http";
import {
  BigCommerceApiError,
  FotoHubBridgeError,
  InsufficientCreditsError,
} from "../src/types";
import type { IncomingMessage, ServerResponse } from "http";
import { tempDir } from "./helpers";

interface FakeResponse extends ServerResponse {
  _status: number;
  _headers: Record<string, string>;
  _body: string;
  json: () => unknown;
}

function fakeRes(): FakeResponse {
  const headers: Record<string, string> = {};
  let body = "";
  const res = {
    _status: 0,
    _headers: headers,
    get _body(): string {
      return body;
    },
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string | number) {
      headers[name] = String(value);
      return this;
    },
    getHeader(name: string) {
      return headers[name];
    },
    writeHead(status: number, extra?: Record<string, string | number>) {
      (this as { _status: number })._status = status;
      for (const [key, value] of Object.entries(extra ?? {})) {
        headers[key] = String(value);
      }
      (this as { headersSent: boolean }).headersSent = true;
      return this;
    },
    end(chunk?: string | Buffer) {
      if (chunk) body += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      (this as { writableEnded: boolean }).writableEnded = true;
      return this;
    },
    json() {
      try {
        return JSON.parse(body);
      } catch {
        return body;
      }
    },
  };
  return res as unknown as FakeResponse;
}

function fakeReq(
  method: string,
  url: string,
  options: { headers?: Record<string, string>; body?: string } = {}
): IncomingMessage {
  const emitter = new EventEmitter() as unknown as IncomingMessage;
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.body !== undefined) {
    headers["content-length"] = String(Buffer.byteLength(options.body));
    headers["content-type"] ??= "application/json";
  }
  Object.assign(emitter, {
    method,
    url,
    headers,
    socket: { remoteAddress: "127.0.0.1" },
    resume: () => undefined,
    destroy: () => undefined,
  });
  if (options.body !== undefined) {
    setImmediate(() => {
      emitter.emit("data", Buffer.from(options.body!, "utf8"));
      emitter.emit("end");
    });
  } else {
    setImmediate(() => emitter.emit("end"));
  }
  return emitter;
}

describe("server middleware", () => {
  let app: App;
  let dir: string;
  let cleanup: () => void;
  let csrfToken: string;

  beforeEach(() => {
    const t = tempDir();
    dir = t.dir;
    cleanup = t.cleanup;
    const config = new ConfigStore(dir);
    const ctx = new AppContext({ config, dataDir: dir, env: {} });
    app = createApp({
      ctx,
      env: {},
      publicDir: dir,
      log: () => undefined,
    });
    csrfToken = config.csrfToken();
  });
  afterEach(() => {
    cleanup();
  });

  const call = async (
    method: string,
    url: string,
    options: { headers?: Record<string, string>; body?: unknown } = {}
  ): Promise<FakeResponse> => {
    const res = fakeRes();
    const serialized = options.body === undefined ? undefined : JSON.stringify(options.body);
    await app.handle(
      fakeReq(method, url, {
        ...(options.headers ? { headers: options.headers } : {}),
        ...(serialized !== undefined ? { body: serialized } : {}),
      }),
      res
    );
    return res;
  };

  const authed = (extra: Record<string, string> = {}): Record<string, string> => ({
    "x-csrf-token": csrfToken,
    ...extra,
  });

  it("applies security headers and a request id to every response", async () => {
    const res = await call("GET", "/api/status");
    expect(res._status).toBe(200);
    expect(res._headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(res._headers["X-Frame-Options"]).toBe("SAMEORIGIN");
    expect(res._headers["Content-Security-Policy"]).toContain("default-src 'self'");
    expect(res._headers["Referrer-Policy"]).toBe("no-referrer");
    expect(res._headers["X-Request-Id"]).toMatch(/^[0-9a-f]{16}$/);
    expect(res._headers["Cache-Control"]).toBe("no-store");
  });

  it("serves status without credentials and exposes the CSRF token", async () => {
    const body = (await call("GET", "/api/status")).json() as Record<string, unknown>;
    expect(body["connected"]).toBe(false);
    expect(body["has_bc_credentials"]).toBe(false);
    expect(body["csrf_token"]).toBe(csrfToken);
    expect(Array.isArray(body["models"])).toBe(true);
  });

  it("never leaks a secret in the settings payload", async () => {
    app.ctx.config.write({
      fotohubApiKey: "fh_live_supersecretkeyvalue",
      bcAccessToken: "bc-token-secret",
      bcStoreHash: "abc123",
    });
    app.ctx.invalidate();
    const raw = (await call("GET", "/api/settings"))._body;
    expect(raw).not.toContain("supersecretkeyvalue");
    expect(raw).not.toContain("bc-token-secret");
    const body = JSON.parse(raw);
    expect(body.has_api_key).toBe(true);
    expect(body.has_access_token).toBe(true);
    // Only a masked hint is exposed.
    expect(body.api_key_hint).toBe("fh_live_…alue");
  });

  it("returns 404 for an unknown path and 405 for a wrong method", async () => {
    expect((await call("GET", "/api/nope"))._status).toBe(404);
    expect((await call("DELETE", "/api/status"))._status).toBe(405);
  });

  it("rejects a mutation with no CSRF token", async () => {
    const res = await call("POST", "/api/language", { body: { lang: "pl" } });
    expect(res._status).toBe(403);
    expect((res.json() as { reason: string }).reason).toBe("missing_token");
  });

  it("rejects a mutation with a wrong CSRF token", async () => {
    const res = await call("POST", "/api/language", {
      headers: { "x-csrf-token": "0".repeat(64) },
      body: { lang: "pl" },
    });
    expect(res._status).toBe(403);
    expect((res.json() as { reason: string }).reason).toBe("bad_token");
  });

  it("rejects a cross-site origin even with a valid token", async () => {
    const res = await call("POST", "/api/language", {
      headers: authed({ origin: "https://evil.example" }),
      body: { lang: "pl" },
    });
    expect(res._status).toBe(403);
    expect((res.json() as { reason: string }).reason).toBe("bad_origin");
  });

  it("accepts a mutation with a valid token and a same-origin Origin", async () => {
    const res = await call("POST", "/api/language", {
      headers: authed({ origin: "http://localhost:8807" }),
      body: { lang: "pl" },
    });
    expect(res._status).toBe(200);
    expect((res.json() as { ui_language: string }).ui_language).toBe("pl");
  });

  it("does not require CSRF on a GET", async () => {
    expect((await call("GET", "/api/status"))._status).toBe(200);
  });

  it("rejects a body that is not valid JSON", async () => {
    const res = fakeRes();
    await app.handle(
      fakeReq("POST", "/api/language", {
        headers: { ...authed(), "content-type": "application/json" },
        body: "{oops",
      }),
      res
    );
    expect(res._status).toBe(400);
    expect((res.json() as { error: string }).error).toBe("bad_json");
  });

  it("rejects a non-JSON content type on a JSON route", async () => {
    const res = fakeRes();
    await app.handle(
      fakeReq("POST", "/api/language", {
        headers: { ...authed(), "content-type": "text/plain" },
        body: "lang=pl",
      }),
      res
    );
    expect(res._status).toBe(415);
  });

  it("rejects an oversized body", async () => {
    const huge = JSON.stringify({ blob: "x".repeat(400 * 1024) });
    const res = fakeRes();
    await app.handle(
      fakeReq("POST", "/api/language", { headers: authed(), body: huge }),
      res
    );
    expect(res._status).toBe(413);
  });

  it("rate limits repeated mutations from one client", async () => {
    let limited = 0;
    for (let i = 0; i < 80; i += 1) {
      const res = await call("POST", "/api/language", {
        headers: authed(),
        body: { lang: "en" },
      });
      if (res._status === 429) {
        limited += 1;
        expect(res._headers["Retry-After"]).toBeTruthy();
      }
    }
    expect(limited).toBeGreaterThan(0);
  });

  it("validates settings input and rejects an unknown model", async () => {
    const res = await call("POST", "/api/settings", {
      headers: authed(),
      body: { default_model: "not-a-model" },
    });
    expect(res._status).toBe(400);
    expect((res.json() as { error: string }).error).toBe("bad_model");
  });

  it("rejects an unknown tone and language", async () => {
    expect(
      (await call("POST", "/api/settings", { headers: authed(), body: { default_tone: "sassy" } }))
        ._status
    ).toBe(400);
    expect(
      (
        await call("POST", "/api/settings", {
          headers: authed(),
          body: { default_language: "fr" },
        })
      )._status
    ).toBe(400);
  });

  it("clamps a page size into range", async () => {
    await call("POST", "/api/settings", { headers: authed(), body: { page_size: 100_000 } });
    expect(app.ctx.defaults().pageSize).toBe(100);
  });

  it("rejects a settings payload with nothing recognised", async () => {
    const res = await call("POST", "/api/settings", {
      headers: authed(),
      body: { totally_unknown: 1 },
    });
    expect(res._status).toBe(400);
  });

  it("returns 400 with a clear code when BigCommerce is not configured", async () => {
    const res = await call("GET", "/api/products");
    expect(res._status).toBe(400);
    expect((res.json() as { error: string }).error).toBe("bc_not_configured");
  });

  it("returns 400 when the FOTOhub key is missing", async () => {
    const res = await call("GET", "/api/credits");
    expect(res._status).toBe(400);
    expect((res.json() as { error: string }).error).toBe("key_not_configured");
  });

  it("requires a connection before creating a schedule", async () => {
    const res = await call("POST", "/api/schedules", {
      headers: authed(),
      body: { name: "x", trigger: "missing_description", interval: "daily" },
    });
    expect(res._status).toBe(409);
    expect((res.json() as { error: string }).error).toBe("not_connected");
  });

  it("rejects a bad API key format before calling out", async () => {
    const res = await call("POST", "/api/connect", {
      headers: authed(),
      body: { fotohub_api_key: "sk-openai-style" },
    });
    expect(res._status).toBe(400);
    expect((res.json() as { error: string }).error).toBe("bad_api_key_format");
  });

  it("serves i18n strings for both languages", async () => {
    const en = (await call("GET", "/api/i18n/en")).json() as Record<string, unknown>;
    const pl = (await call("GET", "/api/i18n/pl")).json() as Record<string, unknown>;
    expect(en["lang"]).toBe("en");
    expect(pl["lang"]).toBe("pl");
    expect(Object.keys(pl["strings"] as object).length).toBeGreaterThan(10);
  });

  it("exposes only a masked key in the MCP config", async () => {
    app.ctx.config.write({ fotohubApiKey: "fh_live_mcpsecretvalue999" });
    app.ctx.invalidate();
    const raw = (await call("GET", "/api/mcp-config"))._body;
    expect(raw).not.toContain("mcpsecretvalue999");
    expect(JSON.parse(raw).has_api_key).toBe(true);
  });

  it("reports health as not-ok without credentials rather than throwing", async () => {
    const body = (await call("GET", "/api/health")).json() as Record<string, unknown>;
    expect(body["ok"]).toBe(false);
    expect(body["uptime_s"]).toBeGreaterThanOrEqual(0);
  });
});

describe("server error mapping", () => {
  let app: App;
  let cleanup: () => void;

  beforeEach(() => {
    const t = tempDir();
    cleanup = t.cleanup;
    const config = new ConfigStore(t.dir);
    app = createApp({
      ctx: new AppContext({ config, dataDir: t.dir, env: {} }),
      env: {},
      publicDir: t.dir,
      log: () => undefined,
    });
    // Add throwing routes to exercise each error branch.
    const router: Router = app.router;
    router.get("/test/credits", async () => {
      throw new InsufficientCreditsError(120, 40);
    });
    router.get("/test/bc", async () => {
      throw new BigCommerceApiError("scope missing", 403, undefined, { name: "bad" });
    });
    router.get("/test/bridge", async () => {
      throw new FotoHubBridgeError("bridge down", 503);
    });
    router.get("/test/http", async () => {
      throw new HttpError(409, "conflicting", "my_conflict", { hint: "retry" });
    });
    router.get("/test/boom", async () => {
      throw new Error("internal detail with /etc/secret/path");
    });
  });
  afterEach(() => cleanup());

  const call = async (url: string): Promise<FakeResponse> => {
    const res = fakeRes();
    await app.handle(fakeReq("GET", url), res);
    return res;
  };

  it("maps InsufficientCreditsError to 402 with the numbers the UI needs", async () => {
    const res = await call("/test/credits");
    expect(res._status).toBe(402);
    const body = res.json() as Record<string, unknown>;
    expect(body["error"]).toBe("insufficient_credits");
    expect(body["required_credits"]).toBe(120);
    expect(body["available_credits"]).toBe(40);
  });

  it("passes a BigCommerce status through with field errors", async () => {
    const res = await call("/test/bc");
    expect(res._status).toBe(403);
    const body = res.json() as Record<string, unknown>;
    expect(body["error"]).toBe("bigcommerce_error");
    expect(body["field_errors"]).toEqual({ name: "bad" });
  });

  it("passes a bridge status through", async () => {
    const res = await call("/test/bridge");
    expect(res._status).toBe(503);
    expect((res.json() as { error: string }).error).toBe("bridge_error");
  });

  it("renders an HttpError with its code and extras", async () => {
    const res = await call("/test/http");
    expect(res._status).toBe(409);
    const body = res.json() as Record<string, unknown>;
    expect(body["error"]).toBe("my_conflict");
    expect(body["hint"]).toBe("retry");
  });

  it("hides internal detail behind a generic 500", async () => {
    const res = await call("/test/boom");
    expect(res._status).toBe(500);
    // A leaked path or stack would be an information disclosure.
    expect(res._body).not.toContain("/etc/secret/path");
    const body = res.json() as Record<string, unknown>;
    expect(body["error"]).toBe("internal_error");
    expect(body["request_id"]).toBeTruthy();
  });
});

describe("static file serving", () => {
  let app: App;
  let cleanup: () => void;
  let dir: string;

  beforeEach(async () => {
    const t = tempDir();
    dir = t.dir;
    cleanup = t.cleanup;
    const { writeFileSync, mkdirSync } = await import("fs");
    const { join } = await import("path");
    mkdirSync(join(dir, "public"), { recursive: true });
    writeFileSync(join(dir, "public", "index.html"), "<html>app</html>");
    writeFileSync(join(dir, "public", "app.js"), "console.log(1)");
    writeFileSync(join(dir, "secret.txt"), "TOP SECRET");
    app = createApp({
      ctx: new AppContext({ config: new ConfigStore(dir), dataDir: dir, env: {} }),
      env: {},
      publicDir: join(dir, "public"),
      log: () => undefined,
    });
  });
  afterEach(() => cleanup());

  const call = async (url: string): Promise<FakeResponse> => {
    const res = fakeRes();
    await app.handle(fakeReq("GET", url), res);
    return res;
  };

  it("serves index.html at the root, uncached", async () => {
    const res = await call("/");
    expect(res._status).toBe(200);
    expect(res._body).toContain("<html>app</html>");
    expect(res._headers["Content-Type"]).toContain("text/html");
    expect(res._headers["Cache-Control"]).toBe("no-store");
  });

  it("serves a JS asset with a caching header", async () => {
    const res = await call("/app.js");
    expect(res._status).toBe(200);
    expect(res._headers["Content-Type"]).toContain("javascript");
    expect(res._headers["Cache-Control"]).toContain("max-age");
  });

  it("blocks a path traversal escape", async () => {
    for (const path of [
      "/../secret.txt",
      "/../../secret.txt",
      "/%2e%2e/secret.txt",
      "/%2e%2e%2fsecret.txt",
      "/..%2fsecret.txt",
      "/subdir/../../secret.txt",
    ]) {
      const res = await call(path);
      expect(res._body).not.toContain("TOP SECRET");
      expect(res._status).toBe(404);
    }
  });

  it("returns 404 for a missing asset", async () => {
    expect((await call("/missing.png"))._status).toBe(404);
  });

  it("does not serve a directory as a file", async () => {
    const { mkdirSync } = await import("fs");
    const { join } = await import("path");
    mkdirSync(join(dir, "public", "sub"), { recursive: true });
    expect((await call("/sub"))._status).toBe(404);
  });
});

describe("webhook endpoints", () => {
  let app: App;
  let cleanup: () => void;
  let dir: string;

  beforeEach(() => {
    const t = tempDir();
    dir = t.dir;
    cleanup = t.cleanup;
    const config = new ConfigStore(dir);
    config.write({ callbackSecret: "webhook-secret", bcHookSecret: "b".repeat(64) });
    app = createApp({
      ctx: new AppContext({ config, dataDir: dir, env: {} }),
      env: {},
      publicDir: dir,
      log: () => undefined,
    });
  });
  afterEach(() => cleanup());

  const post = async (
    url: string,
    body: string,
    headers: Record<string, string>
  ): Promise<FakeResponse> => {
    const res = fakeRes();
    await app.handle(fakeReq("POST", url, { headers, body }), res);
    return res;
  };

  it("accepts a correctly signed bridge callback without a CSRF token", async () => {
    const { createHmac } = await import("crypto");
    const body = JSON.stringify({ event: "commerce.job.awaiting_credits", job_id: "j1" });
    const signature = createHmac("sha256", "webhook-secret").update(body).digest("hex");

    const res = await post("/webhooks/fotohub", body, {
      "x-fotohub-signature": signature,
      "content-type": "application/json",
    });
    expect(res._status).toBe(200);
    const parsed = res.json() as Record<string, unknown>;
    expect(parsed["received"]).toBe(true);
    expect(parsed["needs_credits"]).toBe(true);
  });

  it("rejects an unsigned bridge callback with 401", async () => {
    const body = JSON.stringify({ event: "commerce.job.completed", job_id: "j1" });
    const res = await post("/webhooks/fotohub", body, { "content-type": "application/json" });
    expect(res._status).toBe(401);
  });

  it("rejects a wrongly signed bridge callback with 401", async () => {
    const body = JSON.stringify({ event: "commerce.job.completed", job_id: "j1" });
    const res = await post("/webhooks/fotohub", body, {
      "x-fotohub-signature": "a".repeat(64),
      "content-type": "application/json",
    });
    expect(res._status).toBe(401);
  });

  it("acknowledges a duplicate delivery instead of reprocessing it", async () => {
    const { createHmac } = await import("crypto");
    const body = JSON.stringify({ event: "commerce.item.completed", job_id: "j2" });
    const signature = createHmac("sha256", "webhook-secret").update(body).digest("hex");
    const headers = { "x-fotohub-signature": signature, "content-type": "application/json" };

    expect((await post("/webhooks/fotohub", body, headers))._status).toBe(200);
    const second = await post("/webhooks/fotohub", body, headers);
    expect(second._status).toBe(200);
    expect((second.json() as { duplicate?: boolean }).duplicate).toBe(true);
  });

  it("accepts a BigCommerce hook with the shared secret and reports no trigger", async () => {
    const body = JSON.stringify({
      scope: "store/product/created",
      data: { type: "product", id: 55 },
      hash: "h1",
    });
    const res = await post("/webhooks/bigcommerce", body, {
      "x-fotohub-hook-secret": "b".repeat(64),
      "content-type": "application/json",
    });
    expect(res._status).toBe(200);
    const parsed = res.json() as Record<string, unknown>;
    expect(parsed["product_id"]).toBe(55);
    // Auto-generation is off by default, so nothing is submitted.
    expect(parsed["triggered"]).toBe(false);
  });

  it("rejects a BigCommerce hook without the shared secret", async () => {
    const body = JSON.stringify({ scope: "store/product/created", data: { id: 1 } });
    const res = await post("/webhooks/bigcommerce", body, { "content-type": "application/json" });
    expect(res._status).toBe(401);
  });

  it("returns 400 for a signed but malformed body", async () => {
    const { createHmac } = await import("crypto");
    const body = "{not json";
    const signature = createHmac("sha256", "webhook-secret").update(body).digest("hex");
    const res = await post("/webhooks/fotohub", body, {
      "x-fotohub-signature": signature,
      "content-type": "application/json",
    });
    expect(res._status).toBe(400);
  });
});

describe("graceful shutdown", () => {
  it("responds 503 once closing and resolves close()", async () => {
    const t = tempDir();
    try {
      const app = createApp({
        ctx: new AppContext({ config: new ConfigStore(t.dir), dataDir: t.dir, env: {} }),
        env: {},
        publicDir: t.dir,
        log: () => undefined,
      });
      await app.close();
      const res = fakeRes();
      await app.handle(fakeReq("GET", "/api/status"), res);
      expect(res._status).toBe(503);
      expect((res.json() as { error: string }).error).toBe("shutting_down");
    } finally {
      t.cleanup();
    }
  });
});
