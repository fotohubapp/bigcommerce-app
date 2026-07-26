/**
 * Recurring jobs.
 *
 * A schedule is a saved trigger ("products with no description",
 * "images missing alt text", "products added since the last run") plus the job
 * settings to run against whatever it finds. Every run is bounded by a credit
 * cap: the scheduler asks the bridge to estimate first and trims the candidate
 * list until the estimate fits, rather than spending past the cap.
 *
 * There is no cron dependency. `tick()` is idempotent and cheap, so it can be
 * driven by a setInterval inside the app process or by an external cron hitting
 * POST /api/schedules/tick.
 */

import { randomUUID } from "crypto";
import { BigCommerceClient } from "./bc-client";
import { CommerceBridgeClient } from "./bridge-client";
import {
  JobKind,
  JobOptions,
  ProductQuery,
  ScheduleInterval,
  ScheduleRecord,
  ScheduleRunResult,
  ScheduleTrigger,
} from "./types";
import { Workflows } from "./workflows";

const INTERVAL_MS: Record<ScheduleInterval, number> = {
  hourly: 60 * 60 * 1000,
  daily: 24 * 60 * 60 * 1000,
  weekly: 7 * 24 * 60 * 60 * 1000,
};

/** A thin description is anything under this many plain-text characters. */
const THIN_DESCRIPTION_CHARS = 120;
export const DEFAULT_CREDIT_CAP_PER_RUN = 200;
export const DEFAULT_MAX_ITEMS_PER_RUN = 100;
/** Hard ceiling regardless of what a merchant types into the form. */
export const MAX_CREDIT_CAP_PER_RUN = 5000;

/** Trigger -> the product filter it scans for, and the job it implies. */
export const TRIGGER_DEFAULTS: Record<
  ScheduleTrigger,
  { kind: JobKind; describe: string }
> = {
  missing_description: {
    kind: "description",
    describe: "products whose description is empty or very short",
  },
  missing_alt_text: {
    kind: "alt_text",
    describe: "products with at least one image missing alt text",
  },
  missing_images: {
    kind: "image_generate",
    describe: "products with no product photo",
  },
  new_products: {
    kind: "complete_listing",
    describe: "products created since the last run",
  },
};

export interface ScheduleStore {
  listSchedules(): ScheduleRecord[];
  saveSchedule(record: ScheduleRecord): void;
  deleteSchedule(id: string): void;
}

export interface SchedulerConfig {
  bc: BigCommerceClient;
  bridge: CommerceBridgeClient;
  workflows: Workflows;
  store: ScheduleStore;
  logger?: (level: "debug" | "warn" | "error", message: string, meta?: unknown) => void;
  /** Injectable clock (tests). */
  now?: () => number;
}

export interface CreateScheduleInput {
  name: string;
  trigger: ScheduleTrigger;
  interval: ScheduleInterval;
  kind?: JobKind;
  enabled?: boolean;
  creditCapPerRun?: number;
  maxItemsPerRun?: number;
  model?: string;
  presetSlug?: string;
  options?: JobOptions;
  categories?: number[];
}

export class Scheduler {
  private readonly bc: BigCommerceClient;
  private readonly bridge: CommerceBridgeClient;
  private readonly workflows: Workflows;
  private readonly store: ScheduleStore;
  private readonly logger: SchedulerConfig["logger"];
  private readonly now: () => number;
  /** Guards against two ticks overlapping in-process. */
  private running = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(config: SchedulerConfig) {
    this.bc = config.bc;
    this.bridge = config.bridge;
    this.workflows = config.workflows;
    this.store = config.store;
    this.logger = config.logger;
    this.now = config.now ?? (() => Date.now());
  }

  /* ---------------------------------------------------------------- */
  /* CRUD                                                             */
  /* ---------------------------------------------------------------- */

  list(): ScheduleRecord[] {
    return this.store
      .listSchedules()
      .map((record) => ({ ...record, nextRunAt: this.nextRunAt(record) }));
  }

  get(id: string): ScheduleRecord | undefined {
    const record = this.store.listSchedules().find((s) => s.id === id);
    return record ? { ...record, nextRunAt: this.nextRunAt(record) } : undefined;
  }

  create(input: CreateScheduleInput): ScheduleRecord {
    const name = input.name?.trim();
    if (!name) throw new Error("Schedule name is required");
    if (!TRIGGER_DEFAULTS[input.trigger]) {
      throw new Error(`Unknown trigger: ${input.trigger}`);
    }
    if (!INTERVAL_MS[input.interval]) {
      throw new Error(`Unknown interval: ${input.interval}`);
    }
    const record: ScheduleRecord = {
      id: `sch_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
      name: name.slice(0, 120),
      enabled: input.enabled ?? true,
      trigger: input.trigger,
      kind: input.kind ?? TRIGGER_DEFAULTS[input.trigger].kind,
      interval: input.interval,
      creditCapPerRun: clampCap(input.creditCapPerRun),
      maxItemsPerRun: clampItems(input.maxItemsPerRun),
      ...(input.model ? { model: input.model } : {}),
      ...(input.presetSlug ? { presetSlug: input.presetSlug } : {}),
      ...(input.options ? { options: input.options } : {}),
      ...(input.categories && input.categories.length > 0
        ? { categories: input.categories }
        : {}),
      createdAt: new Date(this.now()).toISOString(),
      totalCreditsSpent: 0,
    };
    this.store.saveSchedule(record);
    return { ...record, nextRunAt: this.nextRunAt(record) };
  }

  update(id: string, patch: Partial<CreateScheduleInput>): ScheduleRecord {
    const existing = this.store.listSchedules().find((s) => s.id === id);
    if (!existing) throw new Error(`Schedule not found: ${id}`);
    const next: ScheduleRecord = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name.trim().slice(0, 120) } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.trigger !== undefined ? { trigger: patch.trigger } : {}),
      ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
      ...(patch.interval !== undefined ? { interval: patch.interval } : {}),
      ...(patch.creditCapPerRun !== undefined
        ? { creditCapPerRun: clampCap(patch.creditCapPerRun) }
        : {}),
      ...(patch.maxItemsPerRun !== undefined
        ? { maxItemsPerRun: clampItems(patch.maxItemsPerRun) }
        : {}),
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.presetSlug !== undefined ? { presetSlug: patch.presetSlug } : {}),
      ...(patch.options !== undefined ? { options: patch.options } : {}),
      ...(patch.categories !== undefined ? { categories: patch.categories } : {}),
    };
    if (patch.trigger !== undefined && !TRIGGER_DEFAULTS[next.trigger]) {
      throw new Error(`Unknown trigger: ${next.trigger}`);
    }
    if (patch.interval !== undefined && !INTERVAL_MS[next.interval]) {
      throw new Error(`Unknown interval: ${next.interval}`);
    }
    this.store.saveSchedule(next);
    return { ...next, nextRunAt: this.nextRunAt(next) };
  }

  setEnabled(id: string, enabled: boolean): ScheduleRecord {
    return this.update(id, { enabled });
  }

  delete(id: string): void {
    this.store.deleteSchedule(id);
  }

  /* ---------------------------------------------------------------- */
  /* Due-ness                                                         */
  /* ---------------------------------------------------------------- */

  /** ISO timestamp of the next run, or now when it has never run. */
  nextRunAt(record: ScheduleRecord): string {
    if (!record.lastRunAt) return new Date(this.now()).toISOString();
    const last = Date.parse(record.lastRunAt);
    const base = Number.isFinite(last) ? last : this.now();
    return new Date(base + INTERVAL_MS[record.interval]).toISOString();
  }

  isDue(record: ScheduleRecord): boolean {
    if (!record.enabled) return false;
    if (!record.lastRunAt) return true;
    const last = Date.parse(record.lastRunAt);
    if (!Number.isFinite(last)) return true;
    return this.now() - last >= INTERVAL_MS[record.interval];
  }

  /* ---------------------------------------------------------------- */
  /* Candidate resolution                                             */
  /* ---------------------------------------------------------------- */

  /** Product filter implied by a schedule's trigger. */
  buildFilter(record: ScheduleRecord): ProductQuery {
    const base: ProductQuery = {
      limit: 250,
      ...(record.categories && record.categories.length > 0
        ? { categories: record.categories }
        : {}),
    };
    switch (record.trigger) {
      case "missing_description":
        return {
          ...base,
          include: [],
          includeFields: ["name", "description"],
          maxDescriptionLength: THIN_DESCRIPTION_CHARS,
        };
      case "missing_alt_text":
        return { ...base, include: ["images"], missingAltText: true, requireImage: true };
      case "missing_images":
        return { ...base, include: ["images"], maxImages: 1 };
      case "new_products": {
        // Only products created/modified since the last run.
        const since = record.lastRunAt
          ? record.lastRunAt
          : new Date(this.now() - INTERVAL_MS[record.interval]).toISOString();
        return {
          ...base,
          include: ["images"],
          dateModifiedMin: since,
          sort: "date_modified",
          direction: "desc",
        };
      }
      default:
        return base;
    }
  }

  /** Products this schedule would act on right now (no job submitted). */
  async findCandidates(record: ScheduleRecord): Promise<number[]> {
    const filter = this.buildFilter(record);
    const { ids } = await this.bc.collectProductIds(filter, record.maxItemsPerRun);
    return ids;
  }

  /* ---------------------------------------------------------------- */
  /* Running                                                          */
  /* ---------------------------------------------------------------- */

  /**
   * Run one schedule now, regardless of due-ness.
   *
   * Credit cap enforcement: the bridge estimate gives credits-per-item, so the
   * candidate list is trimmed to floor(cap / perItem) before submitting. If
   * even one item exceeds the cap the run is recorded as "capped" and nothing
   * is submitted.
   */
  async runNow(id: string): Promise<ScheduleRunResult> {
    const record = this.store.listSchedules().find((s) => s.id === id);
    if (!record) throw new Error(`Schedule not found: ${id}`);
    return this.execute(record);
  }

  private async execute(record: ScheduleRecord): Promise<ScheduleRunResult> {
    const startedAt = new Date(this.now()).toISOString();
    const finish = (
      result: Omit<ScheduleRunResult, "schedule_id">,
      detail?: string
    ): ScheduleRunResult => {
      this.store.saveSchedule({
        ...record,
        lastRunAt: startedAt,
        lastRunStatus: result.status,
        ...(detail ? { lastRunDetail: detail.slice(0, 300) } : {}),
        ...(result.job_id ? { lastJobId: result.job_id } : {}),
        totalCreditsSpent:
          (record.totalCreditsSpent ?? 0) + (result.estimated_credits ?? 0),
      });
      return { schedule_id: record.id, ...result };
    };

    let candidates: number[];
    try {
      candidates = await this.findCandidates(record);
    } catch (err) {
      return finish(
        { ran: false, status: "error", candidates: 0, submitted: 0 },
        `candidate scan failed: ${message(err)}`
      );
    }

    if (candidates.length === 0) {
      return finish(
        { ran: false, status: "skipped", candidates: 0, submitted: 0 },
        "nothing to do"
      );
    }

    // Cost gate.
    let perItem: number;
    let available: number;
    try {
      const estimate = await this.bridge.estimate({
        kind: record.kind,
        ...(record.model ? { model: record.model } : {}),
        num_items: candidates.length,
        ...(record.options ? { options: record.options } : {}),
      });
      perItem = estimate.credits_per_item > 0 ? estimate.credits_per_item : 1;
      available = estimate.available_credits;
    } catch (err) {
      return finish(
        {
          ran: false,
          status: "error",
          candidates: candidates.length,
          submitted: 0,
        },
        `estimate failed: ${message(err)}`
      );
    }

    const cap = clampCap(record.creditCapPerRun);
    const affordableByCap = Math.floor(cap / perItem);
    const affordableByBalance = Math.floor(available / perItem);
    const allowed = Math.max(0, Math.min(affordableByCap, affordableByBalance));

    if (allowed === 0) {
      const reason =
        affordableByCap === 0
          ? `one item costs ${perItem} credits, above the ${cap}-credit per-run cap`
          : `balance ${available} credits is below the ${perItem} credits one item costs`;
      return finish(
        {
          ran: false,
          status: "capped",
          candidates: candidates.length,
          submitted: 0,
        },
        reason
      );
    }

    const selected = candidates.slice(0, allowed);
    const capped = selected.length < candidates.length;

    try {
      const batch = await this.workflows.runJob(
        record.kind,
        { productIds: selected },
        {
          ...(record.options ?? {}),
          ...(record.model ? { model: record.model } : {}),
          ...(record.presetSlug ? { presetSlug: record.presetSlug } : {}),
          scheduleId: record.id,
          // Distinct salt per run so a legitimate repeat is not deduped.
          idempotencySalt: `${record.id}:${startedAt}`,
        }
      );
      const jobId = batch.handles[0]?.jobId;
      return finish(
        {
          ran: true,
          status: capped ? "capped" : "ok",
          candidates: candidates.length,
          submitted: selected.length,
          ...(jobId ? { job_id: jobId } : {}),
          estimated_credits: batch.estimatedCredits,
        },
        capped
          ? `submitted ${selected.length}/${candidates.length} (credit cap ${cap})`
          : `submitted ${selected.length}`
      );
    } catch (err) {
      return finish(
        {
          ran: false,
          status: "error",
          candidates: candidates.length,
          submitted: 0,
        },
        `submit failed: ${message(err)}`
      );
    }
  }

  /**
   * Run every due schedule. Safe to call frequently — non-due schedules are
   * skipped without any API call, and overlapping ticks are ignored.
   */
  async tick(): Promise<ScheduleRunResult[]> {
    if (this.running) {
      this.log("debug", "scheduler tick skipped (already running)");
      return [];
    }
    this.running = true;
    try {
      const due = this.store.listSchedules().filter((s) => this.isDue(s));
      const results: ScheduleRunResult[] = [];
      for (const record of due) {
        this.log("debug", "running schedule", { id: record.id, name: record.name });
        results.push(await this.execute(record));
      }
      return results;
    } finally {
      this.running = false;
    }
  }

  /** Start an in-process interval driving tick(). */
  start(intervalMs = 10 * 60 * 1000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch((err) =>
        this.log("error", "scheduler tick failed", { error: message(err) })
      );
    }, intervalMs);
    // Never hold the event loop open on shutdown.
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private log(
    level: "debug" | "warn" | "error",
    msg: string,
    meta?: unknown
  ): void {
    if (this.logger) this.logger(level, msg, meta);
  }
}

function clampCap(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_CREDIT_CAP_PER_RUN;
  return Math.min(MAX_CREDIT_CAP_PER_RUN, Math.max(1, Math.floor(value)));
}

function clampItems(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_ITEMS_PER_RUN;
  return Math.min(500, Math.max(1, Math.floor(value)));
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
