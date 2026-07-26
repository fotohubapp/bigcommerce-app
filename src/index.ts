/**
 * @fotohub/bigcommerce — FOTOhub AI integration for BigCommerce.
 *
 * Library entry point. See src/server.ts for the runnable admin app.
 */

export * from "./types";

/* BigCommerce V3 client */
export {
  BigCommerceClient,
  AdaptiveRateLimiter,
  backoffMs,
  chunkArray,
  htmlToPlainText,
  plainTextLength,
  CUSTOM_FIELD_MAX_LENGTH,
  METAFIELD_MAX_LENGTH,
  FOTOHUB_NAMESPACE,
} from "./bc-client";
export type { ImageCreateOptions, ImageUpdate } from "./bc-client";

/* commerce-bridge client */
export {
  CommerceBridgeClient,
  MAX_ITEMS_PER_JOB,
  stableIdempotencyKey,
} from "./bridge-client";
export type { BridgeClientConfig } from "./bridge-client";

/* Product context */
export {
  ProductContextBuilder,
  estimateTokens,
  trimToTokenBudget,
  DEFAULT_CONTEXT_TOKEN_BUDGET,
} from "./product-context";
export type { ContextBuilderOptions } from "./product-context";

/* Write-back */
export {
  WriteBack,
  validateImageUrl,
  downloadImage,
  isRemoteFetchFailure,
  FAQ_METAFIELD_KEY,
  JSON_LD_METAFIELD_KEY,
} from "./writeback";
export type { WriteBackConfig, ImageUrlValidation } from "./writeback";

/* Drafts */
export { DraftStore, DraftIndex } from "./draft-store";
export type { ApplyResult, DraftStoreConfig } from "./draft-store";

/* Workflows */
export { Workflows, MAX_PRODUCTS_PER_WORKFLOW } from "./workflows";
export type {
  JobHandle,
  BatchHandle,
  JobRecordStore,
  WorkflowConfig,
  CommonJobOptions,
  ImageJobOptions,
  DescriptionJobOptions,
  ProductSelector,
  PreflightResult,
} from "./workflows";

/* Scheduler */
export {
  Scheduler,
  TRIGGER_DEFAULTS,
  DEFAULT_CREDIT_CAP_PER_RUN,
  DEFAULT_MAX_ITEMS_PER_RUN,
  MAX_CREDIT_CAP_PER_RUN,
} from "./scheduler";
export type { ScheduleStore, SchedulerConfig, CreateScheduleInput } from "./scheduler";

/* Webhooks */
export {
  WebhookHandler,
  ReplayGuard,
  safeCompare,
  BC_PRODUCT_SCOPES,
  BRIDGE_SIGNATURE_HEADER,
  BRIDGE_TIMESTAMP_HEADER,
  BC_SECRET_HEADER,
  MAX_WEBHOOK_BODY_BYTES,
} from "./webhook";
export type {
  WebhookHandlerConfig,
  BridgeCallbackDecision,
  ProductEventDecision,
  HeaderBag,
} from "./webhook";

/* Config */
export { ConfigStore, SECRET_KEYS } from "./config-store";
export type { StoredConfig } from "./config-store";

/* HTTP primitives (reusable when embedding the API in another host) */
export {
  Router,
  HttpError,
  RateLimiter,
  checkCsrf,
  createLogger,
  readBodyLimited,
  redact,
  redactString,
  safeEqual,
  sendJson,
  applySecurityHeaders,
  SECURITY_HEADERS,
} from "./http";
export type {
  Logger,
  LogLevel,
  RequestContext,
  RouteHandler,
  RouteOptions,
  RateLimitDecision,
  CsrfResult,
} from "./http";

/* Admin app */
export { AppContext } from "./app-context";
export type { AppContextConfig, ResolvedCredentials } from "./app-context";
export { registerRoutes, parseProductQuery, parseJobOptions, toPickerRow } from "./routes";
export type { RouteDeps } from "./routes";
export { registerWebhookRoutes } from "./webhook-routes";
export { createApp, VERSION } from "./server";
export type { App, CreateAppOptions } from "./server";

/* i18n */
export { STRINGS_EN, STRINGS_PL, getStrings, formatString } from "./i18n";
export type { UiLanguage, UiStrings } from "./i18n";
