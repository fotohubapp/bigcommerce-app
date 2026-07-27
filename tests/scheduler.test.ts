/**
 * Scheduler: due-ness, the per-run credit cap (which is the only thing standing
 * between an enabled schedule and an unbounded spend), candidate filters and
 * last-run bookkeeping.
 */

import { describe, expect, it, beforeEach } from "vitest";
import {
  DEFAULT_CREDIT_CAP_PER_RUN,
  MAX_CREDIT_CAP_PER_RUN,
  Scheduler,
  TRIGGER_DEFAULTS,
} from "../src/scheduler";
import type { ScheduleStore } from "../src/scheduler";
import type { BigCommerceClient } from "../src/bc-client";
import type { CommerceBridgeClient } from "../src/bridge-client";
import type { Workflows } from "../src/workflows";
import type {
  EstimateRequest,
  EstimateResponse,
  ProductQuery,
  ScheduleRecord,
} from "../src/types";

class MemoryScheduleStore implements ScheduleStore {
  records: ScheduleRecord[] = [];
  listSchedules(): ScheduleRecord[] {
    return this.records.map((r) => ({ ...r }));
  }
  saveSchedule(record: ScheduleRecord): void {
    this.records = [...this.records.filter((r) => r.id !== record.id), { ...record }];
  }
  deleteSchedule(id: string): void {
    this.records = this.records.filter((r) => r.id !== id);
  }
}

interface Harness {
  scheduler: Scheduler;
  store: MemoryScheduleStore;
  queries: ProductQuery[];
  estimates: EstimateRequest[];
  submissions: Array<{ kind: string; productIds: number[]; options: Record<string, unknown> }>;
  setCandidates: (ids: number[]) => void;
  setCost: (perItem: number, available: number) => void;
  failSubmit: (message: string) => void;
  failScan: (message: string) => void;
  advance: (ms: number) => void;
  now: () => number;
}

function harness(): Harness {
  let clock = 1_700_000_000_000;
  let candidates: number[] = [];
  let perItem = 2;
  let available = 10_000;
  let submitError: string | null = null;
  let scanError: string | null = null;
  const queries: ProductQuery[] = [];
  const estimates: EstimateRequest[] = [];
  const submissions: Harness["submissions"] = [];
  const store = new MemoryScheduleStore();

  const bc = {
    async collectProductIds(query: ProductQuery, cap: number) {
      queries.push(query);
      if (scanError) throw new Error(scanError);
      const ids = candidates.slice(0, cap);
      return { ids, truncated: ids.length < candidates.length };
    },
  } as unknown as BigCommerceClient;

  const bridge = {
    async estimate(req: EstimateRequest): Promise<EstimateResponse> {
      estimates.push(req);
      const total = perItem * req.num_items;
      return {
        credits_per_item: perItem,
        total_credits: total,
        available_credits: available,
        sufficient: total <= available,
      };
    },
  } as unknown as CommerceBridgeClient;

  const workflows = {
    async runJob(
      kind: string,
      selector: { productIds?: number[] },
      options: Record<string, unknown>
    ) {
      if (submitError) throw new Error(submitError);
      const productIds = selector.productIds ?? [];
      submissions.push({ kind, productIds, options });
      return {
        batchId: "batch_1",
        kind,
        handles: [{ jobId: "job_1" }],
        totalItems: productIds.length,
        estimatedCredits: perItem * productIds.length,
      };
    },
  } as unknown as Workflows;

  return {
    scheduler: new Scheduler({ bc, bridge, workflows, store, now: () => clock }),
    store,
    queries,
    estimates,
    submissions,
    setCandidates: (ids) => {
      candidates = ids;
    },
    setCost: (p, a) => {
      perItem = p;
      available = a;
    },
    failSubmit: (message) => {
      submitError = message;
    },
    failScan: (message) => {
      scanError = message;
    },
    advance: (ms) => {
      clock += ms;
    },
    now: () => clock,
  };
}

describe("Scheduler CRUD", () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  it("creates a schedule with the trigger's default job kind", () => {
    const record = h.scheduler.create({
      name: "Fill descriptions",
      trigger: "missing_description",
      interval: "daily",
    });
    expect(record.kind).toBe(TRIGGER_DEFAULTS.missing_description.kind);
    expect(record.enabled).toBe(true);
    expect(record.creditCapPerRun).toBe(DEFAULT_CREDIT_CAP_PER_RUN);
    expect(record.id).toMatch(/^sch_/);
    expect(record.nextRunAt).toBeTruthy();
  });

  it("rejects a blank name and unknown enums", () => {
    expect(() =>
      h.scheduler.create({ name: "  ", trigger: "missing_description", interval: "daily" })
    ).toThrow(/name is required/);
    expect(() =>
      h.scheduler.create({ name: "x", trigger: "bogus" as never, interval: "daily" })
    ).toThrow(/Unknown trigger/);
    expect(() =>
      h.scheduler.create({ name: "x", trigger: "missing_description", interval: "yearly" as never })
    ).toThrow(/Unknown interval/);
  });

  it("clamps the credit cap and item count into a safe range", () => {
    const low = h.scheduler.create({
      name: "a",
      trigger: "missing_description",
      interval: "daily",
      creditCapPerRun: -50,
      maxItemsPerRun: 0,
    });
    expect(low.creditCapPerRun).toBeGreaterThanOrEqual(1);
    expect(low.maxItemsPerRun).toBeGreaterThanOrEqual(1);

    const high = h.scheduler.create({
      name: "b",
      trigger: "missing_description",
      interval: "daily",
      creditCapPerRun: 10_000_000,
      maxItemsPerRun: 999_999,
    });
    expect(high.creditCapPerRun).toBe(MAX_CREDIT_CAP_PER_RUN);
    expect(high.maxItemsPerRun).toBe(500);
  });

  it("updates, toggles and deletes", () => {
    const created = h.scheduler.create({
      name: "a",
      trigger: "missing_description",
      interval: "daily",
    });
    const updated = h.scheduler.update(created.id, { name: "renamed", interval: "weekly" });
    expect(updated.name).toBe("renamed");
    expect(updated.interval).toBe("weekly");

    expect(h.scheduler.setEnabled(created.id, false).enabled).toBe(false);
    h.scheduler.delete(created.id);
    expect(h.scheduler.list()).toHaveLength(0);
  });

  it("throws for an unknown id on update", () => {
    expect(() => h.scheduler.update("sch_missing", { name: "x" })).toThrow(/not found/);
  });
});

describe("Scheduler due-ness", () => {
  it("is due when it has never run, then only after the interval", () => {
    const h = harness();
    const record = h.scheduler.create({
      name: "hourly",
      trigger: "missing_description",
      interval: "hourly",
    });
    expect(h.scheduler.isDue(record)).toBe(true);

    const ran: ScheduleRecord = { ...record, lastRunAt: new Date(h.now()).toISOString() };
    expect(h.scheduler.isDue(ran)).toBe(false);
    h.advance(59 * 60 * 1000);
    expect(h.scheduler.isDue(ran)).toBe(false);
    h.advance(2 * 60 * 1000);
    expect(h.scheduler.isDue(ran)).toBe(true);
  });

  it("is never due while disabled", () => {
    const h = harness();
    const record = h.scheduler.create({
      name: "off",
      trigger: "missing_description",
      interval: "hourly",
      enabled: false,
    });
    expect(h.scheduler.isDue(record)).toBe(false);
  });

  it("treats an unparseable lastRunAt as due", () => {
    const h = harness();
    const record = h.scheduler.create({
      name: "x",
      trigger: "missing_description",
      interval: "daily",
    });
    expect(h.scheduler.isDue({ ...record, lastRunAt: "not-a-date" })).toBe(true);
  });
});

describe("Scheduler candidate filters", () => {
  it("builds a description filter that only fetches what it needs", () => {
    const h = harness();
    const record = h.scheduler.create({
      name: "x",
      trigger: "missing_description",
      interval: "daily",
    });
    const filter = h.scheduler.buildFilter(record);
    expect(filter.maxDescriptionLength).toBeGreaterThan(0);
    expect(filter.include).toEqual([]);
    expect(filter.includeFields).toContain("description");
  });

  it("builds an alt-text filter that requires an image", () => {
    const h = harness();
    const record = h.scheduler.create({
      name: "x",
      trigger: "missing_alt_text",
      interval: "daily",
    });
    const filter = h.scheduler.buildFilter(record);
    expect(filter.missingAltText).toBe(true);
    expect(filter.requireImage).toBe(true);
    expect(filter.include).toContain("images");
  });

  it("scopes new_products to changes since the last run", () => {
    const h = harness();
    const record = h.scheduler.create({
      name: "x",
      trigger: "new_products",
      interval: "daily",
    });
    const lastRunAt = "2026-07-01T00:00:00.000Z";
    const filter = h.scheduler.buildFilter({ ...record, lastRunAt });
    expect(filter.dateModifiedMin).toBe(lastRunAt);
  });

  it("carries a category restriction into the filter", () => {
    const h = harness();
    const record = h.scheduler.create({
      name: "x",
      trigger: "missing_description",
      interval: "daily",
      categories: [7, 8],
    });
    expect(h.scheduler.buildFilter(record).categories).toEqual([7, 8]);
  });
});

describe("Scheduler run and credit cap", () => {
  let h: Harness;
  let id: string;

  beforeEach(() => {
    h = harness();
    id = h.scheduler.create({
      name: "run",
      trigger: "missing_description",
      interval: "daily",
      creditCapPerRun: 100,
      maxItemsPerRun: 200,
    }).id;
  });

  it("skips a run with no candidates and records it", async () => {
    h.setCandidates([]);
    const result = await h.scheduler.runNow(id);
    expect(result.ran).toBe(false);
    expect(result.status).toBe("skipped");
    expect(h.store.records[0]!.lastRunStatus).toBe("skipped");
    expect(h.store.records[0]!.lastRunAt).toBeTruthy();
  });

  it("submits every candidate when the cap allows", async () => {
    h.setCandidates([1, 2, 3]);
    h.setCost(2, 10_000);
    const result = await h.scheduler.runNow(id);
    expect(result.status).toBe("ok");
    expect(result.submitted).toBe(3);
    expect(h.submissions[0]!.productIds).toEqual([1, 2, 3]);
  });

  it("trims the batch to the per-run credit cap instead of overspending", async () => {
    // 100-credit cap at 10 credits/item = 10 items, out of 50 candidates.
    h.setCandidates(Array.from({ length: 50 }, (_, i) => i + 1));
    h.setCost(10, 10_000);

    const result = await h.scheduler.runNow(id);
    expect(result.status).toBe("capped");
    expect(result.candidates).toBe(50);
    expect(result.submitted).toBe(10);
    expect(h.submissions[0]!.productIds).toHaveLength(10);
    expect(h.store.records[0]!.lastRunDetail).toContain("credit cap");
  });

  it("trims to the available balance when it is below the cap", async () => {
    h.setCandidates([1, 2, 3, 4, 5]);
    // Cap allows 50 items; balance only covers 3.
    h.setCost(2, 6);
    const result = await h.scheduler.runNow(id);
    expect(result.submitted).toBe(3);
  });

  it("submits nothing when even one item exceeds the cap", async () => {
    h.setCandidates([1, 2, 3]);
    h.setCost(500, 10_000); // one item costs 500, cap is 100
    const result = await h.scheduler.runNow(id);
    expect(result.ran).toBe(false);
    expect(result.status).toBe("capped");
    expect(result.submitted).toBe(0);
    expect(h.submissions).toHaveLength(0);
    expect(h.store.records[0]!.lastRunDetail).toContain("above the 100-credit per-run cap");
  });

  it("submits nothing when the balance cannot cover one item", async () => {
    h.setCandidates([1]);
    h.setCost(50, 10);
    const result = await h.scheduler.runNow(id);
    expect(result.status).toBe("capped");
    expect(h.submissions).toHaveLength(0);
    expect(h.store.records[0]!.lastRunDetail).toContain("balance 10 credits");
  });

  it("submits exactly the number of items the cap pays for, with none left over", async () => {
    // 100-credit cap at 25 credits/item is exactly 4 items: an off-by-one here
    // is a real overspend, not a rounding detail.
    h.setCandidates([1, 2, 3, 4, 5]);
    h.setCost(25, 10_000);
    const result = await h.scheduler.runNow(id);
    expect(result.submitted).toBe(4);
    expect(result.estimated_credits).toBe(100);
  });

  it("rounds a fractional per-item cost down rather than spending over the cap", async () => {
    h.setCandidates(Array.from({ length: 20 }, (_, i) => i + 1));
    // 100 / 30 = 3.33 items -> 3, because a 4th would cost 120.
    h.setCost(30, 10_000);
    const result = await h.scheduler.runNow(id);
    expect(result.submitted).toBe(3);
    expect(result.estimated_credits!).toBeLessThanOrEqual(100);
  });

  it("treats a zero per-item estimate as one credit instead of dividing by zero", async () => {
    h.setCandidates([1, 2, 3]);
    // A 0 would make floor(cap/perItem) Infinity and the batch unbounded.
    h.setCost(0, 10_000);
    const result = await h.scheduler.runNow(id);
    expect(result.status).toBe("ok");
    expect(result.submitted).toBe(3);
    expect(h.estimates[0]!.num_items).toBe(3);
  });

  it("caps against the clamped stored value, not the raw one the caller asked for", async () => {
    h.scheduler.update(id, { creditCapPerRun: 10_000_000 });
    h.setCandidates(Array.from({ length: 40 }, (_, i) => i + 1));
    h.setCost(MAX_CREDIT_CAP_PER_RUN / 10, 10_000_000);
    const result = await h.scheduler.runNow(id);
    // MAX cap / (MAX/10) = 10 items, regardless of the oversized request.
    expect(result.submitted).toBe(10);
  });

  it("applies the default cap when the stored record carries no cap", async () => {
    // A record written by an older version has no creditCapPerRun; it must not
    // become an uncapped run.
    h.store.records = h.store.records.map((r) => {
      const { creditCapPerRun: _dropped, ...rest } = r;
      return rest as ScheduleRecord;
    });
    h.setCandidates(Array.from({ length: 100 }, (_, i) => i + 1));
    h.setCost(20, 1_000_000);
    const result = await h.scheduler.runNow(id);
    expect(result.submitted).toBe(DEFAULT_CREDIT_CAP_PER_RUN / 20);
    expect(result.status).toBe("capped");
  });

  it("counts only the submitted items against the estimate, not every candidate", async () => {
    h.setCandidates(Array.from({ length: 50 }, (_, i) => i + 1));
    h.setCost(10, 10_000);
    const result = await h.scheduler.runNow(id);
    // The estimate is asked about the full candidate set (to learn the unit
    // price), but the spend recorded is for the trimmed batch only.
    expect(h.estimates[0]!.num_items).toBe(50);
    expect(h.store.records[0]!.totalCreditsSpent).toBe(100);
  });

  it("does not add to the credit total on a capped no-submit run", async () => {
    h.setCandidates([1]);
    h.setCost(500, 10_000);
    await h.scheduler.runNow(id);
    expect(h.store.records[0]!.totalCreditsSpent).toBe(0);
  });

  it("records a scan failure without submitting", async () => {
    h.failScan("catalog unavailable");
    const result = await h.scheduler.runNow(id);
    expect(result.status).toBe("error");
    expect(h.store.records[0]!.lastRunDetail).toContain("catalog unavailable");
    expect(h.submissions).toHaveLength(0);
  });

  it("records an estimate failure without submitting", async () => {
    h.setCandidates([1]);
    const broken = harness();
    const brokenId = broken.scheduler.create({
      name: "x",
      trigger: "missing_description",
      interval: "daily",
    }).id;
    broken.setCandidates([1]);
    // Force the estimate to throw.
    (broken.scheduler as unknown as { bridge: { estimate: () => Promise<never> } }).bridge = {
      estimate: async () => {
        throw new Error("estimate down");
      },
    };
    const result = await broken.scheduler.runNow(brokenId);
    expect(result.status).toBe("error");
    expect(broken.store.records[0]!.lastRunDetail).toContain("estimate down");
  });

  it("records a submit failure", async () => {
    h.setCandidates([1, 2]);
    h.failSubmit("bridge rejected");
    const result = await h.scheduler.runNow(id);
    expect(result.status).toBe("error");
    expect(h.store.records[0]!.lastRunDetail).toContain("bridge rejected");
  });

  it("tags the job with the schedule id and a per-run idempotency salt", async () => {
    h.setCandidates([1]);
    const options = (await h.scheduler.runNow(id), h.submissions[0]!.options);
    expect(options["scheduleId"]).toBe(id);
    expect(String(options["idempotencySalt"])).toContain(id);
  });

  it("uses a fresh salt on each run so a legitimate repeat is not deduped", async () => {
    h.setCandidates([1]);
    await h.scheduler.runNow(id);
    h.advance(24 * 60 * 60 * 1000 + 1);
    await h.scheduler.runNow(id);
    expect(h.submissions).toHaveLength(2);
    expect(h.submissions[0]!.options["idempotencySalt"]).not.toBe(
      h.submissions[1]!.options["idempotencySalt"]
    );
  });

  it("accumulates the committed credits across runs", async () => {
    h.setCandidates([1, 2]);
    h.setCost(2, 10_000);
    await h.scheduler.runNow(id);
    h.advance(24 * 60 * 60 * 1000 + 1);
    await h.scheduler.runNow(id);
    expect(h.store.records[0]!.totalCreditsSpent).toBe(8);
  });

  it("throws for an unknown schedule id", async () => {
    await expect(h.scheduler.runNow("sch_missing")).rejects.toThrow(/not found/);
  });
});

describe("Scheduler.tick", () => {
  it("runs only due, enabled schedules", async () => {
    const h = harness();
    h.setCandidates([1]);
    const due = h.scheduler.create({
      name: "due",
      trigger: "missing_description",
      interval: "hourly",
    });
    h.scheduler.create({
      name: "disabled",
      trigger: "missing_alt_text",
      interval: "hourly",
      enabled: false,
    });

    const results = await h.scheduler.tick();
    expect(results).toHaveLength(1);
    expect(results[0]!.schedule_id).toBe(due.id);
  });

  it("is a no-op on the second tick inside the interval", async () => {
    const h = harness();
    h.setCandidates([1]);
    h.scheduler.create({ name: "x", trigger: "missing_description", interval: "daily" });
    expect(await h.scheduler.tick()).toHaveLength(1);
    expect(await h.scheduler.tick()).toHaveLength(0);
    h.advance(24 * 60 * 60 * 1000 + 1);
    expect(await h.scheduler.tick()).toHaveLength(1);
  });

  it("stop() is safe when start() was never called", () => {
    const h = harness();
    expect(() => h.scheduler.stop()).not.toThrow();
  });
});
