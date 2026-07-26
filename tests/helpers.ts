/**
 * Shared test doubles. Nothing here touches the network or a real filesystem
 * path outside a per-test temp dir.
 */

import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { FetchLike, RawFetchLike } from "../src/types";

export interface StubResponse {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

/**
 * Scripted fetch: hands back queued responses in order and records every call.
 * A function response lets a test react to the request it just received.
 */
export class FetchStub {
  readonly calls: RecordedCall[] = [];
  private readonly queue: Array<StubResponse | ((call: RecordedCall) => StubResponse)> = [];
  private fallback: StubResponse | null = null;

  /** Queue one response. */
  push(response: StubResponse | ((call: RecordedCall) => StubResponse)): this {
    this.queue.push(response);
    return this;
  }

  /** Queue the same response n times. */
  pushMany(n: number, response: StubResponse): this {
    for (let i = 0; i < n; i += 1) this.queue.push(response);
    return this;
  }

  /** Response used once the queue is drained (instead of throwing). */
  setFallback(response: StubResponse): this {
    this.fallback = response;
    return this;
  }

  get fetch(): FetchLike {
    return (async (url, init) => {
      const call: RecordedCall = {
        url,
        method: init?.method ?? "GET",
        headers: init?.headers ?? {},
        body: typeof init?.body === "string" ? init.body : undefined,
      };
      this.calls.push(call);
      const next = this.queue.shift() ?? this.fallback;
      if (!next) {
        throw new Error(`FetchStub: unexpected ${call.method} ${url} (queue empty)`);
      }
      const spec = typeof next === "function" ? next(call) : next;
      return makeResponse(spec);
    }) as FetchLike;
  }

  get rawFetch(): RawFetchLike {
    return (async (url, init) => {
      const call: RecordedCall = {
        url,
        method: init?.method ?? "GET",
        headers: init?.headers ?? {},
        body: typeof init?.body === "string" ? init.body : "[binary]",
      };
      this.calls.push(call);
      const next = this.queue.shift() ?? this.fallback;
      if (!next) throw new Error(`FetchStub: unexpected raw ${call.method} ${url}`);
      const spec = typeof next === "function" ? next(call) : next;
      return makeResponse(spec);
    }) as RawFetchLike;
  }

  /** Requests recorded so far, as "METHOD /path". */
  summary(): string[] {
    return this.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`);
  }

  get pending(): number {
    return this.queue.length;
  }
}

function makeResponse(spec: StubResponse): {
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
} {
  const status = spec.status ?? 200;
  const lower = new Map<string, string>();
  for (const [key, value] of Object.entries(spec.headers ?? {})) {
    lower.set(key.toLowerCase(), value);
  }
  const text =
    spec.body === undefined
      ? ""
      : typeof spec.body === "string"
        ? spec.body
        : JSON.stringify(spec.body);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name: string) => lower.get(name.toLowerCase()) ?? null },
    text: async () => text,
  };
}

/** Rate-limit headers in BigCommerce's shape. */
export function rateHeaders(left: number, resetMs: number, quota = 150): Record<string, string> {
  return {
    "X-Rate-Limit-Requests-Left": String(left),
    "X-Rate-Limit-Time-Reset-Ms": String(resetMs),
    "X-Rate-Limit-Requests-Quota": String(quota),
    "X-Rate-Limit-Time-Window-Ms": "30000",
  };
}

/** Sleep recorder — asserts on backoff without spending wall-clock time. */
export function sleepSpy(): { sleep: (ms: number) => Promise<void>; waits: number[] } {
  const waits: number[] = [];
  return {
    waits,
    sleep: async (ms: number) => {
      waits.push(ms);
    },
  };
}

/** Per-test temp directory, auto-cleaned by the returned function. */
export function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "fhbc-test-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
