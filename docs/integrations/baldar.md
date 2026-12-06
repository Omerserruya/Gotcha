# Baldar (courier deliveries)

Built 2026-11-27 (Omer's batch, item B). Tier 1 connector only.

## Auth and configuration
- Per business: `serverUrl` (the courier's own `http://<courier-host>/baldarp/service.asmx`; a bare host gets the path added) and `customerCode` (the business's code with that courier). Stored encrypted on `TenantIntegration.credentials`.
- No auth on the wire: the courier's service is identified by its host, the business by its customer code.
- Connect: the generic `POST /api/connectors/baldar/connect`; the probe reads `<serverUrl>?WSDL` and requires `SaveData`, `GetCustomerRecords` and `Getdeliverydetails`.

## Tools
| Tool | Category | Risk | Approval |
|---|---|---|---|
| `baldar.get_delivery_status` (delivery number) | READ | LOW | never |
| `baldar.list_recent_deliveries` (phone or name; date range, default 14 days) | READ | LOW | never |
| `baldar.create_delivery` | ACTION | HIGH | always (ADMIN) |

## Quirks
- The PDF ("WSToBaldar 24-6") is in an embedded Hebrew font: only the English column labels and the example envelope are legible.
- The two reads' parameter names come from the service's WSDL (cached an hour per server) and are filled by what each name says it is (customer code, from/to date, delivery number).
- `SaveData`'s `pParam` is 28 `;`-separated positional fields in the PDF's order (`saveDataParam`); a value's own `;` or newline is replaced by a space so no field shifts. Urgency (11) and vehicle type (13) are courier codes: 1, as in the PDF's example. **To be confirmed with one live booking before a business uses `create_delivery`.**
- Results are parsed leniently (XML rows, attributes, or `;` lines) into at most 50 flat records; `list_recent_deliveries` keeps only the customer's own (last 9 phone digits, else the name) and returns none in a conversation without either.
- No idempotency at the provider: the same create arguments within 10 minutes return the first result; the approval gate is the guard.

## Evidence
- `services/ai/src/__tests__/baldar.adapter.test.ts` against a mock SOAP service (WSDL + the three operations).
- Live: not yet (needs a courier host and a customer code from Omer).

## Catalogue
Migration `packages/shared/prisma/migrations/20261127120000_baldar_integration` (additive; rollback in its header).
