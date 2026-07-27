# @fotohub/bigcommerce

FOTOhub AI integration for BigCommerce. Bulk product photo generation, background removal and replacement, upscaling, recoloring, AI copywriting (descriptions, meta tags, alt text, FAQ, JSON-LD) and recurring jobs — all with a draft-first review workflow, so nothing reaches a live product until the merchant approves it.

Backed by the FOTOhub commerce-bridge (`https://apis.fotohub.app/v1/commerce`).

## What you get

**TypeScript library**

| Module | Responsibility |
|---|---|
| `bc-client.ts` | BigCommerce V3 client: full catalog coverage, adaptive rate limiting, retry/backoff, async-iterator pagination, `include_fields` payload trimming, batch updates |
| `bridge-client.ts` | commerce-bridge client: connections, jobs, items, retry-failed, cancel, presets, estimate, balance, connection health, stable idempotency keys |
| `product-context.ts` | Rich per-product context for the copywriter, trimmed to a token budget |
| `writeback.ts` | The only path that writes to a live product; idempotent by bridge item id, with rollback |
| `draft-store.ts` | Metafield-backed drafts with a locked local index, transactional approve, bulk approve, retention cleanup |
| `workflows.ts` | Orchestration: resolve → context → preflight → chunk → submit → persist, with resumable `JobHandle`/`BatchHandle` |
| `scheduler.ts` | Recurring jobs with a per-run credit cap |
| `webhook.ts` | Bridge callback + BigCommerce store webhook verification (timing-safe, replay-protected) |
| `http.ts` | Router, rate limiter, CSRF, body limits, security headers, log redaction |
| `server.ts` / `routes.ts` | The admin REST API and static host for the SPA in `public/` |

**Admin app** (`src/server.ts` + `public/`) — connection wizard, product picker with filters, preset gallery, cost preflight, live job progress, draft review with before/after, schedules, credits meter, MCP help. English and Polish UI.

## Setup

### 1. Create a BigCommerce store API account

BigCommerce admin → **Settings → API → Store-level API accounts → Create API account**.

- **Token type**: V2/V3 API token
- **OAuth scopes**:

| Scope | Access | Why |
|---|---|---|
| Products | **modify** | Read the catalog; write descriptions, SEO fields, images, alt text, custom fields, metafields (drafts live here) |
| Information & settings | read-only | Store name and currency for the copywriter context (optional but recommended) |
| Webhooks (Store) | **modify** | Register `store/product/*` hooks for auto-generation (only if you use it) |

Note the **store hash** — the `abc123` in `https://store-abc123.mybigcommerce.com` — and the **access token** (shown once).

Without the Products **modify** scope every write returns `403`; the app surfaces that as a "missing OAuth scope" message rather than a generic error.

### 2. Get a FOTOhub API key

Create one at [fotohub.app/dashboard/api](https://fotohub.app/dashboard/api). Keys look like `fh_live_…` (or `fh_test_…`).

### 3. Configure

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `BC_STORE_HASH` | yes¹ | — | BigCommerce store hash |
| `BC_ACCESS_TOKEN` | yes¹ | — | Store API account access token |
| `FOTOHUB_API_KEY` | yes¹ | — | `fh_live_*` / `fh_test_*` key |
| `FOTOHUB_CONFIG_SECRET` | recommended | generated key file | Passphrase encrypting `.fotohub/config.enc`, minimum 16 characters — a shorter value is rejected at boot rather than silently ignored. Leave it unset and a random per-install key is written to `.fotohub/config.key` (mode 0600) |
| `PORT` | no | `8807` | Admin app port |
| `HOST` | no | `127.0.0.1` | Bind address. Keep it on loopback and put a TLS proxy in front |
| `PUBLIC_URL` | no | — | Externally reachable **https** base URL. Enables the bridge callback and BigCommerce webhooks |
| `TRUST_PROXY` | no | `0` | Set to `1` only when behind a reverse proxy, so `X-Forwarded-For` is trusted for rate limiting |
| `ALLOWED_HOSTS` | no | `localhost,127.0.0.1` | Extra hostnames accepted as `Origin`/`Referer` on mutations |
| `LOG_LEVEL` | no | `info` | `debug` \| `info` \| `warn` \| `error` |
| `SCHEDULER_ENABLED` | no | `0` | `1` runs the in-process schedule ticker. Otherwise drive `POST /api/schedules/tick` from cron |
| `FOTOHUB_IMAGE_HOSTS` | no | — | Comma-separated extra hosts allowed as write-back image sources |
| `FOTOHUB_API_ROOT` | no | `https://apis.fotohub.app` | Override the API root (testing) |

¹ Credentials entered through the connection wizard are stored encrypted and take precedence over the environment.

Copy [`.env.example`](.env.example) to `.env` for the annotated list, or export directly:

```bash
export BC_STORE_HASH=abc123
export BC_ACCESS_TOKEN=your-bigcommerce-token
export FOTOHUB_API_KEY=fh_live_...
export FOTOHUB_CONFIG_SECRET=$(openssl rand -hex 32)
```

### 4. Install & run

```bash
npm install
npm run build
npm start          # http://127.0.0.1:8807
```

The wizard validates the FOTOhub key against `GET /v1/billing/balance`, checks the BigCommerce token, reads the store profile, registers a bridge connection, derives the webhook shared secret, and stores everything AES-256-GCM encrypted in `.fotohub/config.enc`.

## Admin REST API

All under `/api`. Mutations require the `X-CSRF-Token` header (its value comes from `GET /api/status`).

**Status & health**

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/status` | Connection state, defaults, models, tones, CSRF token |
| GET | `/api/health` | Bridge + BigCommerce + connection health, rate-limit snapshot, webhook stats |
| GET | `/api/credits` | Balance and the low-balance flag |
| GET | `/api/dashboard` | Aggregate: credits, active jobs, pending drafts, catalog gaps, schedules |
| POST | `/api/connect` | Run the connection wizard |
| POST | `/api/disconnect` | Remove the bridge connection and our BigCommerce hooks |

**Catalog**

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/products` | Picker rows. Filters: `keyword`, `categories`, `brand_id`, `availability`, `is_visible`, `sku`, `ids`, `type`, `price_min/max`, `inventory_min/max`, `date_modified_min`, `sort`, `direction`, `limit`, `page`, plus `missing_description`, `missing_alt_text`, `max_images`, `require_image` |
| GET | `/api/products/ids` | Every matching id ("select all N"), capped |
| GET | `/api/products/:id` | One product with images, variants, custom fields |
| GET | `/api/categories` | Category tree with resolved `A > B > C` paths |
| GET | `/api/brands` | Brand list |
| GET | `/api/store` | Store profile (name, currency, plan) |

**Generate**

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/presets` | Presets, grouped by category, bundles first |
| POST | `/api/presets/default` | Remember a default preset |
| POST | `/api/estimate` | Cost preflight |
| POST | `/api/jobs` | Submit a job by `product_ids` or by `filter`. Chunks at 500 items |
| GET | `/api/jobs` | Persisted job list, hydrated with live status |
| GET | `/api/jobs/:id` | One job |
| GET | `/api/jobs/:id/items` | Job items, filterable by `status` |
| POST | `/api/jobs/:id/retry-failed` | Requeue failures only |
| POST | `/api/jobs/:id/cancel` | Cancel |
| POST | `/api/jobs/:id/collect-drafts` | Turn results into pending drafts |
| POST | `/api/jobs/resume` | Refresh non-terminal jobs after a restart |
| GET | `/api/batches/:id` | Rollup across a multi-chunk batch |

**Review**

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/drafts` | Fast listing from the local index, with status counts |
| GET | `/api/drafts/:productId/:itemId` | Full draft with the before-snapshot |
| POST | `/api/drafts/:productId/:itemId/approve` | Write to the live product |
| POST | `/api/drafts/:productId/:itemId/reject` | Discard; product untouched |
| POST | `/api/drafts/:productId/:itemId/retry` | Retry a failed apply |
| POST | `/api/drafts/bulk-approve` \| `/bulk-reject` \| `/approve-all` | Batch, with per-item results |
| POST | `/api/drafts/reindex` | Rebuild the index from BigCommerce metafields |
| POST | `/api/drafts/cleanup` | Retention sweep (`dry_run` supported) |

**Configure**

| Method | Path | Purpose |
|---|---|---|
| GET/POST | `/api/settings` | Defaults, auto-generation, retention, thresholds |
| GET | `/api/webhooks` | Registered BigCommerce hooks and the bridge callback URL |
| POST | `/api/webhooks/register` | Ensure our `store/product/*` hooks exist |
| DELETE | `/api/webhooks/:id` | Remove one hook |
| GET/POST | `/api/schedules` | List / create |
| PUT/DELETE | `/api/schedules/:id` | Update / delete |
| GET | `/api/schedules/:id/preview` | Candidates + estimate, spending nothing |
| POST | `/api/schedules/:id/run` | Run now |
| POST | `/api/schedules/tick` | Run every due schedule (for cron) |
| GET | `/api/i18n/:lang`, POST `/api/language` | UI strings |
| GET | `/api/mcp-config` | MCP connection help (masked key only) |

**Webhooks** (no CSRF; each authenticates itself)

| Method | Path | Auth |
|---|---|---|
| POST | `/webhooks/fotohub` | `X-FotoHub-Signature`: HMAC-SHA256 of the raw body with the connection `callback_secret` |
| POST | `/webhooks/bigcommerce` | `X-FotoHub-Hook-Secret`: shared secret registered with the hook |

## Library usage

```ts
import {
  BigCommerceClient,
  CommerceBridgeClient,
  DraftStore,
  Workflows,
} from "@fotohub/bigcommerce";

const bc = new BigCommerceClient({
  storeHash: process.env.BC_STORE_HASH!,
  accessToken: process.env.BC_ACCESS_TOKEN!,
});
const bridge = new CommerceBridgeClient({ apiKey: process.env.FOTOHUB_API_KEY! });

const connection = await bridge.createConnection({
  platform: "bigcommerce",
  store_url: "https://store-abc123.mybigcommerce.com",
  store_name: "My Store",
});

const workflows = new Workflows({ bc, bridge, connectionId: connection.id });

// Select by filter instead of by id: every product with a thin description.
const batch = await workflows.bulkDescriptions(
  { filter: { maxDescriptionLength: 120 }, cap: 2000 },
  { tone: "professional", language: "en" }
);

// Preflight is automatic — throws InsufficientCreditsError before spending.
console.log(batch.estimatedCredits, "credits for", batch.totalItems, "products");

const handle = batch.handles[0]!;
await handle.onProgress((s) => console.log(s.status, s.done_items, "/", s.total_items));
await handle.retryFailed();
const drafts = await handle.collectDrafts();

// Merchant review: approve writes to the live product, reject discards.
const store = new DraftStore({ bc });
await store.approveDraft(drafts[0]!.product_id, drafts[0]!.item_id);
```

Iterating a large catalog without buffering it:

```ts
for await (const product of bc.iterateProducts(
  { categories: [23], requireImage: true, include: ["images"] },
  { maxItems: 5000 }
)) {
  // ...
}
```

See `examples/quickstart.ts` for the workflows end to end.

## Image models

| Model | Label | Credits/image |
|---|---|---|
| `seedream-5-0-260128` | SeedDream 5.0 (default) | 2 |
| `dola-seedream-5-0-pro-260628` | SeedDream 5.0 Pro | 3 |
| `gpt-image-2` | GPT Image 2 | 2 |
| `nano-banana-pro` | Nano Banana Pro | 5.3 |
| `nano-banana-fast` | Nano Banana Fast | 2 |
| `imagen-4-standard` | Imagen 4 Standard | 3 |
| `imagen-4-ultra` | Imagen 4 Ultra | 5 |
| `imagen-4-fast` | Imagen 4 Fast | 2 |

Job kinds: `image_generate`, `image_edit`, `bg_remove`, `bg_replace`, `upscale`, `recolor`, `description`, `alt_text`, `complete_listing`.

## Draft-first write-back

Results are stored as product metafields (`namespace: fotohub`, key `draft_{item_id}`) with a snapshot of the live values, so the review UI can show before/after and the drafts survive a rebuild of this app. A local JSON index (locked, atomically written) mirrors them so listing 10,000 drafts costs no API calls; `POST /api/drafts/reindex` rebuilds it from BigCommerce at any time.

Approval is transactional: mark `applying` → write → mark `approved`. Images go in via `image_url` (BigCommerce fetches remote URLs natively), falling back to a multipart upload if the platform cannot fetch the URL. Text lands on `description`, `page_title`, `meta_description`, `meta_keywords` and `search_keywords`; alt text on each image's `description`; FAQ and JSON-LD in the `fotohub` metafield namespace.

If a write fails part-way, the images it created are deleted and the text snapshot restored, and the draft is marked `apply_failed` — so a retry never duplicates images. Every write is idempotent by bridge item id via an `applied_{item_id}` marker metafield, which makes a redelivered webhook or a double-clicked Approve a no-op.

## Rate limits

The BigCommerce client reads `X-Rate-Limit-Requests-Left` and `X-Rate-Limit-Time-Reset-Ms` off every response. While quota is comfortable it runs at full speed; once fewer than ~20 requests remain in the window it paces calls at `timeResetMs / (requestsLeft + 1)`, spending the rest of the window evenly instead of hitting a `429`. Actual `429`s and `5xx`s are retried with decorrelated jitter (5 attempts), and concurrency is bounded by a semaphore so a bulk loop cannot fan out.

## Security notes

- **Bind loopback.** The server defaults to `127.0.0.1`. Terminate TLS in a proxy; set `TRUST_PROXY=1` there so rate limiting sees the real client IP (otherwise `X-Forwarded-For` is ignored, since it is spoofable).
- **Secrets at rest.** The FOTOhub key, BigCommerce token, `callback_secret` and hook secret are AES-256-GCM encrypted. Set `FOTOHUB_CONFIG_SECRET` (16+ chars, else the app refuses to start rather than downgrade quietly); otherwise a random per-install key file (mode 0600) sits beside the config. There is no default or built-in key anywhere — one shipped in this repository would be the same as storing the credentials in plain text. Secrets are never returned by any endpoint — only `has_*` booleans and a masked hint.
- **CSRF.** Browser mutations need `X-CSRF-Token` (double-submit) and an allowlisted `Origin`/`Referer` host.
- **Body limits.** 256 KB for JSON, 512 KB for webhooks, enforced while streaming so an oversized upload is never buffered.
- **Rate limiting.** 60 mutations and 600 reads per IP per minute, on a bounded-memory counter.
- **Webhook verification.** HMAC compared in constant time on equal-length buffers only (a truncated signature is a clean rejection, not a crash), with a timestamp window and a bounded replay cache. BigCommerce sends no signature, so those hooks carry a shared-secret header instead — and without a configured secret every request is rejected, because an open trigger endpoint would let anyone burn the merchant's credits.
- **SSRF.** Write-back image URLs must be `https`, on an allowlisted host, without credentials or an odd port, and never a private/loopback/metadata address.
- **Log redaction.** API keys, bearer tokens, long hex secrets and signed query strings are masked before any log line is written.
- **Headers.** `nosniff`, `SAMEORIGIN`, `no-referrer`, COOP/CORP, and a CSP with no inline script.
- **Static files.** Percent-decoded then resolved and confirmed inside `public/`, so traversal attempts return 404.

## Development

```bash
npm run typecheck      # src + tests, strict
npm test               # 466 unit tests, fully mocked, no network
npm run test:coverage  # same suite + v8 coverage, gated by thresholds
npm run verify         # typecheck + tests
npm run build
```

Tests inject `fetchImpl`, `sleepImpl` and clocks throughout, so the suite is deterministic and runs in ~1.5s. `tests/helpers.ts` holds the scripted fetch stub; `tests/fake-bc.ts` an in-memory BigCommerce with fault injection.

Coverage thresholds in `vitest.config.ts` sit just below the current measured numbers over `src/`, so a regression fails the run. Raise them as coverage grows; never lower one to make a build pass.

## AI assistant (MCP)

The admin app includes a help page for connecting Claude Desktop / Cursor to FOTOhub's MCP server at `https://apis.fotohub.app/mcp/` with your `fh_live_` key, so you can manage the catalog conversationally.

## License

MIT
