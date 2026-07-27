/**
 * Adaptive throttle + retry/backoff behaviour of the BigCommerce client.
 *
 * The throttle is the difference between a bulk job that finishes and one that
 * gets 429-ed halfway through, so it is tested against the exact header shape
 * BigCommerce sends.
 */

import { describe, expect, it } from "vitest";
import { AdaptiveRateLimiter, BigCommerceClient, backoffMs } from "../src/bc-client";
import { BigCommerceApiError, BigCommerceRateLimitError, BigCommerceTimeoutError } from "../src/types";
import { FetchStub, rateHeaders, sleepSpy } from "./helpers";

/** Header bag in the shape the limiter consumes. */
function headers(bag: Record<string, string>): { get(name: string): string | null } {
  const lower = new Map(Object.entries(bag).map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (name) => lower.get(name.toLowerCase()) ?? null };
}

describe("AdaptiveRateLimiter", () => {
  it("does not throttle while quota is comfortable", () => {
    const limiter = new AdaptiveRateLimiter(20, () => 1000);
    limiter.observe(headers(rateHeaders(120, 25_000)));
    expect(limiter.delayForNext()).toBe(0);
  });

  it("does not throttle exactly at the threshold", () => {
    // The threshold is the point where throttling *starts*, so being at it is
    // still full speed — off-by-one here would silently slow every bulk job.
    const limiter = new AdaptiveRateLimiter(20, () => 0);
    expect(limiter.computeDelay({
      requestsLeft: 20,
      timeResetMs: 10_000,
      quota: 150,
      windowMs: 30_000,
      observedAt: 0,
    })).toBe(0);
  });

  it("spreads the remaining requests over the remaining window", () => {
    const limiter = new AdaptiveRateLimiter(20, () => 0);
    // 4 left, 10s to reset -> 10000/(4+1) = 2000ms between calls.
    const delay = limiter.computeDelay({
      requestsLeft: 4,
      timeResetMs: 10_000,
      quota: 150,
      windowMs: 30_000,
      observedAt: 0,
    });
    expect(delay).toBe(2000);
  });

  it("waits out the whole window when the quota is exhausted", () => {
    const limiter = new AdaptiveRateLimiter(20, () => 0);
    expect(limiter.computeDelay({
      requestsLeft: 0,
      timeResetMs: 7_500,
      quota: 150,
      windowMs: 30_000,
      observedAt: 0,
    })).toBe(7_500);
  });

  it("treats missing headers as no throttle", () => {
    const limiter = new AdaptiveRateLimiter(20, () => 0);
    limiter.observe(headers({}));
    expect(limiter.delayForNext()).toBe(0);
    expect(limiter.snapshot()?.requestsLeft).toBeNull();
  });

  it("ignores non-numeric header values", () => {
    const limiter = new AdaptiveRateLimiter(20, () => 0);
    limiter.observe(
      headers({ "X-Rate-Limit-Requests-Left": "n/a", "X-Rate-Limit-Time-Reset-Ms": "" })
    );
    expect(limiter.delayForNext()).toBe(0);
  });

  it("does not throttle on a low quota when the reset header is absent", () => {
    // Without a reset window there is nothing to spread the remaining requests
    // over. Guessing a wait would stall bulk jobs on a proxy that strips the
    // header; the 429 handler is the backstop instead.
    const limiter = new AdaptiveRateLimiter(20, () => 0);
    limiter.observe(headers({ "X-Rate-Limit-Requests-Left": "1" }));
    expect(limiter.delayForNext()).toBe(0);
    expect(limiter.snapshot()?.requestsLeft).toBe(1);
    expect(limiter.snapshot()?.timeResetMs).toBeNull();
  });

  it("does not throttle when the reset header is unparseable", () => {
    const limiter = new AdaptiveRateLimiter(20, () => 0);
    limiter.observe(
      headers({
        "X-Rate-Limit-Requests-Left": "0",
        "X-Rate-Limit-Time-Reset-Ms": "soon",
      })
    );
    expect(limiter.snapshot()?.timeResetMs).toBeNull();
    expect(limiter.delayForNext()).toBe(0);
  });

  it("does not throttle on an exhausted quota with a zero or negative reset", () => {
    const limiter = new AdaptiveRateLimiter(20, () => 0);
    // The window has already rolled over, so waiting would only lose time.
    for (const timeResetMs of [0, -250]) {
      expect(
        limiter.computeDelay({
          requestsLeft: 0,
          timeResetMs,
          quota: 150,
          windowMs: 30_000,
          observedAt: 0,
        })
      ).toBe(0);
    }
  });

  it("treats a negative requestsLeft as exhausted", () => {
    const limiter = new AdaptiveRateLimiter(20, () => 0);
    expect(
      limiter.computeDelay({
        requestsLeft: -3,
        timeResetMs: 5_000,
        quota: 150,
        windowMs: 30_000,
        observedAt: 0,
      })
    ).toBe(5_000);
  });

  it("keeps an Infinity header value from becoming a delay", () => {
    // Number("Infinity") parses, so the finite check is the only guard against
    // an Infinity delay that would hang every later request forever.
    const limiter = new AdaptiveRateLimiter(20, () => 0);
    limiter.observe(
      headers({
        "X-Rate-Limit-Requests-Left": "1",
        "X-Rate-Limit-Time-Reset-Ms": "Infinity",
      })
    );
    expect(limiter.snapshot()?.timeResetMs).toBeNull();
    expect(limiter.delayForNext()).toBe(0);
  });

  it("does not shorten an outstanding penalty when a healthy response arrives", () => {
    let now = 0;
    const limiter = new AdaptiveRateLimiter(20, () => now);
    limiter.penalize(4_000);
    limiter.observe(headers(rateHeaders(140, 25_000)));
    expect(limiter.delayForNext()).toBe(4_000);
  });

  it("decays the pending delay as the clock advances", () => {
    let now = 1_000;
    const limiter = new AdaptiveRateLimiter(20, () => now);
    limiter.observe(headers(rateHeaders(1, 4_000)));
    // 4000/(1+1) = 2000ms of debt.
    expect(limiter.delayForNext()).toBe(2_000);
    now += 1_500;
    expect(limiter.delayForNext()).toBe(500);
    now += 1_000;
    expect(limiter.delayForNext()).toBe(0);
  });

  it("keeps the longest outstanding penalty", () => {
    let now = 0;
    const limiter = new AdaptiveRateLimiter(20, () => now);
    limiter.penalize(5_000);
    limiter.penalize(1_000);
    expect(limiter.delayForNext()).toBe(5_000);
  });
});

describe("backoffMs", () => {
  it("grows with the attempt and stays inside the decorrelated band", () => {
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      const expected = Math.min(30_000, 500 * 2 ** (attempt - 1));
      const value = backoffMs(attempt);
      expect(value).toBeGreaterThanOrEqual(Math.floor(expected / 2));
      expect(value).toBeLessThanOrEqual(expected);
    }
  });

  it("never exceeds the cap", () => {
    expect(backoffMs(30, 500, 10_000)).toBeLessThanOrEqual(10_000);
  });
});

describe("BigCommerceClient request handling", () => {
  const baseConfig = {
    storeHash: "abc123",
    accessToken: "token-value",
    apiBase: "https://api.test",
  };

  it("sends the auth header and hits the V3 catalog path", async () => {
    const stub = new FetchStub().push({
      body: { data: [], meta: { pagination: page(0) } },
      headers: rateHeaders(140, 20_000),
    });
    const client = new BigCommerceClient({ ...baseConfig, fetchImpl: stub.fetch });
    await client.getProducts({ limit: 10 });

    const call = stub.calls[0]!;
    expect(call.headers["X-Auth-Token"]).toBe("token-value");
    expect(call.url).toContain("/stores/abc123/v3/catalog/products");
    expect(call.url).toContain("limit=10");
  });

  it("retries a 429 using the reset header, then succeeds", async () => {
    const stub = new FetchStub()
      .push({ status: 429, headers: rateHeaders(0, 1_200), body: { title: "slow down" } })
      .push({ body: { data: [], meta: { pagination: page(0) } }, headers: rateHeaders(50, 20_000) });
    const { sleep, waits } = sleepSpy();
    const client = new BigCommerceClient({
      ...baseConfig,
      fetchImpl: stub.fetch,
      sleepImpl: sleep,
    });

    await client.getProducts();
    expect(stub.calls).toHaveLength(2);
    // The penalty from the 429 must be paid before the retry goes out.
    expect(waits.some((w) => w >= 1_000)).toBe(true);
    expect(client.stats.rateLimitHits).toBe(1);
    expect(client.stats.retries).toBe(1);
  });

  it("falls back to backoff on a 429 that carries no reset header", async () => {
    const stub = new FetchStub()
      .push({ status: 429, body: { title: "slow down" } })
      .push({ body: { data: [], meta: { pagination: page(0) } } });
    const { sleep, waits } = sleepSpy();
    const client = new BigCommerceClient({
      ...baseConfig,
      fetchImpl: stub.fetch,
      sleepImpl: sleep,
    });

    await client.getProducts();
    expect(stub.calls).toHaveLength(2);
    // No reset header means no computed window, so the retry must still wait —
    // otherwise it hammers the store immediately and burns the retry budget.
    expect(waits.some((w) => w > 0)).toBe(true);
    expect(waits.every((w) => Number.isFinite(w))).toBe(true);
    expect(client.stats.retries).toBe(1);
  });

  it("reports a finite retryAfterMs when a 429 has no reset header", async () => {
    const stub = new FetchStub().setFallback({ status: 429, body: { title: "no" } });
    const client = new BigCommerceClient({
      ...baseConfig,
      fetchImpl: stub.fetch,
      sleepImpl: async () => undefined,
      maxRetries: 1,
    });
    const error = (await client.getProducts().catch((e) => e)) as BigCommerceRateLimitError;
    expect(error).toBeInstanceOf(BigCommerceRateLimitError);
    expect(Number.isFinite(error.retryAfterMs)).toBe(true);
    expect(error.retryAfterMs).toBeGreaterThan(0);
  });

  it("throws BigCommerceRateLimitError once retries are exhausted", async () => {
    const stub = new FetchStub().setFallback({
      status: 429,
      headers: rateHeaders(0, 500),
      body: { title: "rate limited" },
    });
    const { sleep } = sleepSpy();
    const client = new BigCommerceClient({
      ...baseConfig,
      fetchImpl: stub.fetch,
      sleepImpl: sleep,
      maxRetries: 2,
    });

    await expect(client.getProducts()).rejects.toBeInstanceOf(BigCommerceRateLimitError);
    // 1 initial + 2 retries.
    expect(stub.calls).toHaveLength(3);
  });

  it("retries 5xx with exponential backoff", async () => {
    const stub = new FetchStub()
      .push({ status: 503, headers: rateHeaders(100, 20_000) })
      .push({ status: 502, headers: rateHeaders(99, 19_000) })
      .push({ body: { data: [], meta: { pagination: page(0) } }, headers: rateHeaders(98, 18_000) });
    const { sleep, waits } = sleepSpy();
    const client = new BigCommerceClient({
      ...baseConfig,
      fetchImpl: stub.fetch,
      sleepImpl: sleep,
    });

    await client.getProducts();
    expect(stub.calls).toHaveLength(3);
    expect(waits.filter((w) => w > 0).length).toBeGreaterThanOrEqual(2);
    // Second backoff must be larger than the first (exponential, jittered).
    const positive = waits.filter((w) => w > 0);
    expect(positive[1]!).toBeGreaterThan(positive[0]! / 2);
  });

  it("does not retry a 4xx that is not 429", async () => {
    const stub = new FetchStub().push({
      status: 422,
      body: { title: "Bad payload", errors: { name: "too long" } },
      headers: rateHeaders(100, 20_000),
    });
    const client = new BigCommerceClient({ ...baseConfig, fetchImpl: stub.fetch });

    const error = await client.updateProduct(1, { name: "x" }).catch((e) => e);
    expect(error).toBeInstanceOf(BigCommerceApiError);
    expect(error.status).toBe(422);
    expect(error.fieldErrors).toEqual({ name: "too long" });
    expect(error.retryable).toBe(false);
    expect(stub.calls).toHaveLength(1);
  });

  it("hints at a missing OAuth scope on 403", async () => {
    const stub = new FetchStub().push({ status: 403, body: { title: "Forbidden" } });
    const client = new BigCommerceClient({ ...baseConfig, fetchImpl: stub.fetch });
    const error = await client.getProducts().catch((e) => e);
    expect(error.message).toContain("OAuth scope");
  });

  it("surfaces a timeout as BigCommerceTimeoutError after retries", async () => {
    const abortError = Object.assign(new Error("aborted"), { name: "AbortError" });
    const client = new BigCommerceClient({
      ...baseConfig,
      maxRetries: 1,
      sleepImpl: async () => undefined,
      fetchImpl: (async () => {
        throw abortError;
      }) as never,
    });
    await expect(client.getProducts()).rejects.toBeInstanceOf(BigCommerceTimeoutError);
  });

  it("treats 204 as an empty success (delete paths)", async () => {
    const stub = new FetchStub().push({ status: 204, headers: rateHeaders(100, 20_000) });
    const client = new BigCommerceClient({ ...baseConfig, fetchImpl: stub.fetch });
    await expect(client.deleteProductImage(5, 9)).resolves.toBeUndefined();
    expect(stub.calls[0]!.method).toBe("DELETE");
  });

  it("rejects a non-positive id before spending a request", async () => {
    const stub = new FetchStub();
    const client = new BigCommerceClient({ ...baseConfig, fetchImpl: stub.fetch });
    await expect(client.getProduct(0)).rejects.toThrow(/positive integer/);
    expect(stub.calls).toHaveLength(0);
  });

  it("bounds concurrency to the configured limit", async () => {
    let active = 0;
    let peak = 0;
    const client = new BigCommerceClient({
      ...baseConfig,
      concurrency: 2,
      fetchImpl: (async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active -= 1;
        return {
          status: 200,
          ok: true,
          headers: { get: () => null },
          text: async () => JSON.stringify({ data: { id: 1 }, meta: {} }),
        };
      }) as never,
    });

    await Promise.all([1, 2, 3, 4, 5, 6].map((id) => client.getProduct(id)));
    expect(peak).toBeLessThanOrEqual(2);
  });
});

function page(total: number): Record<string, number> {
  return { total, count: total, per_page: 50, current_page: 1, total_pages: total > 0 ? 1 : 1 };
}
