# payload-corvuspay-adapter

Hosted CorvusPay card payments for the unpatched Payload ecommerce plugin. **RSD only, immediate sale.** The adapter supplies the checkout POST form, browser return, webhook and server-side reconciliation. The storefront starts payment and follows a URL. No custom routes are required.

[Example Payload config](docs/payload.config.ts) · [Migration from 0.4.0](CHANGELOG.md) · [Testing and release](docs/testing.md)

## Gateway setup

**No exchange in this package has been run against the real CorvusPay gateway.** Tests simulate the gateway. The host must [schedule `reconcilePending`](#required-setup--schedule-reconciliation) before accepting payments. Webhook delivery is unconfirmed.

### Install and configure

**Release prerequisite** — Publish `payload-payment-shared@0.3.0` first and verify its registry integrity matches the lockfile with a clean frozen install. CI covers Payload 3.97.0 with the matching plugin and Postgres adapter on Node 22 and 24. The peer range also permits earlier 3.x releases starting at 3.90.0.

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
  storefrontUrls: {
    success: '/checkout/thanks',
    cancel: '/cart',
    pending: '/checkout/payment-status',
  },
})
```

**Set `testMode` explicitly. Omitting it selects live payments.** Use separate test credentials, database and inventory. Test orders decrement stock. Obtain the store credentials and password-protected client PFX from your merchant setup. Supply the entire binary PFX encoded as base64. Keep credentials server-side. Invalid certificate configuration throws at startup. Live mode requires credentials at startup. Test mode defers missing store credentials until first use so Payload config generation can run without secrets. Even mock returns need a signing secret. Live initiation and confirmation both refuse to proceed without the client certificate.

Configure these public URLs on the merchant account, replacing the example origin and any custom API prefix. Enable server notifications if available. Configure the three storefront pages in the example or use the safe defaults below.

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

All catalog, snapshot, order, transaction and hook amounts use **integer minor units** (100 per RSD). The plugin passes billing address, cart, currency, customer email and shipping address. The adapter re-reads the authorized cart, checks current product or variant prices, quantities, stock and subtotal, then records the priced lines, shipping address, discount and shipping in `transactions.corvuspay.snapshot`. The stock `items` field holds the product, variant and quantity used for inventory. Guests remain unlinked to customer accounts. Paying leaves the cart attached to its customer.

Shipping addresses use scalar text fields from the order schema. Checkout trims values, drops unknown keys and checks required fields, length limits and field validators. Keep validators side-effect free. If an older address fails validation after payment, the adapter omits shipping, logs the reference and sets `corvuspay.addressReview`. Hold fulfillment until staff resolve it from the transaction snapshot. A shipping-only Payload validation error during order creation triggers one retry after rollback. Custom order schemas and hooks must allow the shipping address to be omitted for this recovery. Enforce additional delivery requirements in `validateCart`.

If a host hook rejects the shipping address during stock `/confirm-order`, the retry can commit an order without shipping while the stock route returns **HTTP 500**. Its original finalizer has already been consumed. Retry the same signed confirmation with the same buyer credentials. It returns **HTTP 200** with the existing order when the cart is still readable. Do not start a second payment.

- `validateCart(ctx)` may throw to stop checkout. The exported `CheckoutContext` includes the request, cart, customer ID, currency, addresses and `subtotalCents`.
- `resolveDiscountCents(ctx)` returns a discount between zero and the goods subtotal. `resolveShippingCents({ ...ctx, goodsTotalCents })` returns a non-negative shipping charge. Both default to zero and may be async. Revalidate selections from `ctx.req.data` on your server. Client amounts never set these values.
- The total must be positive. Optional `corvuspay.totalCents`, `corvuspay.expectedCurrency`, top-level `expectedCurrency` and legacy `pricing.grandTotal` (major units) only assert what the checkout displayed.
- `lang` defaults to `sr`. `serverUrl` overrides Payload's `serverURL`, with `NEXT_PUBLIC_SERVER_URL` as a final fallback. HTTP is allowed in sandbox. `successUrl` and `cancelUrl` override the gateway callback URLs, independently of `storefrontUrls`. A custom success page must forward the signed fields to the return endpoint.
- `slugMap` accepts the plugin's collection map. Match your actual carts, customers, orders, products, variants and transactions slugs in both configurations, including collection overrides. Keep the default group fields when using `groupOverrides`. The default `label` is CorvusPay.
- For an isolated sandbox without a certificate, opt into `testMode: true, skipSandboxStatus: true`. The adapter refuses to start with this bypass whenever `NODE_ENV=production`. `next build` and `next start` set that value, so the bypass works under `next dev` and in tests but not on a deployed staging site. Use a sandbox certificate or mock mode there. Signed returns in this mode lack an independent amount check. For offline simulation use `testMode: true, mode: 'mock'` without a certificate. This generates a signed local return with the configured `locale` query value (default `rs`). Shared's production guard requires `ALLOW_MOCK_PAYMENTS=1`. Mock mode and the sandbox bypass are forbidden in live mode.
- `payment.close()` closes the reusable status dispatcher on shutdown. Status requests time out after 30 seconds.

## Routes and settlement

Paths are relative to `/api/payments/corvuspay` with the default API prefix.

| Method and path | Contract |
| --- | --- |
| POST `/initiate` | Stock plugin route. Returns `redirect`, `orderNumber`, `transactionID` and `message`. The plugin answers every adapter error with HTTP 500 and a generic message. The error code and field are in the server log. |
| POST `/start` | Available only with renamed carts. Use instead of stock initiation, which reads the literal carts collection before calling the adapter. Same JSON checkout body. Use `validateCart` for custom product validation. A line break in a form value returns HTTP 400 with `code` and `field`. |
| GET `/redirect` | Follow the signed URL unchanged. Forms expire locally after 30 minutes. Expired and unavailable navigations receive a 303 to the pending page. API clients receive 410 for expiry and 409 for a closed checkout. A late verified payment can still settle. |
| GET or POST `/return` | Signed `order_number`, `approval_code`, optional `language`, and `signature`. POST accepts JSON or URL-encoded fields. Other parameters are ignored. API callers receive a JSON status. |
| GET or POST `/cancel` | Informational only. Leaves payment state unchanged. API callers receive `{ status: 'cancelled' }`. |
| POST `/webhook` | JSON or URL-encoded fields. Require a signed reference, matching major-unit `amount` and `currency`. New live notifications trigger a status check, including declines and voids. Accepted notifications receive 200 and `{ "status": "OK" }`. |
| POST `/confirm-order` | Stock plugin route. Send the signed return fields plus the same cart and buyer credentials. With the React provider pass them as `confirmOrder('corvuspay', { additionalData })`. The `currency` it adds is ignored. Requires a readable cart. Calls `finalizeOrder` once and returns the canonical order and transaction IDs, status and message. |

The gateway HMAC covers string fields in alphabetical order, excluding `signature`. Returns allow `approval_code`, optional `language` and `order_number`. Webhooks allow `amount`, `approval_code`, `currency`, `order_number`, `response_code`, `status`, `timestamp` and `transaction_id`. On a return the signature is checked over those three fields only. Storefront parameters and the stock provider's `cartID`, `currency` and `secret` are ignored. A notification with any other string field is rejected. Numeric JSON amounts are checked against the snapshot separately.

Checkout text is not filtered for gateway field names. The allowed notification fields and the status check over mutual TLS keep a signed checkout form from passing as a notification. Only a line break or NUL is refused, in the values copied into the signed form: the email and the `firstName`, `lastName`, `addressLine1`, `city`, `postalCode` and `phone` of the shipping and billing address. A browser would submit other bytes than the signed ones. The error is a `PaymentError` with code `INVALID_CHECKOUT_FIELD`, status 400 and `details.field`, for example `shippingAddress.addressLine1`. Line breaks in product titles become spaces in the cart description.

The signed checkout string has no separators either. Buyer text that spells gateway parameters, such as `order_number` or `require_complete`, could otherwise be posted to the gateway as those parameters under the form's signature. Each of those names contains an underscore, so an email or address value with an underscore is left out of the prefilled form. The buyer is not refused, types that value at the gateway, and the order keeps what was entered.

Navigations (`Sec-Fetch-Mode: navigate` or `Accept: text/html`) receive a 303 to the configured storefront. Defaults are `/?payment=success`, `/?payment=cancel` and `/?payment=pending` on the configured server. Only a paid return includes the opaque reference in the URL fragment `#order_number=…`. Read it before loading analytics and clear it with `history.replaceState`. Fragments stay out of HTTP requests and referrers but are visible to scripts on the page. A reference alone never authorizes access to an order. The pending page handles unavailable, failed, duplicate, refunded and review outcomes. Advise the buyer to contact the store before trying another payment.

Invalid signatures receive 403 on adapter API routes. Ambiguous or unavailable settlements receive 503. The stock plugin handles its own errors and requires a finalized order to report success. A failure response is insufficient evidence to charge again. Redact callback URLs, bodies and checkout tokens from logs.

The adapter checks signatures before lookup and verifies both live approvals and declines against `/status` with mutual TLS. Approval requires response code zero, the exact minor-unit amount and currency code 941. The status must be absent or one of `approved`, `authorized` and `completed` (case-insensitive). An empty or unknown status cannot establish payment. The adapter always requests an immediate sale (`require_complete=false`). A store switched to pre-authorisation on the gateway side is not supported, because a hold reported as `authorized` would be treated as a payment. A declined attempt leaves the transaction pending so a later successful retry on the same reference can settle. Any order number echo must match. Duplicate or conflicting verdict fields fail closed. Settled replays reuse the linked order. Stock REST confirmation releases its empty database transaction during the gateway call and starts another before taking the lock. A direct caller owns any supplied transaction.

Initiation and settlement use the common PostgreSQL advisory lock key `'payment:cart:' + cartId`. Use the same key across payment methods. The plugin finalizes stock confirmation. Other paths atomically write the order, transaction, cart purchase timestamp when present, and inventory. A deleted cart can still settle from the snapshot. Retain the products, variants and payment records while charges are outstanding.

A second paid attempt on the same cart is marked succeeded with `corvuspay.duplicateOrder`. A charge verified after the host closes the payment or the sweep expires it is marked succeeded with the previous state in `corvuspay.closedStatus`. Both require refund review and leave orders and inventory unchanged. Set `onDuplicatePayment(info, { req })` to record the review in your database. For late payments `info.sibling` is null and `info.reason` is `late`. The callback runs inside the transaction. Make it idempotent and avoid transferring money there. `info.gatewayTransactionId` is the merchant order number for refunds. Monitor both fields even when using a custom handler.

### Required setup — schedule reconciliation

**Schedule a trusted cron job before enabling payments.** Run it regularly, for example every five minutes. A customer may close the browser and webhook delivery is unproven. The adapter supplies the helper. Your host supplies the schedule and monitoring. Reconciliation requires the client certificate.

```ts
import { createLocalReq } from 'payload'

const req = await createLocalReq({}, payload)
const { results } = await payment.reconcilePending(req, {
  olderThanMinutes: 10,
  maxAgeHours: 24,
  limit: 25,
})
```

These are the defaults. Each run handles at most 100 rows for the configured store and mode. The indexed `corvuspay.reconcileAt` is the earliest time of the next check. It starts at checkout and advances before each attempt, including unavailable checks. Rows that are due go oldest first, with ID as the tie-breaker. The sweep writes its own bookkeeping fields without collection hooks. Remove any pre-release `afterId` and `nextAfterId` cursor handling. Overlapping runs can repeat status requests. Size the job for sequential 30-second timeouts.

Set `maxAgeHours` to at least one hour, allowing a minimum 30-minute margin after local form expiry. Keep `olderThanMinutes` below this cutoff. The sweep never closes a payment by age alone. A row past the cutoff gets a final status request:

- A payment creates the order, also when the job or the gateway was down for days.
- A readable answer that is not a payment marks the row `expired`. A charge first verified after that requires refund review.
- No usable answer (gateway unreachable, unreadable reply, mismatch) leaves the row `pending` and logs a warning. The next check waits 30 minutes, then twice as long each time, up to one day. `corvuspay.reconcileFailures` counts these checks.

A row the adapter cannot read, for example after a manual edit of its amount or cart, backs off on the same schedule at any age.

#### Manual review

After 12 such checks, about a week, the sweep stops polling the row, logs an error and sets `corvuspay.manualReview`. The result status is `manual-review`. The row stays `pending`, so a late callback or `await payment.reconcile(req, orderNumber)` can still create its order.

| `manualReview` | Meaning |
| --- | --- |
| `status-unavailable` | Past `maxAgeHours` and the gateway never gave a usable answer. Look the reference up in the merchant portal. |
| `paid-without-order` | A verified payment is saved on the row but no order could be created, or the gateway no longer reports the payment (set at the first such answer past `maxAgeHours`). Refund it or fix the cause. |
| `unreadable` | The stored row fails the adapter's own checks. Compare it with the snapshot and the portal. |

Monitor this field. After fixing the cause call `payment.reconcile(req, orderNumber)`. A fresh gateway answer clears the mark. To close the row instead, set its status by hand. To return it to the sweep, clear `manualReview` and set `reconcileFailures` to zero.

Monitor aging pending rows, `manual-review` and unavailable results and settlement failures. Unavailable checks log at warning level. The settlement log includes the reference, verdict and bounded error name and message. The adapter attempts to preserve a verified charge after rollback, including on stock REST confirmation. Investigate unknown or closed states with the merchant before changing payment records.

### Deployment — database pool

A settlement holds one pooled connection for its transaction and waits for the cart lock on it. Callbacks, browser returns, initiation and the sweep use no second connection while they hold the lock. For that reason the adapter writes the cart's `purchasedAt` itself, on the same connection and without cart hooks. Host hooks that run during settlement must pass `req` to every Payload call.

The stock `/confirm-order` route still needs a second connection per request. The plugin marks the cart purchased through `payload.update`, and its cart hook reads products outside the transaction. If every connection is held by a confirmation, none can finish. Set the pool size above the number of confirmations that can run at the same moment, with room for other traffic, and set `connectionTimeoutMillis` so that an exhausted pool fails requests instead of waiting for ever. A failed confirmation can be retried and the sweep recovers the order.

```ts
db: postgresAdapter({
  pool: { connectionString: process.env.DATABASE_URL, max: 20, connectionTimeoutMillis: 10_000 },
})
```

## Refunds

```ts
import { refundPayment } from 'payload-corvuspay-adapter/refund'

const result = await refundPayment(
  { storeId, secretKey, certificateBase64, certificatePassword, testMode: transaction.corvuspay.test },
  transaction.corvuspay.orderNumber,
  { amountMinor: transaction.amount, transactionAmountMinor: transaction.amount },
)
```

**Full refunds only.** Partial refunds are excluded from 0.5.0 because the gateway meaning of `new_amount` is unverified. The full refund request follows the vendor PHP SDK and has not been run against the gateway.

`refundPayment` requires two equal, positive **integer minor-unit** amounts from the trusted transaction. It sends no amount to the gateway. This breaks 0.4 calls with a positional major-unit number. Supply the original store, explicit boolean `testMode` and a PFX or caller-owned mTLS `dispatcher`. Internally created agents are closed after each call. There is no mock refund or automatic retry.

- A confirmed refund returns `{ success: true }` and optionally `refundId` from the gateway approval code.
- An explicit refusal, including a gateway `<errors>` description on HTTP 400, returns `{ success: false, error }`.
- Local validation failures throw `PaymentError` with `details.outcome === 'not_sent'`.
- Network errors, the 30-second timeout, other HTTP failures and ambiguous responses throw with `details.outcome === 'unknown'`. **Keep the refund pending and reconcile in the portal before retrying.** Treat `details.httpStatus` and the response excerpt `details.body` (up to 1,024 characters) as sensitive. Maintain a durable refund ledger and enforce cumulative limits yourself. This helper does not update Payload.

## Not verified against the live gateway

Tests use simulated replies. Before taking payments, exercise a sandbox sale through card authentication, both browser return methods, a cancellation, a missed callback, status retrieval and a full refund. Confirm PFX acceptance, webhook availability, encoding, retries, UTC timestamps, version 1.6, the signed fields and the meaning of refund approval codes. Check what `/status` answers for a reference whose buyer never reached the payment form. Only a `trans-status` reply with a non-zero response code expires an abandoned checkout. Any other answer ends in `manualReview: status-unavailable`.

Remaining differences from the production integration are listed below.

| Area | Production integration | Public 0.5 |
| --- | --- | --- |
| Reference | Timestamp and transaction ID | 32 random hexadecimal characters |
| Cart | Localized product and variant option lookups | Snapshot of available product title/name and populated option labels, fallback `Item`. Same quantity format and 255-character cap. |
| Cardholder | Shipping fields and raw country | Trimmed shipping fields with billing fallback, uppercase two-letter country or `RS` |
| Checkout handoff | Encoded form and target in URL, no CSP | Derived-key token, local 30-minute expiry, fixed gateway target and nonce CSP without `form-action`. Neither sends `best_before`. |
| Browser | Storefront success and cancel pages | API callbacks followed by configured 303 destinations. Only paid navigation includes the reference, in a fragment. |
| Return | Optional language and lowercase hex, application-specific recovery | Optional language and either hex case. Signature over the three return fields required before lookup. Other parameters ignored. Recovery uses a trusted server job. |
| Status transport | Same fields and SHA-1 ordering | Refuses redirects. Live payments require a certificate. Only explicit test simulation may skip status. Settled replays skip the request. |
| Status XML | Lenient parser v4 and numeric conversion | Parser v5, single root, no DTD or entity expansion. Permits leading whitespace, raw ampersands and integral decimal formatting. Rejects duplicate, nested and contradictory verdicts, a mismatched echo and non-decimal numeric syntax. |
| Webhook | JSON, signed string fields, approved status, decimal prefix parsing | Also accepts forms. Checks the complete decimal amount, including JSON numbers, rounded to two places. Checks only allowed signed fields. Verifies live approvals and declines over mTLS. Certificate-free test notifications require a known success status and zero response code to settle. |
| Webhook responses | Invalid signature 401, unknown reference 404, mismatch 400 | 403, 503 and 503 respectively. Verified declines and voids receive 200 and remain pending. |
| Refund | Both endpoints use amount, numeric currency, timestamp and the status hash | Full signs key + order + store. Partial refunds are unavailable. Explicit mode, no mock refunds. |

MIT
