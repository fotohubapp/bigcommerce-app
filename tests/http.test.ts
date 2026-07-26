/**
 * HTTP plumbing: router matching, rate limiting, body limits, log redaction and
 * the request validators. These guard the admin API's security boundary, so the
 * negative cases matter more than the happy paths.
 */

import { EventEmitter } from "events";
import { describe, expect, it } from "vitest";
import {
  asRecord,
  badRequest,
  boolParam,
  createLogger,
  idListParam,
  intParam,
  numberParam,
  optionalString,
  PayloadTooLargeError,
  RateLimiter,
  readBodyLimited,
  redact,
  redactString,
  requireIdList,
  requireString,
  Router,
} from "../src/http";
import type { IncomingMessage } from "http";

describe("Router", () => {
  const router = new Router();
  const handler = async (): Promise<string> => "ok";
  router.get("/api/products", handler);
  router.get("/api/products/:id", handler);
  router.post("/api/drafts/:productId/:itemId/approve", handler);
  router.delete("/api/schedules/:id", handler);

  it("matches a static path", () => {
    const match = router.match("GET", "/api/products");
    expect(match && "route" in match).toBe(true);
  });

  it("extracts path params", () => {
    const match = router.match("POST", "/api/drafts/42/item_abc/approve");
    expect(match && "params" in match ? match.params : null).toEqual({
      productId: "42",
      itemId: "item_abc",
    });
  });

  it("tolerates a trailing slash", () => {
    expect(router.match("GET", "/api/products/")).not.toBeNull();
  });

  it("distinguishes an unknown path from a wrong method", () => {
    expect(router.match("GET", "/api/nope")).toBeNull();
    const mismatch = router.match("PATCH", "/api/products");
    expect(mismatch && "methodMismatch" in mismatch).toBe(true);
  });

  it("does not let a param swallow a path separator", () => {
    // ":id" must not match "1/2" — otherwise /api/products/1/evil would route
    // to the single-product handler.
    expect(router.match("GET", "/api/products/1/2")).toBeNull();
  });

  it("decodes percent-encoded params and survives a bad encoding", () => {
    const ok = router.match("DELETE", "/api/schedules/sch%5Fabc");
    expect(ok && "params" in ok ? ok.params["id"] : null).toBe("sch_abc");
    const bad = router.match("DELETE", "/api/schedules/%E0%A4%A");
    expect(bad && "params" in bad ? bad.params["id"] : null).toBe("%E0%A4%A");
  });

  it("treats regex characters in a path literally", () => {
    const r = new Router();
    r.get("/api/a.b", handler);
    expect(r.match("GET", "/api/a.b")).not.toBeNull();
    expect(r.match("GET", "/api/axb")).toBeNull();
  });
});

describe("RateLimiter", () => {
  it("allows up to the limit then rejects with a retry hint", () => {
    let now = 0;
    const limiter = new RateLimiter(3, 1_000, () => now);
    expect(limiter.check("ip").allowed).toBe(true);
    expect(limiter.check("ip").allowed).toBe(true);
    expect(limiter.check("ip").allowed).toBe(true);
    const blocked = limiter.check("ip");
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterMs).toBeGreaterThan(0);
  });

  it("resets after the window elapses", () => {
    let now = 0;
    const limiter = new RateLimiter(1, 1_000, () => now);
    expect(limiter.check("ip").allowed).toBe(true);
    expect(limiter.check("ip").allowed).toBe(false);
    now = 1_001;
    expect(limiter.check("ip").allowed).toBe(true);
  });

  it("counts each key independently", () => {
    const limiter = new RateLimiter(1, 1_000, () => 0);
    expect(limiter.check("a").allowed).toBe(true);
    expect(limiter.check("b").allowed).toBe(true);
    expect(limiter.check("a").allowed).toBe(false);
  });

  it("stays bounded when flooded with spoofed keys", () => {
    // A sprayed X-Forwarded-For must not grow the map without limit.
    const limiter = new RateLimiter(5, 60_000, () => 0, 100);
    for (let i = 0; i < 5_000; i += 1) limiter.check(`ip-${i}`);
    expect(limiter.size).toBeLessThanOrEqual(200);
  });

  it("reports a decreasing remaining count", () => {
    const limiter = new RateLimiter(3, 1_000, () => 0);
    expect(limiter.check("ip").remaining).toBe(2);
    expect(limiter.check("ip").remaining).toBe(1);
    expect(limiter.check("ip").remaining).toBe(0);
  });
});

describe("redaction", () => {
  it("masks FOTOhub API keys", () => {
    const line = redactString("using key fh_live_abcdef1234567890 for the call");
    expect(line).not.toContain("abcdef1234567890");
    expect(line).toContain("fh_live_abc");
  });

  it("masks bearer and X-Auth-Token headers", () => {
    expect(redactString("Authorization: Bearer abcdef123456789")).toContain("[redacted]");
    expect(redactString("X-Auth-Token: abcdef1234567890")).toContain("[redacted]");
  });

  it("masks long hex secrets and signed query strings", () => {
    expect(redactString("sig ".concat("a".repeat(64)))).toContain("[redacted-hex]");
    expect(redactString("https://cdn/x.png?signature=abc123&w=2")).toContain(
      "signature=[redacted]"
    );
  });

  it("masks secret-shaped object keys at any depth", () => {
    const output = redact({
      storeHash: "abc",
      accessToken: "very-long-secret-value",
      nested: { callback_secret: "s3cret", apiKey: "fh_live_x" },
    }) as Record<string, unknown>;
    expect(output["storeHash"]).toBe("abc");
    expect(String(output["accessToken"])).toContain("[redacted]");
    const nested = output["nested"] as Record<string, unknown>;
    expect(String(nested["callback_secret"])).toContain("[redacted]");
    expect(String(nested["apiKey"])).toContain("[redacted]");
  });

  it("does not recurse forever on a cyclic object", () => {
    const cyclic: Record<string, unknown> = { name: "x" };
    cyclic["self"] = cyclic;
    expect(() => redact(cyclic)).not.toThrow();
  });

  it("redacts Error messages", () => {
    const output = redact(new Error("failed with fh_live_secretvalue123"));
    expect(String(output)).not.toContain("secretvalue123");
  });
});

describe("createLogger", () => {
  it("emits redacted JSON lines and honours the level threshold", () => {
    const lines: string[] = [];
    const log = createLogger((line) => lines.push(line), "warn");
    log("debug", "ignored");
    log("info", "also ignored");
    log("warn", "watch out fh_live_abcdef1234567890", { token: "supersecretvalue" });

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!);
    expect(parsed.level).toBe("warn");
    expect(parsed.msg).not.toContain("abcdef1234567890");
    expect(JSON.stringify(parsed.meta)).not.toContain("supersecretvalue");
  });

  it("never throws on an unserialisable payload", () => {
    const lines: string[] = [];
    const log = createLogger((line) => lines.push(line), "info");
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    expect(() => log("info", "msg", cyclic)).not.toThrow();
    expect(lines).toHaveLength(1);
  });
});

/** Minimal IncomingMessage stand-in that streams the given chunks. */
function fakeRequest(chunks: Buffer[], contentLength?: number): IncomingMessage {
  const emitter = new EventEmitter();
  Object.assign(emitter, {
    headers: contentLength !== undefined ? { "content-length": String(contentLength) } : {},
    destroy: () => undefined,
    resume: () => undefined,
  });
  setImmediate(() => {
    for (const chunk of chunks) emitter.emit("data", chunk);
    emitter.emit("end");
  });
  return emitter as unknown as IncomingMessage;
}

describe("readBodyLimited", () => {
  it("reads a small body", async () => {
    const body = await readBodyLimited(fakeRequest([Buffer.from('{"a":1}')]), 1_000);
    expect(body.toString()).toBe('{"a":1}');
  });

  it("rejects on a declared Content-Length over the limit without reading", async () => {
    await expect(readBodyLimited(fakeRequest([], 5_000), 1_000)).rejects.toBeInstanceOf(
      PayloadTooLargeError
    );
  });

  it("rejects mid-stream once the limit is exceeded", async () => {
    // A lying Content-Length must still be caught while streaming.
    const chunks = [Buffer.alloc(600, 0x61), Buffer.alloc(600, 0x62)];
    await expect(readBodyLimited(fakeRequest(chunks), 1_000)).rejects.toBeInstanceOf(
      PayloadTooLargeError
    );
  });

  it("propagates a stream error", async () => {
    const emitter = new EventEmitter() as unknown as IncomingMessage;
    (emitter as unknown as { headers: Record<string, string> }).headers = {};
    setImmediate(() => emitter.emit("error", new Error("socket reset")));
    await expect(readBodyLimited(emitter, 1_000)).rejects.toThrow(/socket reset/);
  });

  it("returns an empty buffer for an empty body", async () => {
    const body = await readBodyLimited(fakeRequest([]), 1_000);
    expect(body).toHaveLength(0);
  });
});

describe("query parsing helpers", () => {
  const query = new URLSearchParams(
    "limit=500&page=abc&price=12.5&flag=true&off=0&ids=1,2,x,-3&empty="
  );

  it("clamps intParam into range and falls back on garbage", () => {
    expect(intParam(query, "limit", 25, 1, 250)).toBe(250);
    expect(intParam(query, "page", 1, 1, 100)).toBe(1);
    expect(intParam(query, "missing", 7, 1, 100)).toBe(7);
    expect(intParam(query, "empty", 9, 1, 100)).toBe(9);
  });

  it("parses numbers and booleans", () => {
    expect(numberParam(query, "price")).toBe(12.5);
    expect(numberParam(query, "page")).toBeUndefined();
    expect(boolParam(query, "flag")).toBe(true);
    expect(boolParam(query, "off")).toBe(false);
    expect(boolParam(query, "missing")).toBeUndefined();
  });

  it("keeps only positive integers in an id list", () => {
    expect(idListParam(query, "ids")).toEqual([1, 2]);
    expect(idListParam(query, "missing")).toBeUndefined();
  });
});

describe("body validators", () => {
  it("asRecord normalises non-objects", () => {
    expect(asRecord(null)).toEqual({});
    expect(asRecord([1, 2])).toEqual({});
    expect(asRecord("str")).toEqual({});
    expect(asRecord({ a: 1 })).toEqual({ a: 1 });
  });

  it("requireString trims, rejects blanks and enforces a max length", () => {
    expect(requireString({ name: "  Widget " }, "name")).toBe("Widget");
    expect(() => requireString({}, "name")).toThrow(/required/);
    expect(() => requireString({ name: "   " }, "name")).toThrow(/required/);
    expect(() => requireString({ name: "x".repeat(20) }, "name", 5)).toThrow(/at most 5/);
  });

  it("optionalString maps empty to undefined and rejects a non-string", () => {
    expect(optionalString({ slug: "" }, "slug")).toBeUndefined();
    expect(optionalString({}, "slug")).toBeUndefined();
    expect(optionalString({ slug: " a " }, "slug")).toBe("a");
    expect(() => optionalString({ slug: 5 }, "slug")).toThrow(/must be a string/);
  });

  it("requireIdList dedupes, validates and caps", () => {
    expect(requireIdList({ ids: [3, 1, 3, 2] }, "ids")).toEqual([3, 1, 2]);
    expect(() => requireIdList({ ids: [] }, "ids")).toThrow(/non-empty/);
    expect(() => requireIdList({ ids: ["a", -1, 0] }, "ids")).toThrow(/no valid ids/);
    expect(() => requireIdList({ ids: [1, 2, 3] }, "ids", 2)).toThrow(/at most 2/);
  });

  it("badRequest carries a 400 and a code", () => {
    const error = badRequest("nope", "my_code");
    expect(error.status).toBe(400);
    expect(error.code).toBe("my_code");
  });
});
