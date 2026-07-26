/**
 * Wiring for the admin app: one place that builds and caches every client from
 * the encrypted config store, so route handlers never construct clients ad hoc
 * (which would re-read the config file and re-fetch the category tree on every
 * request).
 *
 * Clients are invalidated whenever credentials change (`invalidate()`), so a
 * reconnect takes effect without a restart.
 */

import { BigCommerceClient } from "./bc-client";
import { CommerceBridgeClient } from "./bridge-client";
import { ConfigStore, StoredConfig } from "./config-store";
import { DraftStore } from "./draft-store";
import { HttpError } from "./http";
import type { Logger } from "./http";
import { Scheduler } from "./scheduler";
import { WebhookHandler } from "./webhook";
import { WriteBack } from "./writeback";
import { Workflows } from "./workflows";
import { DEFAULT_IMAGE_MODEL } from "./types";

export interface AppContextConfig {
  config?: ConfigStore;
  log?: Logger;
  /** Data directory for the draft index. Defaults to the config store's. */
  dataDir?: string;
  /** Externally reachable base URL, for webhook registration. */
  publicUrl?: string | undefined;
  env?: Record<string, string | undefined>;
}

/** Resolved credential view: stored config wins over env. */
export interface ResolvedCredentials {
  fotohubApiKey?: string | undefined;
  storeHash?: string | undefined;
  accessToken?: string | undefined;
  connectionId?: string | undefined;
}

export class AppContext {
  readonly config: ConfigStore;
  readonly log: Logger;
  readonly publicUrl: string | undefined;
  private readonly env: Record<string, string | undefined>;
  private readonly dataDir: string | undefined;

  private bcCache: { client: BigCommerceClient; fingerprint: string } | null = null;
  private bridgeCache: { client: CommerceBridgeClient; fingerprint: string } | null = null;
  private draftsCache: { store: DraftStore; fingerprint: string } | null = null;
  private workflowsCache: { flows: Workflows; fingerprint: string } | null = null;
  private webhookHandlerInstance: WebhookHandler | null = null;
  private schedulerInstance: Scheduler | null = null;

  constructor(options: AppContextConfig = {}) {
    this.env = options.env ?? process.env;
    this.config = options.config ?? new ConfigStore();
    this.log = options.log ?? ((): void => undefined);
    this.publicUrl = options.publicUrl ?? this.env["PUBLIC_URL"];
    this.dataDir = options.dataDir;
  }

  /* ------------------------------------------------------------------ */
  /* Credentials                                                         */
  /* ------------------------------------------------------------------ */

  credentials(): ResolvedCredentials {
    const stored = this.config.read();
    return {
      fotohubApiKey: stored.fotohubApiKey ?? this.env["FOTOHUB_API_KEY"],
      storeHash: stored.bcStoreHash ?? this.env["BC_STORE_HASH"],
      accessToken: stored.bcAccessToken ?? this.env["BC_ACCESS_TOKEN"],
      connectionId: stored.connectionId,
    };
  }

  settings(): StoredConfig {
    return this.config.read();
  }

  /** Drop every cached client. Call after any credential mutation. */
  invalidate(): void {
    this.bcCache = null;
    this.bridgeCache = null;
    this.draftsCache = null;
    this.workflowsCache = null;
    this.webhookHandlerInstance = null;
  }

  /* ------------------------------------------------------------------ */
  /* Clients                                                             */
  /* ------------------------------------------------------------------ */

  /** BigCommerce client, cached until the credentials change. */
  bc(): BigCommerceClient {
    const { storeHash, accessToken } = this.credentials();
    if (!storeHash || !accessToken) {
      throw new HttpError(
        400,
        "BigCommerce credentials are not configured — run the connection wizard",
        "bc_not_configured"
      );
    }
    const fingerprint = `${storeHash}:${accessToken.length}:${accessToken.slice(-6)}`;
    if (this.bcCache && this.bcCache.fingerprint === fingerprint) {
      return this.bcCache.client;
    }
    let client: BigCommerceClient;
    try {
      client = new BigCommerceClient({
        storeHash,
        accessToken,
        logger: (level, message, meta) => this.log(level, `[bc] ${message}`, meta),
      });
    } catch (err) {
      // Constructor validation (bad store hash) is a config problem, not a 500.
      throw new HttpError(
        400,
        err instanceof Error ? err.message : "invalid BigCommerce credentials",
        "bc_not_configured"
      );
    }
    this.bcCache = { client, fingerprint };
    return client;
  }

  /** commerce-bridge client, cached until the API key changes. */
  bridge(): CommerceBridgeClient {
    const { fotohubApiKey } = this.credentials();
    if (!fotohubApiKey) {
      throw new HttpError(
        400,
        "FOTOhub API key is not configured — add it in the connection wizard",
        "key_not_configured"
      );
    }
    const fingerprint = `${fotohubApiKey.length}:${fotohubApiKey.slice(-6)}`;
    if (this.bridgeCache && this.bridgeCache.fingerprint === fingerprint) {
      return this.bridgeCache.client;
    }
    const client = new CommerceBridgeClient({
      apiKey: fotohubApiKey,
      ...(this.env["FOTOHUB_API_ROOT"] ? { apiRoot: this.env["FOTOHUB_API_ROOT"] } : {}),
      logger: (level, message, meta) => this.log(level, `[bridge] ${message}`, meta),
    });
    this.bridgeCache = { client, fingerprint };
    return client;
  }

  /** Draft store bound to the current BigCommerce client. */
  drafts(): DraftStore {
    const bc = this.bc();
    const stored = this.config.read();
    const fingerprint = `${stored.bcStoreHash ?? ""}:${stored.draftRetentionDays ?? ""}`;
    if (this.draftsCache && this.draftsCache.fingerprint === fingerprint) {
      return this.draftsCache.store;
    }
    const store = new DraftStore({
      bc,
      ...(this.dataDir ? { dataDir: this.dataDir } : {}),
      writeBack: new WriteBack({
        bc,
        ...(this.allowedImageHosts()
          ? { allowedImageHosts: this.allowedImageHosts() as string[] }
          : {}),
        logger: (level, message, meta) => this.log(level, `[writeback] ${message}`, meta),
      }),
      logger: (level, message, meta) => this.log(level, `[drafts] ${message}`, meta),
    });
    this.draftsCache = { store, fingerprint };
    return store;
  }

  /** Extra image hosts allowed for write-back, from FOTOHUB_IMAGE_HOSTS. */
  private allowedImageHosts(): readonly string[] | undefined {
    const raw = this.env["FOTOHUB_IMAGE_HOSTS"];
    if (!raw) return undefined;
    const hosts = raw
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter((h) => h.length > 0 && /^[a-z0-9.-]+$/.test(h));
    return hosts.length > 0
      ? [
          "static.fotohub.app",
          "fotohub.app",
          "apis.fotohub.app",
          "s1.fotohub.app",
          "s3point.fotohub.app",
          "cdn.fotohub.app",
          ...hosts,
        ]
      : undefined;
  }

  /** Workflows, requiring a registered bridge connection. */
  workflows(): Workflows {
    const stored = this.config.read();
    if (!stored.connectionId) {
      throw new HttpError(
        400,
        "This store is not connected yet — run the connection wizard first",
        "not_connected"
      );
    }
    const fingerprint = `${stored.connectionId}:${stored.bcStoreHash ?? ""}:${
      stored.storeCurrency ?? ""
    }`;
    if (this.workflowsCache && this.workflowsCache.fingerprint === fingerprint) {
      return this.workflowsCache.flows;
    }
    const flows = new Workflows({
      bc: this.bc(),
      bridge: this.bridge(),
      connectionId: stored.connectionId,
      drafts: this.drafts(),
      jobStore: this.config.asJobStore(),
      ...(stored.storeCurrency ? { currency: stored.storeCurrency } : {}),
      logger: (level, message, meta) => this.log(level, `[workflows] ${message}`, meta),
    });
    this.workflowsCache = { flows, fingerprint };
    return flows;
  }

  /** Webhook verifier. Secrets are re-read on every access. */
  webhooks(): WebhookHandler {
    const stored = this.config.read();
    if (!this.webhookHandlerInstance) {
      this.webhookHandlerInstance = new WebhookHandler({
        callbackSecret: stored.callbackSecret,
        bcHookSecret: stored.bcHookSecret,
        logger: (level, message, meta) => this.log(level, `[webhook] ${message}`, meta),
      });
    } else {
      // Keep the replay cache but pick up a rotated secret.
      this.webhookHandlerInstance.setSecrets({
        ...(stored.callbackSecret ? { callbackSecret: stored.callbackSecret } : {}),
        ...(stored.bcHookSecret ? { bcHookSecret: stored.bcHookSecret } : {}),
      });
    }
    return this.webhookHandlerInstance;
  }

  /** Scheduler. Returns null when the store is not connected. */
  scheduler(): Scheduler | null {
    const stored = this.config.read();
    if (!stored.connectionId) return null;
    if (!this.schedulerInstance) {
      this.schedulerInstance = new Scheduler({
        bc: this.bc(),
        bridge: this.bridge(),
        workflows: this.workflows(),
        store: this.config.asScheduleStore(),
        logger: (level, message, meta) => this.log(level, `[scheduler] ${message}`, meta),
      });
    }
    return this.schedulerInstance;
  }

  stopScheduler(): void {
    this.schedulerInstance?.stop();
    this.schedulerInstance = null;
  }

  /* ------------------------------------------------------------------ */
  /* Derived settings with defaults                                      */
  /* ------------------------------------------------------------------ */

  defaults(): {
    model: string;
    presetSlug: string | undefined;
    tone: string;
    language: string;
    pageSize: number;
    lowBalanceThreshold: number;
    retentionDays: number;
  } {
    const stored = this.config.read();
    return {
      model: stored.defaultModel ?? DEFAULT_IMAGE_MODEL,
      presetSlug: stored.defaultPresetSlug,
      tone: stored.defaultTone ?? "professional",
      language: stored.defaultLanguage ?? "en",
      pageSize: stored.pageSize ?? 25,
      lowBalanceThreshold: stored.lowBalanceThreshold ?? 50,
      retentionDays: stored.draftRetentionDays ?? 30,
    };
  }

  /** Webhook destination for the bridge callback, when PUBLIC_URL is set. */
  bridgeCallbackUrl(): string | undefined {
    if (!this.publicUrl) return undefined;
    return `${this.publicUrl.replace(/\/+$/, "")}/webhooks/fotohub`;
  }

  /** Webhook destination for BigCommerce product events. */
  bcWebhookUrl(): string | undefined {
    if (!this.publicUrl) return undefined;
    return `${this.publicUrl.replace(/\/+$/, "")}/webhooks/bigcommerce`;
  }
}
