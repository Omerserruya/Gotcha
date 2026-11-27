# Konimbo (store)

Built 2026-11-27 (Omer's batch, item C). Tier 1 connector, a local catalogue, webhooks, commerce measurement.

## Auth and configuration
- Per store: `apiToken` (credentials, encrypted); optional `config.storeUrl` for product page links.
- API `https://api.konimbo.co.il/v1`; the token is the `token` query parameter on GET, a top-level `token` body field on POST/PUT.
- Connect: the generic `POST /api/connectors/konimbo/connect`; the probe is one `GET /items`. Refused with `KONIMBO_WEBHOOK_BASE_MISSING` when the ai service has none of `APP_PUBLIC_URL`, `WEBHOOK_PUBLIC_URL`, `FRONTEND_URL`.
- After connect: webhooks `order_created` and `item_inventory_updated` registered to `<base>/api/webhook/integrations/konimbo/<secret>` (Konimbo documents no signature; only `sha256("konimbo:"+secret)` is kept, in `config.webhookKeyHash`), and the catalogue's first sync.

## Rate limit
100 calls per 10 minutes per token (401 at the limit; the `X-Rate-Limit-*` headers tell it from a bad token). Counted here in Redis per token hash and refused at 90, so syncing and customer turns never exhaust it together.

## Local catalogue (`konimbo-catalog.service.ts`)
Redis hash per tenant (`konimbo:cat:<tenantId>`). Full sync in chunks (30 pages a tick; the next-page link is the cursor), then incremental by `updated_at_min`; the inventory webhook re-reads one item. Searches run in-process (Hebrew prefixes, all words first, price and stock filters). Hidden or deleted items are removed. Tick every 10 minutes; `KONIMBO_SYNC=off` stops it.

## Tools
| Tool | Category | Risk | Approval |
|---|---|---|---|
| `konimbo.search_items` (local catalogue) | READ | LOW | never |
| `konimbo.get_item` | READ | LOW | never |
| `konimbo.get_order` (the customer's own only: customer-access-guard, phone or email) | READ | LOW | never |
| `konimbo.add_order_status` | ACTION | HIGH | always (ADMIN) |

No cart API: a product links to its page.

## Webhooks
`services/webhook` `POST /api/webhook/integrations/konimbo/:secret`: 200 at once; the secret's hash finds the CONNECTED store (an unknown secret is dropped silently); forwarded to ai `POST /api/internal/konimbo/events`. `order_created` is measured by commerce attribution (platform `konimbo`, by the order's phone or email); `item_inventory_updated` refreshes that item. Webhooks never call the model.

## Evidence
- `services/ai/src/__tests__/konimbo.adapter.test.ts`, `services/webhook/src/__tests__/konimbo-webhook.test.ts`.
- Live: not yet (needs a store token from Omer).

## Catalogue
Migration `packages/shared/prisma/migrations/20261127120100_konimbo_integration` (additive; rollback in its header).
