/**
 * commerce-bridge client: contract paths, auth header, the 402 credit path, the
 * item-cap guard, retry policy and response-shape tolerance (the bridge may
 * return either a bare object or a wrapped one).
 */

import { describe, expect, it } from "vitest";
import { CommerceBridgeClient, MAX_ITEMS_PER_JOB } from "../src/bridge-client";
import { FotoHubBridgeError, InsufficientCreditsError } from "../src/types";
import { FetchStub, sleepSpy } from "./helpers";

const API_KEY = "fh_live_testkeyvalue123456";

function client(stub: FetchStub, overrides = {}): CommerceBridgeClient {
  return new CommerceBridgeClient({
    apiKey: API_KEY,
    apiRoot: "https://api.test",
    sleepImpl: async () => undefined,
    ...overrides,
    fetchImpl: stub.fetch,
  });
}

const item = (id: string): { external_id: string } => ({ external_id: id });

describe("CommerceBridgeClient auth and paths", () => {
  it("requires an API key", () => {
    expect(() => new CommerceBridgeClient({ apiKey: "" })).toThrow(/apiKey is required/);
  });

  it("sends a bearer token and hits /v1/commerce", async () => {
    const stub = new FetchStub().push({ body: [] });
    await client(stub).listConnections();
    const call = stub.calls[0]!;
    expect(call.headers["Authorization"]).toBe(`Bearer ${API_KEY}`);
    expect(call.url).toBe("https://api.test/v1/commerce/connections");
  });

  it("hits the api-server root for the balance", async () => {
    const stub = new FetchStub().push({ body: { available_credits: 250 } });
    const balance = await client(stub).getBalance();
    expect(stub.calls[0]!.url).toBe("https://api.test/v1/billing/balance");
    expect(balance.available_credits).toBe(250);
  });

  it("masks the key in keyHint", () => {
    const hint = client(new FetchStub()).keyHint;
    expect(hint).not.toContain("testkeyvalue");
    expect(hint).toContain("fh_live_");
  });
});

describe("connections", () => {
  it("unwraps a wrapped connection response", async () => {
    const stub = new FetchStub().push({
      body: { connection: { id: "conn_1", status: "active" } },
    });
    const connection = await client(stub).createConnection({
      platform: "bigcommerce",
      store_url: "https://store-abc.mybigcommerce.com",
      store_name: "Store",
    });
    expect(connection.id).toBe("conn_1");
  });

  it("accepts a bare connection response", async () => {
    const stub = new FetchStub().push({ body: { id: "conn_2", status: "active" } });
    const connection = await client(stub).createConnection({
      platform: "bigcommerce",
      store_url: "u",
      store_name: "n",
    });
    expect(connection.id).toBe("conn_2");
  });

  it("accepts both list shapes", async () => {
    const bare = new FetchStub().push({ body: [{ id: "a", status: "active" }] });
    expect(await client(bare).listConnections()).toHaveLength(1);
    const wrapped = new FetchStub().push({ body: { connections: [{ id: "b", status: "active" }] } });
    expect(await client(wrapped).listConnections()).toHaveLength(1);
  });

  it("URL-encodes the connection id on delete", async () => {
    const stub = new FetchStub().push({ status: 204 });
    await client(stub).deleteConnection("conn/with slash");
    expect(stub.calls[0]!.url).toContain("conn%2Fwith%20slash");
    expect(stub.calls[0]!.method).toBe("DELETE");
  });

  it("diagnoses a bad key in connectionHealth without throwing", async () => {
    const stub = new FetchStub().setFallback({ status: 401, body: { detail: "bad key" } });
    const health = await client(stub).connectionHealth("conn_1");
    expect(health.ok).toBe(false);
    expect(health.key_valid).toBe(false);
    expect(health.error).toContain("bad key");
  });

  it("diagnoses a missing connection", async () => {
    const stub = new FetchStub()
      .push({ body: { available_credits: 10 } })
      .push({ body: [] });
    const health = await client(stub).connectionHealth("conn_gone");
    expect(health.key_valid).toBe(true);
    expect(health.connection_found).toBe(false);
    expect(health.available_credits).toBe(10);
  });

  it("reports a healthy connection", async () => {
    const stub = new FetchStub()
      .push({ body: { available_credits: 500 } })
      .push({ body: [{ id: "conn_1", status: "active" }] });
    const health = await client(stub).connectionHealth("conn_1");
    expect(health.ok).toBe(true);
    expect(health.connection_status).toBe("active");
  });

  it("reports an inactive connection as not ok", async () => {
    const stub = new FetchStub()
      .push({ body: { available_credits: 500 } })
      .push({ body: [{ id: "conn_1", status: "suspended" }] });
    const health = await client(stub).connectionHealth("conn_1");
    expect(health.ok).toBe(false);
    expect(health.error).toContain("suspended");
  });

  it("reports no registered connection", async () => {
    const stub = new FetchStub().push({ body: { available_credits: 1 } });
    const health = await client(stub).connectionHealth(undefined);
    expect(health.connection_found).toBe(false);
    expect(health.error).toContain("no connection registered");
  });
});

describe("createJob", () => {
  it("sends the idempotency key in the body and the header", async () => {
    const stub = new FetchStub().push({
      body: { job_id: "job_1", status: "queued", total_items: 2, estimated_credits: 4 },
    });
    await client(stub).createJob({
      connection_id: "conn_1",
      kind: "description",
      items: [item("1"), item("2")],
    });
    const call = stub.calls[0]!;
    const body = JSON.parse(call.body!) as { idempotency_key: string };
    expect(body.idempotency_key).toMatch(/^bc_/);
    expect(call.headers["Idempotency-Key"]).toBe(body.idempotency_key);
  });

  it("honours a caller-supplied idempotency key", async () => {
    const stub = new FetchStub().push({
      body: { job_id: "job_1", status: "queued", total_items: 1, estimated_credits: 2 },
    });
    await client(stub).createJob({
      connection_id: "conn_1",
      kind: "description",
      items: [item("1")],
      idempotency_key: "my-key",
    });
    expect(stub.calls[0]!.headers["Idempotency-Key"]).toBe("my-key");
  });

  it("rejects an empty item list without a request", async () => {
    const stub = new FetchStub();
    await expect(
      client(stub).createJob({ connection_id: "c", kind: "description", items: [] })
    ).rejects.toThrow(/at least one item/);
    expect(stub.calls).toHaveLength(0);
  });

  it("refuses to exceed the contract's item cap", async () => {
    const stub = new FetchStub();
    const items = Array.from({ length: MAX_ITEMS_PER_JOB + 1 }, (_, i) => item(String(i)));
    await expect(
      client(stub).createJob({ connection_id: "c", kind: "description", items })
    ).rejects.toThrow(/chunk the batch/);
    expect(stub.calls).toHaveLength(0);
  });

  it("maps a 402 to InsufficientCreditsError with both numbers", async () => {
    const stub = new FetchStub().push({
      status: 402,
      body: { required_credits: 200, available_credits: 30 },
    });
    const error = await client(stub)
      .createJob({ connection_id: "c", kind: "description", items: [item("1")] })
      .catch((e) => e);
    expect(error).toBeInstanceOf(InsufficientCreditsError);
    expect(error.requiredCredits).toBe(200);
    expect(error.availableCredits).toBe(30);
  });

  it("retries a job submit on 5xx because the idempotency key makes it safe", async () => {
    const stub = new FetchStub()
      .push({ status: 500, body: { detail: "oops" } })
      .push({ body: { job_id: "job_1", status: "queued", total_items: 1, estimated_credits: 2 } });
    const result = await client(stub).createJob({
      connection_id: "c",
      kind: "description",
      items: [item("1")],
    });
    expect(result.job_id).toBe("job_1");
    expect(stub.calls).toHaveLength(2);
    // Both attempts must carry the same key, or the retry would double-charge.
    expect(stub.calls[0]!.headers["Idempotency-Key"]).toBe(
      stub.calls[1]!.headers["Idempotency-Key"]
    );
  });

  it("honours Retry-After on a 429", async () => {
    const stub = new FetchStub()
      .push({ status: 429, headers: { "Retry-After": "2" } })
      .push({ body: { job_id: "j", status: "queued", total_items: 1, estimated_credits: 1 } });
    const { sleep, waits } = sleepSpy();
    const c = new CommerceBridgeClient({
      apiKey: API_KEY,
      apiRoot: "https://api.test",
      fetchImpl: stub.fetch,
      sleepImpl: sleep,
    });
    await c.createJob({ connection_id: "c", kind: "description", items: [item("1")] });
    expect(waits).toContain(2_000);
  });

  it("surfaces a bridge error message", async () => {
    const stub = new FetchStub().push({ status: 400, body: { detail: "unknown preset" } });
    const error = await client(stub)
      .createJob({ connection_id: "c", kind: "description", items: [item("1")] })
      .catch((e) => e);
    expect(error).toBeInstanceOf(FotoHubBridgeError);
    expect(error.message).toContain("unknown preset");
    expect(error.status).toBe(400);
  });
});

describe("job reads and controls", () => {
  it("unwraps both job shapes", async () => {
    const state = { id: "j", status: "completed", kind: "description" };
    const bare = new FetchStub().push({ body: state });
    expect((await client(bare).getJob("j")).status).toBe("completed");
    const wrapped = new FetchStub().push({ body: { job: state } });
    expect((await client(wrapped).getJob("j")).status).toBe("completed");
  });

  it("passes the status filter and paging to the items endpoint", async () => {
    const stub = new FetchStub().push({ body: { items: [] } });
    await client(stub).getJobItems("j1", { status: "failed", limit: 50, offset: 100 });
    const url = new URL(stub.calls[0]!.url);
    expect(url.pathname).toBe("/v1/commerce/jobs/j1/items");
    expect(url.searchParams.get("status")).toBe("failed");
    expect(url.searchParams.get("limit")).toBe("50");
    expect(url.searchParams.get("offset")).toBe("100");
  });

  it("pages through all items and stops on a short page", async () => {
    const stub = new FetchStub()
      .push({ body: { items: Array.from({ length: 100 }, (_, i) => ({ id: `a${i}` })) } })
      .push({ body: { items: Array.from({ length: 40 }, (_, i) => ({ id: `b${i}` })) } });
    const items = await client(stub).getAllJobItems("j1");
    expect(items).toHaveLength(140);
    expect(stub.calls).toHaveLength(2);
  });

  it("tolerates a bare array of items", async () => {
    const stub = new FetchStub().push({ body: [{ id: "x" }] });
    expect(await client(stub).getJobItems("j1")).toHaveLength(1);
  });

  it("returns null for a job it cannot fetch in getJobs", async () => {
    const stub = new FetchStub()
      .push({ body: { id: "a", status: "completed" } })
      .setFallback({ status: 500 });
    const states = await client(stub).getJobs(["a", "b"]);
    expect(states[0]?.status).toBe("completed");
    expect(states[1]).toBeNull();
  });

  it("posts retry-failed and cancel", async () => {
    const retry = new FetchStub().push({ body: { requeued: 7 } });
    expect((await client(retry).retryFailed("j1")).requeued).toBe(7);
    expect(retry.calls[0]!.url).toContain("/jobs/j1/retry-failed");

    const cancel = new FetchStub().push({ status: 204 });
    await client(cancel).cancelJob("j1");
    expect(cancel.calls[0]!.url).toContain("/jobs/j1/cancel");
    expect(cancel.calls[0]!.method).toBe("POST");
  });

  it("defaults requeued to 0 on an empty response", async () => {
    const stub = new FetchStub().push({ status: 204 });
    expect((await client(stub).retryFailed("j1")).requeued).toBe(0);
  });

  it("waits for a job until it reaches a terminal state", async () => {
    const stub = new FetchStub()
      .push({ body: { id: "j", status: "queued" } })
      .push({ body: { id: "j", status: "processing" } })
      .push({ body: { id: "j", status: "completed_with_errors" } });
    const seen: string[] = [];
    const state = await client(stub).waitForJob("j", {
      intervalMs: 1,
      onState: (s) => seen.push(s.status),
    });
    expect(state.status).toBe("completed_with_errors");
    expect(seen).toEqual(["queued", "processing", "completed_with_errors"]);
  });

  it("times out waiting for a job that never finishes", async () => {
    const stub = new FetchStub().setFallback({ body: { id: "j", status: "processing" } });
    await expect(
      client(stub).waitForJob("j", { intervalMs: 1, timeoutMs: -1 })
    ).rejects.toThrow(/did not finish in time/);
  });

  it("stops waiting when the caller aborts", async () => {
    const stub = new FetchStub().setFallback({ body: { id: "j", status: "processing" } });
    const state = await client(stub).waitForJob("j", {
      intervalMs: 1,
      signal: { aborted: true },
    });
    expect(state.status).toBe("processing");
  });
});

describe("presets and estimate", () => {
  it("passes category, vertical and platform through", async () => {
    const stub = new FetchStub().push({ body: { presets: [] } });
    await client(stub).getPresets({ category: "background", vertical: "fashion", platform: "bigcommerce" });
    const url = new URL(stub.calls[0]!.url);
    expect(url.searchParams.get("category")).toBe("background");
    expect(url.searchParams.get("vertical")).toBe("fashion");
    expect(url.searchParams.get("platform")).toBe("bigcommerce");
  });

  it("groups presets by category, sorted by name", async () => {
    const stub = new FetchStub().push({
      body: {
        presets: [
          { slug: "b", name: "Beta", category: "scene", name_pl: "", description: "", is_system: true },
          { slug: "a", name: "Alpha", category: "scene", name_pl: "", description: "", is_system: true },
          { slug: "c", name: "Gamma", category: "lighting", name_pl: "", description: "", is_system: true },
        ],
      },
    });
    const grouped = await client(stub).getPresetsByCategory();
    expect(grouped["scene"]!.map((p) => p.name)).toEqual(["Alpha", "Beta"]);
    expect(grouped["lighting"]).toHaveLength(1);
  });

  it("rejects a non-positive num_items before calling out", async () => {
    const stub = new FetchStub();
    await expect(
      client(stub).estimate({ kind: "description", num_items: 0 })
    ).rejects.toThrow(/num_items > 0/);
    expect(stub.calls).toHaveLength(0);
  });

  it("returns the estimate body", async () => {
    const stub = new FetchStub().push({
      body: {
        credits_per_item: 2,
        total_credits: 20,
        available_credits: 500,
        sufficient: true,
      },
    });
    const estimate = await client(stub).estimate({ kind: "image_generate", num_items: 10 });
    expect(estimate.total_credits).toBe(20);
    expect(estimate.sufficient).toBe(true);
  });
});

describe("health", () => {
  it("reports ok with a latency figure", async () => {
    const stub = new FetchStub().push({ body: { status: "healthy" } });
    const health = await client(stub).health();
    expect(health.ok).toBe(true);
    expect(health.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("reports not-ok instead of throwing", async () => {
    const stub = new FetchStub().setFallback({ status: 500, body: { detail: "down" } });
    const health = await client(stub).health();
    expect(health.ok).toBe(false);
    expect(String(health.detail)).toContain("down");
  });
});

describe("network failures", () => {
  it("retries a GET on a network error then gives up with status 0", async () => {
    let attempts = 0;
    const c = new CommerceBridgeClient({
      apiKey: API_KEY,
      apiRoot: "https://api.test",
      maxRetries: 2,
      sleepImpl: async () => undefined,
      fetchImpl: (async () => {
        attempts += 1;
        throw new Error("ECONNRESET");
      }) as never,
    });
    const error = await c.getJob("j").catch((e) => e);
    expect(attempts).toBe(3);
    expect(error).toBeInstanceOf(FotoHubBridgeError);
    expect(error.status).toBe(0);
  });

  it("maps an abort to 408", async () => {
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    const c = new CommerceBridgeClient({
      apiKey: API_KEY,
      apiRoot: "https://api.test",
      maxRetries: 0,
      sleepImpl: async () => undefined,
      fetchImpl: (async () => {
        throw abort;
      }) as never,
    });
    const error = await c.getJob("j").catch((e) => e);
    expect(error.status).toBe(408);
    expect(error.message).toContain("timed out");
  });

  it("does not retry a plain DELETE on a network error", async () => {
    let attempts = 0;
    const c = new CommerceBridgeClient({
      apiKey: API_KEY,
      apiRoot: "https://api.test",
      sleepImpl: async () => undefined,
      fetchImpl: (async () => {
        attempts += 1;
        throw new Error("ECONNRESET");
      }) as never,
    });
    await expect(c.deleteConnection("conn_1")).rejects.toThrow();
    expect(attempts).toBe(1);
  });
});
