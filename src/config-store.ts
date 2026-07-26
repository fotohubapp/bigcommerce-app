/**
 * Encrypted local config store for the server app.
 *
 * BigCommerce store-level API accounts have no app-scoped secret vault, so
 * the server persists secrets (FOTOhub API key, BC access token,
 * connection_id, callback_secret) in an AES-256-GCM encrypted file. The
 * encryption key is derived from FOTOHUB_CONFIG_SECRET (or, as a fallback,
 * a generated key file with 0600 permissions next to the config).
 */

import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
} from "crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  chmodSync,
} from "fs";
import { dirname, join } from "path";
import { JobRecord, ScheduleRecord } from "./types";
import type { JobRecordStore } from "./workflows";
import type { ScheduleStore } from "./scheduler";

export interface StoredConfig {
  fotohubApiKey?: string;
  bcStoreHash?: string;
  bcAccessToken?: string;
  connectionId?: string;
  callbackSecret?: string;
  /** Shared secret sent as a custom header on the BigCommerce store webhooks. */
  bcHookSecret?: string;
  storeName?: string;
  storeCurrency?: string;
  /** Per-store default preset slug (feature: remember default preset). */
  defaultPresetSlug?: string;
  /** Persisted job records so progress UI + resume survive restarts. */
  jobs?: JobRecord[];
  /** Recurring job definitions. */
  schedules?: ScheduleRecord[];
  uiLanguage?: "en" | "pl";
  /** Merchant defaults applied as the initial wizard values. */
  defaultModel?: string;
  defaultTone?: string;
  defaultLanguage?: "en" | "pl" | "de";
  /** Generate alt text automatically alongside image jobs. */
  autoAltText?: boolean;
  /** Preferred product-table page size. */
  pageSize?: number;
  /** React to BigCommerce product webhooks by generating content. */
  autoGenerateOnNewProduct?: boolean;
  /** Which job kind an auto-trigger submits. */
  autoGenerateKind?: string;
  /** Which BigCommerce scopes may trigger auto-generation. */
  autoGenerateScopes?: string[];
  /** Approve drafts automatically once collected (off by default). */
  autoApproveDrafts?: boolean;
  /** Delete drafts this many days after approval/rejection. */
  draftRetentionDays?: number;
  /** Registered BigCommerce webhook destination (to detect a PUBLIC_URL change). */
  webhookDestination?: string;
  /** CSRF token issued to the admin SPA. */
  csrfToken?: string;
  /** Notify below this credit balance. */
  lowBalanceThreshold?: number;
}

const MAGIC = "fhbc1";
/** Keys that must never be echoed back to a client or written to a log. */
export const SECRET_KEYS: readonly (keyof StoredConfig)[] = [
  "fotohubApiKey",
  "bcAccessToken",
  "callbackSecret",
  "bcHookSecret",
  "csrfToken",
] as const;
const MAX_JOB_RECORDS = 200;

export class ConfigStore {
  private readonly filePath: string;
  private readonly key: Buffer;
  private cache: StoredConfig | null = null;

  constructor(dataDir: string = join(process.cwd(), ".fotohub")) {
    this.filePath = join(dataDir, "config.enc");
    this.key = this.loadKey(dataDir);
  }

  private loadKey(dataDir: string): Buffer {
    const envSecret = process.env["FOTOHUB_CONFIG_SECRET"];
    if (envSecret && envSecret.length >= 16) {
      return scryptSync(envSecret, "fotohub-bigcommerce", 32);
    }
    const keyPath = join(dataDir, "config.key");
    if (existsSync(keyPath)) {
      return Buffer.from(readFileSync(keyPath, "utf8").trim(), "hex");
    }
    mkdirSync(dataDir, { recursive: true });
    const key = randomBytes(32);
    writeFileSync(keyPath, key.toString("hex"), { mode: 0o600 });
    try {
      chmodSync(keyPath, 0o600);
    } catch {
      /* best effort on non-POSIX */
    }
    return key;
  }

  read(): StoredConfig {
    if (this.cache) return this.cache;
    if (!existsSync(this.filePath)) {
      this.cache = {};
      return this.cache;
    }
    const raw = readFileSync(this.filePath, "utf8");
    const [magic, ivHex, tagHex, dataHex] = raw.split(":");
    if (magic !== MAGIC || !ivHex || !tagHex || !dataHex) {
      throw new Error("Corrupt config file");
    }
    const decipher = createDecipheriv(
      "aes-256-gcm",
      this.key,
      Buffer.from(ivHex, "hex")
    );
    decipher.setAuthTag(Buffer.from(tagHex, "hex"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(dataHex, "hex")),
      decipher.final(),
    ]).toString("utf8");
    this.cache = JSON.parse(plain) as StoredConfig;
    return this.cache;
  }

  write(update: Partial<StoredConfig>): StoredConfig {
    const current = this.read();
    const next = { ...current, ...update };
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const data = Buffer.concat([
      cipher.update(JSON.stringify(next), "utf8"),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    mkdirSync(dirname(this.filePath), { recursive: true });
    // Atomic replace: a crash mid-write must not leave a truncated config
    // (which would be indistinguishable from tampering to the GCM tag check).
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(
      tmp,
      `${MAGIC}:${iv.toString("hex")}:${tag.toString("hex")}:${data.toString("hex")}`,
      { mode: 0o600 }
    );
    renameSync(tmp, this.filePath);
    this.cache = next;
    return next;
  }

  clear(): void {
    this.cache = {};
    this.write({});
  }

  /** Config with every secret replaced by a boolean/hint — safe to return. */
  redacted(): Record<string, unknown> {
    const config = this.read();
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(config)) {
      if (SECRET_KEYS.includes(key as keyof StoredConfig)) {
        out[`has_${key}`] = Boolean(value);
        continue;
      }
      out[key] = value;
    }
    return out;
  }

  /** Stable CSRF token for the admin SPA, generated on first use. */
  csrfToken(): string {
    const existing = this.read().csrfToken;
    if (existing && existing.length >= 32) return existing;
    const token = randomBytes(32).toString("hex");
    this.write({ csrfToken: token });
    return token;
  }

  /* ---------------------------------------------------------------- */
  /* JobRecordStore                                                   */
  /* ---------------------------------------------------------------- */

  /** Adapter satisfying Workflows' JobRecordStore. */
  asJobStore(): JobRecordStore {
    return {
      listJobs: () => this.listJobs(),
      saveJob: (record) => this.saveJob(record),
      updateJob: (jobId, patch) => this.updateJob(jobId, patch),
      getJob: (jobId) => this.getJob(jobId),
    };
  }

  listJobs(): JobRecord[] {
    return this.read().jobs ?? [];
  }

  getJob(jobId: string): JobRecord | undefined {
    return this.listJobs().find((j) => j.jobId === jobId);
  }

  /** Insert newest-first, replacing an existing record with the same id. */
  saveJob(record: JobRecord): void {
    const jobs = this.listJobs().filter((j) => j.jobId !== record.jobId);
    jobs.unshift(record);
    this.write({ jobs: jobs.slice(0, MAX_JOB_RECORDS) });
  }

  updateJob(jobId: string, patch: Partial<JobRecord>): void {
    const jobs = this.listJobs();
    const index = jobs.findIndex((j) => j.jobId === jobId);
    if (index < 0) return;
    const existing = jobs[index];
    if (!existing) return;
    jobs[index] = { ...existing, ...patch, updatedAt: new Date().toISOString() };
    this.write({ jobs });
  }

  deleteJob(jobId: string): void {
    this.write({ jobs: this.listJobs().filter((j) => j.jobId !== jobId) });
  }

  /* ---------------------------------------------------------------- */
  /* ScheduleStore                                                    */
  /* ---------------------------------------------------------------- */

  /** Adapter satisfying Scheduler's ScheduleStore. */
  asScheduleStore(): ScheduleStore {
    return {
      listSchedules: () => this.listSchedules(),
      saveSchedule: (record) => this.saveSchedule(record),
      deleteSchedule: (id) => this.deleteSchedule(id),
    };
  }

  listSchedules(): ScheduleRecord[] {
    return this.read().schedules ?? [];
  }

  saveSchedule(record: ScheduleRecord): void {
    const schedules = this.listSchedules().filter((s) => s.id !== record.id);
    schedules.push(record);
    this.write({ schedules: schedules.slice(0, 50) });
  }

  deleteSchedule(id: string): void {
    this.write({ schedules: this.listSchedules().filter((s) => s.id !== id) });
  }
}
