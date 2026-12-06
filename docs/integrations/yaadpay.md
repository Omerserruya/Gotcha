# Hyp (Yaad Pay): order invoices

Built 2026-11-29 at Omer's request, after a Teva Market customer asked for a proper tax invoice. Teva's WooCommerce orders keep no invoice. The orders carry the Hyp payment id (`_yaadpay_id`), and Hyp issues the invoice through EZcount.

## What the AI employee can do

| Tool | Kind | Approval | What it does |
|------|------|----------|--------------|
| `yaadpay.get_order_invoice` | READ, LOW | never | Sends the customer the link to the invoice of one of their own orders. |

How the tool works:

1. It reads the order through `woocommerce.get_order` in the customer's scope. The platform's access guard checks the order against the conversation's verified identity (`customer-access-guard.ts`).
2. If the order isn't the customer's, it returns `not_the_customer` and a person takes over. Hyp is never called in that case.
3. It takes the Hyp payment id from the order's `meta_data` (`_yaadpay_id`). If the order has none, a person sends the invoice.
4. It asks Hyp to sign the invoice link: a `GET https://pay.hyp.co.il/p/` with `action=APISign`, `What=SIGN`, `type=EZCOUNT`, `ACTION=PrintHesh`, `TransId=<payment>`, `Masof`, `KEY` and `PassP`.
5. Hyp answers with a URL-encoded string carrying a `signature`. The invoice link is `https://pay.hyp.co.il/p/?` followed by that string, and it downloads the PDF.
6. The tool accepts only a signed answer for this payment, for the invoice action, on this terminal. Anything else means no link, and a person sends the invoice.

Source: https://developers.hyp.co.il/pay/invoicing/basic-invoicing

## Connection

The connection is catalogue-driven and uses the generic API-key connect (`POST /connectors/yaadpay/connect`). It takes three fields, all encrypted on `TenantIntegration.credentials`:

- `masof`: the terminal number, digits only
- `apiKey`: Hyp's `KEY`
- `passP`: Hyp's API password

The connect check only confirms the credentials' form. Hyp documents no read-only call for these credentials, so the first real use is the live proof.

The catalogue rows come from migration `20261129120000_yaadpay_integration`, which is additive and idempotent. Its header has the rollback.

## Not done or not known

- No live call has been made; the tests use mocks only. Teva's credentials come through the connect screen.
- The payment id key is taken from one Teva order: `_yaadpay_id`. `_yaadpay_transaction_id`, `yaad_transaction_id` and a Hyp `transaction_id` are also accepted.
- Hyp documents no rate limit or IP allow-list for this call.
- Whether Teva's terminal has Hyp's invoicing (EZcount) switched on is unknown. If it isn't, every answer is "no link", and a person sends the invoice.
