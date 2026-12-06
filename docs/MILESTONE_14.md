# Milestone 14 — Developer API (API keys + /api/v1 + webhooks)

Espace client > **Développeurs (API)**: a user creates API keys and an
integration (e-commerce site, ERP…) uses them on a versioned public API.

## Keys

- Format `stk_live_` + 40 base62 chars (CSPRNG) + 6-char checksum. The checksum
  rejects typos/made-up keys without touching the DB.
- Only **SHA-256(key)** is stored (`api_keys.keyHash`, unique). The secret is
  returned once by `POST /developer/keys` (`Cache-Control: no-store`) and is
  never retrievable. A fast hash is correct here: the secret is uniformly random
  (≈238 bits), unlike a password.
- **Max 5 active keys per user** (not revoked, not expired), enforced in a
  transaction under a per-user advisory lock (no race).
- Creating a key requires the **account password** (step-up), is throttled
  5/min/IP and sends an email notice to the owner (never containing the key).
- Options: scopes (`*` = all, or a subset), expiry (7/30/90/180/365 days or
  never; UI default 90), IP/CIDR allowlist (IPv4/IPv6, `/0` refused).
- Revocation is immediate (no auth cache). An org admin
  (`members.user.manage`) sees every key of the org and can revoke any of them.
- `api_keys` and `api_idempotency_keys` are **RLS deny-all** (the app role sees
  zero rows, tested); only the superuser client (`AdminPrismaService`) uses
  them, always scoped by the JWT's org/user. Excluded from device snapshots.
  The module is server-only (not loaded on the desktop app).

## Authorization (every /v1 request)

`ApiKeyMiddleware` → `ApiKeyGuard` → `ModuleEntitlementGuard` → `PermissionGuard` → `SiteScopeGuard`.

1. Key valid, not revoked/expired, owner still active and in the same org, IP allowed.
2. Key has the route's **scope** (`@ApiScope`; a route without it fails closed).
3. The org has the module.
4. The **owner's current role** grants the action, on that site. A key can never
   do more than its owner can do in the app right now.
5. Rows of sites the owner can't see are answered 404, like unknown ids.

A session JWT is refused on `/v1`, and an API key is refused everywhere else.

Scopes: `sites:read`, `products:read`, `customers:read`, `customers:write`,
`orders:read`, `orders:write`, `orders:delete`, `deliveries:write`,
`invoices:read`, `invoices:write` (`apps/api/src/modules/developer/api-scopes.ts`).

## Other protections

- Rate limit 120 req/min per key (`X-RateLimit-*`, `429` + `Retry-After`); 20
  failed authentications / 10 min per IP → 429. The global IP throttler is
  skipped on `/v1` (it would overwrite the headers).
- `Idempotency-Key` on every POST: same key + same body within 24 h replays the
  stored response (`Idempotent-Replayed: true`), different body → 422, still
  running → 409, failed request frees the key.
- Strict DTOs (unknown fields/query params → 400, bounded sizes, UUID params),
  dedicated serializers (no internal fields such as average cost or margins),
  `Cache-Control: no-store`, PDFs as `attachment` with a sanitized file name.
- Every mutation is audited under the owner with `_via: { apiKeyId, apiKeyPrefix }`.
- **`trust proxy`** (`loopback, linklocal, uniquelocal`) in `main.ts`: behind the
  host nginx, `req.ip` used to be the docker gateway for everyone, so per-IP
  throttles (including the 5/min login limit) were effectively global. It is now
  the real client; a client can't spoof it by sending its own X-Forwarded-For.

## Endpoints (`/api/v1`)

`GET me`, `GET sites`, `GET categories`, `GET products` (filters: siteId, search,
ids, sku, barcode, categoryId, type, stockStatus; pagination), `GET products/:id`,
`GET|POST customers`, `GET customers/:id`, `GET tax-rates`,
`GET|POST orders` (filters: kind, status, siteId, customerId, number, created
range; lines by productId **or sku**), `GET orders/:id` (per-line ordered /
delivered / invoiced / remaining, deliveries, invoices), `POST orders/:id/confirm`,
`POST orders/:id/cancel`, `DELETE orders/:id`, `GET orders/:id/pdf`,
`POST orders/:id/deliver` (all remaining or given lines → bon de livraison),
`GET orders/:id/deliveries`, `GET deliveries/:id`, `GET deliveries/:id/pdf`,
`POST deliveries/:id/cancel`, `POST orders/:id/invoice` (deliveries → finalized
invoice, or remaining lines → draft / `finalize: true`), `GET invoices`,
`GET invoices/:id`, `GET invoices/:id/pdf`.

Writes go through the existing SalesService / TradeService / InvoicingService:
same reservation, numbering, legal checks as the app. The full reference with
examples is in the Développeurs tab itself.

## Webhooks

Espace client > Développeurs > **Webhooks**: Stockily POSTs to the customer's
server when something changes, instead of the integration polling `/v1`.

- **Events**: `order.created`, `order.updated`, `order.deleted`,
  `delivery.created`, `delivery.cancelled`, `invoice.created`,
  `invoice.finalized`, `invoice.updated` (`webhooks/webhook-events.ts`).
- **Source**: `AuditInterceptor` now emits `audit.recorded` (in-process
  EventEmitter, never awaited) for every audited mutation, from the app or the
  API. `WebhooksService.plan()` maps actions to events (e.g. a delivery also
  produces `order.updated` for its order; invoicing delivery notes produces
  `invoice.created` + `invoice.finalized` + `order.updated`). Mutations that never
  go through an audited HTTP route (desktop sync replays) produce no event.
- **Payload** `{ id: "evt_…", type, createdAt, organizationId, data }`, where
  `data` is exactly what `GET /v1/orders/:id` (or deliveries/invoices) would return
  **to the endpoint's owner at that moment**: the owner must be active, the org
  must have the module, the owner's role must grant the read action, and the
  object must be on a site they can see. Otherwise that endpoint gets nothing
  (tested with a stock-only sub-user and with another org).
- **Signature**: `Stockily-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, t + "." + raw body)>`,
  plus `Stockily-Event`, `Stockily-Delivery`, `User-Agent: Stockily-Webhooks/1.0`.
  Node and PHP verification snippets are in the tab. The secret (`whsec_…`, 256 bits)
  is shown once, at creation or rotation (both need the password). It is stored
  **AES-256-GCM encrypted**, not hashed, because it must be readable to sign. Key:
  `WEBHOOK_ENCRYPTION_KEY`, or one derived from `JWT_SECRET`. **Changing either
  makes existing secrets undecryptable**: endpoints must then rotate.
- **Delivery**: at-least-once (receivers dedupe on `id`), first attempt immediately,
  then a 5 s in-process worker retries after 1 min, 5 min, 30 min, 2 h, 6 h, 12 h and
  24 h (8 attempts). A lease on the row stops the worker and an immediate send from
  both sending. After **10 deliveries in a row fail for good**, the endpoint is
  disabled, its pending deliveries are cancelled and the owner is emailed. The
  history (last 50, with payloads) is in the tab and can be re-sent by hand.
  Deliveries are purged after 30 days. "Tester" sends a `ping`, which is never retried.
- **SSRF** (`webhooks/webhook-net.ts`): https only, no credentials or fragment in
  the URL, port 443/8443/≥1024, no `localhost`/`.local`/`.internal`/single-label
  hosts. Literal IPs and **every DNS answer** must be public unicast: loopback,
  RFC 1918, CGNAT, link-local (cloud metadata), multicast, reserved, documentation,
  ULA, IPv4-mapped/NAT64/6to4/Teredo ranges are all refused. The DNS check runs
  inside the socket's own `lookup`, so the checked address is the one connected to
  (no DNS-rebinding window). Redirects are never followed, the timeout is 10 s,
  and at most 4 KB of the response is read. `WEBHOOK_ALLOW_PRIVATE_TARGETS=1` lifts
  this for local tests only and is ignored when `NODE_ENV=production`.
- Max **5 endpoints per user** (advisory lock), creation throttled 5/min/IP, JWT
  only (an API key can't manage webhooks), owner-only management (404 otherwise).
  `webhook_endpoints` and `webhook_deliveries` are RLS deny-all and excluded from
  device snapshots.
- Single-instance design: with several API instances, the worker would still be
  correct (the lease), but the in-memory rate limiters would not.

## Documentation (page + PDF)

The documentation content lives in one place, `developer/docs/api-docs.ts`
(principles, examples, scopes, endpoints, webhook events and verification
samples). `GET /developer/docs` serves it as JSON and the Développeurs tab renders
it (`backticks` = code, `{{BASE}}` = the browser's own API address).
`GET /developer/docs/pdf` renders the same content with pdfkit
(`developer-docs-pdf.service.ts`, A4, page numbers, base URL from
`PUBLIC_APP_URL`) as `stockily-api-v1.pdf`: "Télécharger en PDF" buttons in the
API documentation card and the webhook help. Both routes need a session (JWT).
Editing an endpoint's doc = editing `api-docs.ts` only; the page and the PDF
follow.

## Deploy

1. Migrations `20261206120000_developer_api_keys` and `20261206150000_webhooks`
   on the **4 databases** (`stockily`, `stockily_test`, `stockily_invoicing_test`,
   `stockily_invoicing_dev`).
2. Rebuild `api` and `web`.

## Verified

- `developer-api.e2e.spec` (24) + `api-key.util.spec` (3): password step-up,
  scope/IP/lifetime validation, 5-key limit, secret never listed, hash-only
  storage, app role reads 0 rows, missing/forged/JWT/revoked/expired keys,
  key refused on internal API, IP allowlist incl. spoofed X-Forwarded-For,
  scope enforcement, view-only sub-user with a `*` key can't write, disabled
  owner kills the key, module entitlement (402), cross-org 404s, full flow
  order → partial/total delivery → invoice + PDFs, idempotent replay/422,
  audit with key id, per-key rate limit.
- `webhooks.e2e.spec` (12) + `webhook-net.spec` (4): password, URL and event
  validation, secret once and encrypted at rest, rotation, 5-endpoint limit,
  cross-org 404s, signed ping, order → delivery → invoice events with the `/v1`
  data, app-side deletion announced, subscription filter, disabled endpoint, retry
  with backoff then success (same event id), auto-disable after 10 failures,
  stock-only sub-user and another org receive nothing, SSRF rules with the
  test flag off (including `127.1`, `0x7f000001`, `[::ffff:7f00:1]`, metadata IP).
- API: 24 suites / 199 tests green (incl. docs JSON + PDF, session-only). Pre-existing, unchanged: web `app.spec`
  home-page heading test, 4 web ESLint rule-definition errors, 1 API lint error
  in `mail.templates.ts` (`money`), the e2e-spec `import()` typecheck quirk.
- Chromium (desktop 1360 + phone 390) on a local build, webhooks: create (wrong
  password refused), secret once, test OK and failing (HTTP 500 shown), deliveries
  with payload and re-send, edit events, disable, rotate secret, delete, docs, no
  overflow on the phone.
- Chromium (desktop 1360 + phone 390) on a local build: create key (wrong
  password refused), secret shown once, list, revoke with confirmation,
  docs, no horizontal overflow; curl with the created keys.

## Not done (next steps)

- Stock/product webhooks (stock level changes), and events for desktop-synced mutations.
- Stock writes (movements) and payments over the API.
- A multi-instance deployment would need Redis for the rate limiters.
