/**
 * Webhook HTTP endpoints.
 *
 * Kept apart from routes.ts because these are the only public (unauthenticated
 * by CSRF) endpoints: they authenticate with their own HMAC / shared secret and
 * therefore must never be given the same middleware treatment as the SPA API.
 *
 * Both handlers respond fast and do the real work asynchronously — a webhook
 * sender that waits on a 500-item draft collection will time out and retry,
 * which is exactly what we do not want.
 */

import { AppContext } from "./app-context";
import { HttpError, Router, type RequestContext } from "./http";
import { MAX_WEBHOOK_BODY_BYTES } from "./webhook";
import { WebhookHandler } from "./webhook";
import type { JobKind, WebhookPayload } from "./types";

/** Reject a body larger than this before parsing (webhooks are small). */
const WEBHOOK_BODY_LIMIT = MAX_WEBHOOK_BODY_BYTES;

export interface WebhookRouteDeps {
  ctx: AppContext;
  /** Overridable so tests can await the async work. */
  runAsync?: (task: () => Promise<void>) => void;
}

export function registerWebhookRoutes(router: Router, deps: WebhookRouteDeps): void {
  const { ctx } = deps;
  const runAsync =
    deps.runAsync ??
    ((task: () => Promise<void>): void => {
      void task().catch((err) =>
        ctx.log("error", "webhook follow-up failed", {
          error: err instanceof Error ? err.message : String(err),
        })
      );
    });

  /* ---- FOTOhub bridge callbacks -------------------------------------- */

  router.post(
    "/webhooks/fotohub",
    async (rc: RequestContext) => {
      const decision = ctx.webhooks().handleBridgeCallback(rc.raw, rc.req.headers);
      if (!decision.verified) {
        ctx.log("warn", "rejected bridge callback", {
          reason: decision.reason,
          requestId: rc.requestId,
        });
        // 401 for auth failures, 400 for malformed bodies — the bridge uses the
        // distinction to decide whether retrying is worthwhile.
        throw new HttpError(
          decision.reason === "bad_json" ? 400 : 401,
          `webhook rejected: ${decision.reason ?? "unverified"}`,
          decision.reason ?? "unverified"
        );
      }
      // A replay is a success from the sender's point of view — ack and stop.
      if (decision.reason === "replay") {
        return { received: true, duplicate: true };
      }

      const payload = decision.payload;
      if (decision.collectDraftsForJob) {
        const jobId = decision.collectDraftsForJob;
        runAsync(() => collectDrafts(ctx, jobId, payload));
      }
      return {
        received: true,
        event: payload?.event ?? null,
        ...(decision.needsCredits ? { needs_credits: true } : {}),
      };
    },
    { public: true, raw: true, bodyLimit: WEBHOOK_BODY_LIMIT }
  );

  /* ---- BigCommerce store webhooks ------------------------------------ */

  router.post(
    "/webhooks/bigcommerce",
    async (rc: RequestContext) => {
      const stored = ctx.settings();
      const decision = ctx.webhooks().handleProductEvent(rc.raw, rc.req.headers, {
        autoGenerateEnabled: stored.autoGenerateOnNewProduct ?? false,
        scopes: stored.autoGenerateScopes ?? ["store/product/created"],
      });
      if (!decision.verified) {
        ctx.log("warn", "rejected BigCommerce webhook", {
          reason: decision.reason,
          requestId: rc.requestId,
        });
        throw new HttpError(
          decision.reason === "bad_json" ? 400 : 401,
          `webhook rejected: ${decision.reason ?? "unverified"}`,
          decision.reason ?? "unverified"
        );
      }

      if (decision.shouldTrigger && decision.productId !== undefined) {
        const productId = decision.productId;
        const kind = WebhookHandler.autoGenerateKind(stored.autoGenerateKind);
        runAsync(() => autoGenerate(ctx, productId, kind));
      }
      return {
        received: true,
        scope: decision.scope ?? null,
        product_id: decision.productId ?? null,
        triggered: decision.shouldTrigger,
        ...(decision.skipReason ? { skip_reason: decision.skipReason } : {}),
      };
    },
    { public: true, raw: true, bodyLimit: WEBHOOK_BODY_LIMIT }
  );
}

/* -------------------------------------------------------------------- */
/* Async follow-up work                                                  */
/* -------------------------------------------------------------------- */

/**
 * Collect a finished job's results into pending drafts, and auto-approve them
 * when the merchant opted in.
 */
async function collectDrafts(
  ctx: AppContext,
  jobId: string,
  payload: WebhookPayload | undefined
): Promise<void> {
  const record = ctx.config.getJob(jobId);
  const kind = (record?.kind ?? payload?.job?.kind ?? "image_generate") as JobKind;
  const drafts = await ctx.workflows().collectDraftsForJob(jobId, kind);
  ctx.config.updateJob(jobId, { draftsCollected: true });
  ctx.log("info", "collected drafts from webhook", { jobId, count: drafts.length });

  if (!ctx.settings().autoApproveDrafts || drafts.length === 0) return;
  const result = await ctx.drafts().bulkApprove(
    drafts.map((d) => ({ product_id: d.product_id, item_id: d.item_id })),
    { stopOnErrorCount: 5 }
  );
  ctx.log("info", "auto-approved drafts", {
    jobId,
    approved: result.approved,
    failed: result.failed,
  });
}

/**
 * Auto-generation for a newly created/updated product.
 *
 * Deliberately conservative: one product, one job, and the credit balance is
 * checked by the workflow preflight, so a bulk CSV import cannot silently drain
 * a merchant's credits beyond what each individual job costs.
 */
async function autoGenerate(
  ctx: AppContext,
  productId: number,
  kind: JobKind
): Promise<void> {
  const defaults = ctx.defaults();
  const batch = await ctx.workflows().runJob(
    kind,
    { productIds: [productId] },
    {
      model: defaults.model,
      ...(defaults.presetSlug ? { presetSlug: defaults.presetSlug } : {}),
      language: defaults.language as never,
      tone: defaults.tone as never,
      // Distinct per product+day so a legitimate repeat is not deduped away.
      idempotencySalt: `auto:${productId}:${new Date().toISOString().slice(0, 10)}`,
    }
  );
  ctx.log("info", "auto-generation submitted", {
    productId,
    kind,
    jobId: batch.handles[0]?.jobId,
    estimatedCredits: batch.estimatedCredits,
  });
}
