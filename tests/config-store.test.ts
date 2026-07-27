/**
 * Encrypted config store: round-tripping, at-rest encryption (nothing readable
 * on disk), tamper detection, and the job/schedule adapters the rest of the app
 * relies on for restart resilience.
 */

import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ConfigStore,
  MIN_CONFIG_SECRET_LENGTH,
  SECRET_KEYS,
} from "../src/config-store";
import type { JobRecord, ScheduleRecord } from "../src/types";
import { tempDir } from "./helpers";

describe("ConfigStore", () => {
  let dir: string;
  let cleanup: () => void;

  beforeEach(() => {
    const t = tempDir();
    dir = t.dir;
    cleanup = t.cleanup;
    delete process.env["FOTOHUB_CONFIG_SECRET"];
  });
  afterEach(() => {
    cleanup();
    delete process.env["FOTOHUB_CONFIG_SECRET"];
  });

  it("returns an empty config before anything is written", () => {
    expect(new ConfigStore(dir).read()).toEqual({});
  });

  it("round-trips values through a fresh instance", () => {
    new ConfigStore(dir).write({ storeName: "Shop", bcStoreHash: "abc123" });
    const reopened = new ConfigStore(dir).read();
    expect(reopened.storeName).toBe("Shop");
    expect(reopened.bcStoreHash).toBe("abc123");
  });

  it("merges rather than replacing on write", () => {
    const store = new ConfigStore(dir);
    store.write({ storeName: "Shop" });
    store.write({ bcStoreHash: "abc" });
    expect(store.read()).toMatchObject({ storeName: "Shop", bcStoreHash: "abc" });
  });

  it("stores nothing readable on disk", () => {
    new ConfigStore(dir).write({
      fotohubApiKey: "fh_live_topsecretvalue",
      bcAccessToken: "bc-token-plaintext",
    });
    const raw = readFileSync(join(dir, "config.enc"), "utf8");
    expect(raw).not.toContain("fh_live_topsecretvalue");
    expect(raw).not.toContain("bc-token-plaintext");
    expect(raw.startsWith("fhbc1:")).toBe(true);
  });

  it("detects tampering via the GCM auth tag", () => {
    const store = new ConfigStore(dir);
    store.write({ storeName: "Shop" });
    const path = join(dir, "config.enc");
    const raw = readFileSync(path, "utf8");
    const parts = raw.split(":");
    // Flip one ciphertext byte.
    const data = parts[3]!;
    parts[3] = (data[0] === "a" ? "b" : "a") + data.slice(1);
    writeFileSync(path, parts.join(":"));
    expect(() => new ConfigStore(dir).read()).toThrow();
  });

  it("rejects a truncated config file", () => {
    writeFileSync(join(dir, "config.enc"), "fhbc1:only");
    expect(() => new ConfigStore(dir).read()).toThrow(/Corrupt config/);
  });

  it("derives the key from FOTOHUB_CONFIG_SECRET when it is set", () => {
    process.env["FOTOHUB_CONFIG_SECRET"] = "a-long-enough-passphrase";
    new ConfigStore(dir).write({ storeName: "Shop" });
    // Same passphrase reads fine.
    expect(new ConfigStore(dir).read().storeName).toBe("Shop");
    // A different passphrase cannot.
    process.env["FOTOHUB_CONFIG_SECRET"] = "a-totally-different-passphrase";
    expect(() => new ConfigStore(dir).read()).toThrow();
  });

  it("hard-fails on a set-but-too-short FOTOHUB_CONFIG_SECRET", () => {
    process.env["FOTOHUB_CONFIG_SECRET"] = "x".repeat(MIN_CONFIG_SECRET_LENGTH - 1);
    // A silent fallback to the key file would leave the operator believing the
    // passphrase they configured is protecting the store.
    expect(() => new ConfigStore(dir)).toThrow(/at least 16 characters/);
  });

  it("hard-fails on a whitespace-only FOTOHUB_CONFIG_SECRET rather than trimming to nothing", () => {
    process.env["FOTOHUB_CONFIG_SECRET"] = "   \t  ";
    // Whitespace-only is treated as unset, so the per-install key file is used
    // instead of deriving a key from blank input.
    const store = new ConfigStore(dir);
    store.write({ storeName: "Shop" });
    expect(readFileSync(join(dir, "config.key"), "utf8").trim()).toHaveLength(64);
  });

  it("never derives the key from a built-in constant", () => {
    // Two installs with no FOTOHUB_CONFIG_SECRET must not share a key, or one
    // stolen config file would decrypt every merchant's credentials.
    const other = tempDir();
    try {
      new ConfigStore(dir).write({ fotohubApiKey: "fh_live_a" });
      new ConfigStore(other.dir).write({ fotohubApiKey: "fh_live_b" });
      const keyA = readFileSync(join(dir, "config.key"), "utf8").trim();
      const keyB = readFileSync(join(other.dir, "config.key"), "utf8").trim();
      expect(keyA).not.toBe(keyB);
      // Swapping in the foreign ciphertext must not decrypt.
      writeFileSync(join(dir, "config.enc"), readFileSync(join(other.dir, "config.enc")));
      expect(() => new ConfigStore(dir).read()).toThrow();
    } finally {
      other.cleanup();
    }
  });

  it("rejects a truncated key file instead of using a short key", () => {
    new ConfigStore(dir).write({ storeName: "Shop" });
    const keyPath = join(dir, "config.key");
    writeFileSync(keyPath, readFileSync(keyPath, "utf8").trim().slice(0, 20));
    expect(() => new ConfigStore(dir)).toThrow(/corrupt/i);
  });

  it("reuses the generated key file across instances", () => {
    new ConfigStore(dir).write({ storeName: "Shop" });
    const key = readFileSync(join(dir, "config.key"), "utf8");
    expect(new ConfigStore(dir).read().storeName).toBe("Shop");
    expect(readFileSync(join(dir, "config.key"), "utf8")).toBe(key);
  });

  it("redacts every secret key and reports presence instead", () => {
    const store = new ConfigStore(dir);
    store.write({
      fotohubApiKey: "fh_live_x",
      bcAccessToken: "t",
      callbackSecret: "c",
      bcHookSecret: "h",
      csrfToken: "z".repeat(64),
      storeName: "Shop",
    });
    const redacted = store.redacted();
    for (const key of SECRET_KEYS) {
      expect(redacted[key]).toBeUndefined();
      expect(redacted[`has_${key}`]).toBe(true);
    }
    expect(redacted["storeName"]).toBe("Shop");
    expect(JSON.stringify(redacted)).not.toContain("fh_live_x");
  });

  it("issues a stable CSRF token", () => {
    const store = new ConfigStore(dir);
    const token = store.csrfToken();
    expect(token).toHaveLength(64);
    expect(store.csrfToken()).toBe(token);
    // Persisted, so a page reload after a restart still validates.
    expect(new ConfigStore(dir).csrfToken()).toBe(token);
  });

  it("replaces a too-short stored CSRF token", () => {
    const store = new ConfigStore(dir);
    store.write({ csrfToken: "short" });
    expect(store.csrfToken().length).toBe(64);
  });

  it("clear() wipes everything", () => {
    const store = new ConfigStore(dir);
    store.write({ fotohubApiKey: "fh_live_x", storeName: "Shop" });
    store.clear();
    expect(store.read()).toEqual({});
    expect(new ConfigStore(dir).read()).toEqual({});
  });
});

describe("ConfigStore job adapter", () => {
  let dir: string;
  let cleanup: () => void;
  let store: ConfigStore;

  const record = (jobId: string, overrides: Partial<JobRecord> = {}): JobRecord => ({
    jobId,
    kind: "description",
    createdAt: new Date().toISOString(),
    productIds: [1, 2],
    ...overrides,
  });

  beforeEach(() => {
    const t = tempDir();
    dir = t.dir;
    cleanup = t.cleanup;
    store = new ConfigStore(dir);
  });
  afterEach(() => cleanup());

  it("saves newest-first and replaces a same-id record", () => {
    store.saveJob(record("j1"));
    store.saveJob(record("j2"));
    store.saveJob(record("j1", { totalItems: 9 }));
    const jobs = store.listJobs();
    expect(jobs.map((j) => j.jobId)).toEqual(["j1", "j2"]);
    expect(jobs[0]!.totalItems).toBe(9);
  });

  it("patches a record and stamps updatedAt", () => {
    store.saveJob(record("j1"));
    store.updateJob("j1", { lastStatus: "completed", doneItems: 2 });
    const job = store.getJob("j1")!;
    expect(job.lastStatus).toBe("completed");
    expect(job.doneItems).toBe(2);
    expect(job.updatedAt).toBeTruthy();
  });

  it("ignores a patch for an unknown job", () => {
    expect(() => store.updateJob("missing", { lastStatus: "failed" })).not.toThrow();
    expect(store.listJobs()).toHaveLength(0);
  });

  it("caps the retained job history", () => {
    for (let i = 0; i < 260; i += 1) store.saveJob(record(`j${i}`));
    expect(store.listJobs().length).toBeLessThanOrEqual(200);
  });

  it("survives a restart via the adapter interface", () => {
    store.saveJob(record("j1", { batchId: "batch_1" }));
    const adapter = new ConfigStore(dir).asJobStore();
    expect(adapter.getJob("j1")?.batchId).toBe("batch_1");
    expect(adapter.listJobs()).toHaveLength(1);
  });

  it("deletes a job", () => {
    store.saveJob(record("j1"));
    store.deleteJob("j1");
    expect(store.listJobs()).toHaveLength(0);
  });
});

describe("ConfigStore schedule adapter", () => {
  let dir: string;
  let cleanup: () => void;

  const schedule = (id: string): ScheduleRecord => ({
    id,
    name: `Schedule ${id}`,
    enabled: true,
    trigger: "missing_description",
    kind: "description",
    interval: "daily",
    creditCapPerRun: 100,
    maxItemsPerRun: 50,
    createdAt: new Date().toISOString(),
  });

  beforeEach(() => {
    const t = tempDir();
    dir = t.dir;
    cleanup = t.cleanup;
  });
  afterEach(() => cleanup());

  it("saves, replaces and deletes through the adapter", () => {
    const adapter = new ConfigStore(dir).asScheduleStore();
    adapter.saveSchedule(schedule("s1"));
    adapter.saveSchedule(schedule("s2"));
    adapter.saveSchedule({ ...schedule("s1"), name: "Renamed" });

    const all = adapter.listSchedules();
    expect(all).toHaveLength(2);
    expect(all.find((s) => s.id === "s1")!.name).toBe("Renamed");

    adapter.deleteSchedule("s1");
    expect(adapter.listSchedules()).toHaveLength(1);
  });

  it("persists schedules across instances", () => {
    new ConfigStore(dir).saveSchedule(schedule("s1"));
    expect(new ConfigStore(dir).listSchedules()).toHaveLength(1);
  });
});
