# payload-corvuspay-adapter

Hosted CorvusPay card payments for the unpatched Payload ecommerce plugin. **RSD only, immediate sale.** The adapter supplies the checkout POST form, browser return, webhook and server-side reconciliation. The storefront starts payment and follows a URL. No custom routes are required.

[Example Payload config](docs/payload.config.ts) · [Migration from 0.4.0](CHANGELOG.md) · [Testing and release](docs/testing.md)

## Install and configure

**Release prerequisite** — Publish `payload-payment-shared@0.3.0` first and verify its registry integrity matches the lockfile with a clean frozen install. CI covers Payload 3.97.0 with the matching plugin and Postgres adapter on Node 22 and 24. The peer range also permits earlier 3.x releases starting at 3.90.0.

**Required setup** — [Schedule reconciliation](#required-schedule-reconciliation) before accepting payments. Webhook delivery is unconfirmed.

Use Node 22.13 or newer, matching versions of `payload`, `@payloadcms/plugin-ecommerce` and `@payloadcms/db-postgres` in `^3.90.0`, PostgreSQL with transactions enabled, positive numeric IDs and the stock inventory field. Configure RSD with two decimals.

```sh
pnpm add payload-corvuspay-adapter@^0.5.0 payload-payment-shared@^0.3.0
```

Add the following payment method to `ecommercePlugin({ payments: { paymentMethods: [payment] }, ... })`. Set Payload's `serverURL` to the public HTTPS origin. Apply your Payload schema migration before accepting payments.

```ts
import { corvuspayAdapter } from 'payload-corvuspay-adapter'

const payment = corvuspayAdapter({
  storeId: process.env.CORVUSPAY_STORE_ID!,
  secretKey: process.env.CORVUSPAY_SECRET_KEY!,
  certificateBase64: process.env.CORVUSPAY_CERTIFICATE_BASE64!,
  certificatePassword: process.env.CORVUSPAY_CERTIFICATE_PASSWORD!,
  testMode: true,
})
```

**Set `testMode` explicitly. Omitting it selects live payments.** Use separate test credentials, database and inventory. Test orders decrement stock. Obtain the store credentials and password-protected client PFX from your merchant setup. Supply the entire binary PFX encoded as base64. Keep credentials server-side. Invalid certificate configuration throws at startup. Live initiation and confirmation both refuse to proceed without the client certificate.

Configure these public URLs on the merchant account, replacing the example origin and any custom API prefix. Enable server notifications even when using browser returns.

| Purpose | URL |
| --- | --- |
| Success | `https://shop.example.com/api/payments/corvuspay/return` |
| Cancel | `https://shop.example.com/api/payments/corvuspay/cancel` |
| Webhook | `https://shop.example.com/api/payments/corvuspay/webhook` |

| Mode | Checkout POST | Management API base |
| --- | --- | --- |
| Sandbox | `https://wallet.test.corvuspay.com/checkout/` | `https://testcps.corvus.hr/` |
| Live | `https://wallet.corvuspay.com/checkout/` | `https://cps.corvus.hr/` |

## Start payment

For guest carts keep the secret returned when creating the cart. This example assumes a displayed total of 29.98 RSD.

```ts
const response = await fetch('/api/payments/corvuspay/initiate', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    cartID: cart.id, secret: cart.secret, customerEmail,
    billingAddress, shippingAddress,
    corvuspay: { expectedCurrency: 'RSD', totalCents: 2998 },
  }),
})
if (!response.ok) throw new Error('Refresh checkout and try again')
const { redirect } = await response.json()
window.location.assign(redirect)
```

With the ecommerce React provider, register `corvuspayAdapterClient({ label: 'Card' })` from `payload-corvuspay-adapter/client`. Pass the checkout fields via `initiatePayment('corvuspay', { additionalData })`. The provider supplies the cart ID and guest secret.

### Pricing and configuration

All catalog, snapshot, order, transaction and hook amounts use **integer minor units** (100 per RSD). The plugin passes billing address, cart, currency, customer email and shipping address. The adapter re-reads the authorized cart, checks current product or variant prices, quantities, stock and subtotal, then records the priced lines, shipping address, discount and shipping in `transactions.corvuspay.snapshot`. The stock `items` field holds the product, variant and quantity used for inventory. Guests remain unlinked to customer accounts.

- `validateCart(ctx)` may throw to stop checkout. The exported `CheckoutContext` includes the request, cart, customer ID, currency, addresses and `subtotalCents`.
- `resolveDiscountCents(ctx)` returns a discount between zero and the goods subtotal. `resolveShippingCents({ ...ctx, goodsTotalCents })` returns a non-negative shipping charge. Both default to zero and may be async. Revalidate selections from `ctx.req.data` on your server. Client amounts never set these values.
- The total must be positive. Optional `corvuspay.totalCents`, `corvuspay.expectedCurrency`, top-level `expectedCurrency` and legacy `pricing.grandTotal` (major units) only assert what the checkout displayed.
- `lang` defaults to `sr`. `serverUrl` overrides Payload's `serverURL`, with `NEXT_PUBLIC_SERVER_URL` as a final fallback. HTTP is allowed in sandbox. `successUrl` and `cancelUrl` override the default browser URLs. A custom success page must forward the signed fields to the return endpoint.
- `slugMap` accepts the plugin's collection map. Match your actual carts, customers, orders, products, variants and transactions slugs in both configurations, including collection overrides. Keep the default group fields when using `groupOverrides`. The default `label` is CorvusPay.
- For an isolated sandbox without a certificate, opt into `testMode: true, skipSandboxStatus: true`. Signed returns in this mode lack an independent amount check. For offline simulation use `testMode: true, mode: 'mock'` without a certificate. This generates a signed local return with the configured `locale` query value (default `rs`). Shared's production guard requires `ALLOW_MOCK_PAYMENTS=1`. Mock mode and the sandbox bypass are forbidden in live mode.
- `payment.close()` closes the reusable status dispatcher on shutdown. Status requests time out after 30 seconds.

## Routes and settlement

Paths are relative to `/api/payments/corvuspay` with the default API prefix.

| Method and path | Contract |
| --- | --- |
| POST `/initiate` | Stock plugin route. Returns `redirect`, `orderNumber`, `transactionID` and `message`. |
| POST `/start` | Available only with renamed carts. Use instead of stock initiation, which reads the literal carts collection before calling the adapter. Same JSON checkout body. Use `validateCart` for custom product validation. |
| GET `/redirect` | Follow the returned URL unchanged. It carries a signed checkout token. The server builds the form for the exact checkout URL selected by mode. |
| GET or POST `/return` | Signed `order_number`, `approval_code`, `language`, `signature`. GET displays a message. POST accepts JSON or URL-encoded fields and returns only `{ status: 'paid' \| 'duplicate' }`. |
| GET `/cancel` | Informational only. Leaves payment state unchanged. |
| POST `/webhook` | JSON or URL-encoded string fields. Requires `order_number`, `transaction_id`, `status`, `response_code`, `amount` (major units), `currency` and `signature`. Signs all fields except the signature. A settled charge gets HTTP 200 and `{ "status": "OK" }`. |
| POST `/confirm-order` | Stock plugin route. Send the signed return fields plus the same cart and buyer credentials. Requires a readable cart. Calls `finalizeOrder` once and returns the canonical order and transaction IDs, status and message. |

Invalid callback signatures receive 403 on adapter routes. Unverified, declined, ambiguous or failed settlements receive 503 and stay available for investigation. The stock plugin handles its own errors. A failure response is insufficient evidence to charge again. Redact callback URLs, bodies and checkout tokens from logs.

The adapter checks signatures before lookup and re-queries `/status` with mutual TLS. It requires the same order number, amount in minor units, currency code 941, a zero response code and a recognized sale status. It rechecks the transaction under a PostgreSQL cart lock. The plugin finalizes stock confirmation. Other paths atomically write the order, transaction, cart purchase timestamp when present, and inventory. A deleted cart can still settle from the snapshot. Retain the products, variants and payment records while charges are outstanding.

A second paid attempt on the same cart is marked succeeded with `corvuspay.duplicateOrder`, without another order or inventory change. Set `onDuplicatePayment(info, { req })` to record a refund review in your database. The callback runs inside the transaction. Make it idempotent and avoid transferring money there. `info.gatewayTransactionId` is the merchant order number used for refunds. The default handler logs an error. Monitor duplicate rows even when using a custom handler.

### Missed notifications

The webhook can settle without the buyer returning. If neither callback arrives, run the server-only recovery method for outstanding references from a trusted job. The package does not schedule jobs. Reconciliation always requires a certificate.

```ts
import { createLocalReq } from 'payload'

const req = await createLocalReq({}, payload)
await payment.reconcile(req, transaction.corvuspay.orderNumber)
```

Monitor pending rows, failed callbacks and the payment reference in settlement logs. A failed adapter settlement attempts to preserve the verified gateway verdict after rollback. Stock confirmation owns its outer transaction and logs failures. Investigate unknown or closed states with the merchant before changing payment records.

## Refunds

```ts
import { partialRefundPayment } from 'payload-corvuspay-adapter/refund'

const result = await partialRefundPayment(
  { storeId, secretKey, certificateBase64, certificatePassword, testMode: transaction.corvuspay.test },
  transaction.corvuspay.orderNumber,
  10.01,
)
```

`refundPayment` and `partialRefundPayment` accept **major RSD units** for compatibility with 0.4. Both require the original store, explicit boolean `testMode` and a PFX or caller-owned mTLS `dispatcher`. Internally created agents are closed after each call. There is no mock refund or automatic retry.

- A confirmed refund returns `{ success: true }` and optionally `refundId` from the gateway approval code.
- An explicit refusal returns `{ success: false, error }`.
- Local validation failures throw `PaymentError` with `details.outcome === 'not_sent'`.
- Network errors, the 30-second timeout, non-2xx HTTP and ambiguous responses throw with `details.outcome === 'unknown'`. **Keep the refund pending and reconcile in the portal before retrying.** Maintain a durable refund ledger. These helpers do not update Payload.

## Not verified against the live gateway

Tests use simulated gateway replies. Confirm these assumptions with your merchant account before taking real payments.

- Both environments' URLs, v1.6 checkout form fields, 32-character hexadecimal references, country fallback `RS`, success/cancel URL overrides, card authentication and the signed return field set.
- Webhook availability, delivery method, all-string field encoding, sorted key/value HMAC-SHA256, decimal amount, notification statuses, HTTP acknowledgement and retry policy.
- PFX acceptance, UTC timestamps, SHA-1 input order, XML field names, minor-unit status amount, numeric currency, order echo and response codes. The adapter treats `approved`, `authorized` and `completed` as sales with code 0 or 00. Holds, partial completion and unknown states need investigation.
- Full `/refund` and partial `/partial_refund` paths, amount semantics, use of the status-style hash, refusal envelopes, approval-code meaning and duplicate-refund behavior.

MIT
