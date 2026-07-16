# payload-corvuspay-adapter

[![npm version](https://img.shields.io/npm/v/payload-corvuspay-adapter.svg)](https://www.npmjs.com/package/payload-corvuspay-adapter)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

CorvusPay payment gateway adapter for the [PayloadCMS](https://payloadcms.com/) ecommerce plugin.

[CorvusPay](https://www.corvuspay.com/) is a Croatian gateway that processes card payments across Serbia, Croatia and Slovenia. This adapter wires CorvusPay into `@payloadcms/plugin-ecommerce`, persists transactions, enforces server-side pricing, supports full and partial refunds via the Management API (mTLS + SHA1) and ships a built-in mock mode for local dev.

## Current version

`0.4.0` (per `package.json`).

## Installation

```bash
pnpm add payload-corvuspay-adapter
```

## Peer dependencies

```jsonc
{
  "@payloadcms/plugin-ecommerce": "^3.81.0",
  "payload": "^3.81.0",
  "payload-payment-shared": "^0.1.0"
}
```

Hard runtime deps `fast-xml-parser` (refund response parsing) and `undici` (mTLS dispatcher) are declared on this package.

## Shared payment runtime

The adapter consumes `payload-payment-shared` (commit `0cd6307e`). The shared package owns:

| Symbol from `payload-payment-shared` | Used here for                                                                                              |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `PaymentError`                       | Single error class — re-exported as `corvuspayAdapter`'s public `PaymentError`. `instanceof` works across all four payment adapters. |
| `resolveCustomerId(req, email)`      | Default-secure customer resolution (no email lookup for guests).                                            |
| `resolvePaymentMode` / `isMockSignatureValue` | Standardised mock-mode detection used by both initiate/confirm and refund.                         |
| `createCache` / `consoleLogger`      | Available for FK caches / structured logging if added in future.                                            |

## Quick start

### Server

```typescript
// payload.config.ts
import { buildConfig } from 'payload'
import { ecommercePlugin } from '@payloadcms/plugin-ecommerce'
import { corvuspayAdapter } from 'payload-corvuspay-adapter'

export default buildConfig({
  plugins: [
    ecommercePlugin({
      payments: {
        paymentMethods: [
          corvuspayAdapter({
            storeId: process.env.CORVUSPAY_STORE_ID!,
            secretKey: process.env.CORVUSPAY_SECRET_KEY!,
            certificateBase64: process.env.CORVUSPAY_CERT_BASE64,
            certificatePassword: process.env.CORVUSPAY_CERT_PASSWORD,
            testMode: process.env.NODE_ENV !== 'production',
            lang: 'sr',
          }),
        ],
      },
    }),
  ],
})
```

### Client

```typescript
// providers.tsx
import { EcommerceProvider } from '@payloadcms/plugin-ecommerce/client/react'
import { corvuspayAdapterClient } from 'payload-corvuspay-adapter/client'

export function Providers({ children }) {
  return (
    <EcommerceProvider
      paymentMethods={[corvuspayAdapterClient({ label: 'Karticom (CorvusPay)' })]}
    >
      {children}
    </EcommerceProvider>
  )
}
```

### Environment variables

```env
CORVUSPAY_STORE_ID=your-store-id
CORVUSPAY_SECRET_KEY=your-secret-key
# Optional but required for status API + refunds:
CORVUSPAY_CERT_BASE64=base64-encoded-pfx
CORVUSPAY_CERT_PASSWORD=your-pfx-password
```

## Configuration

### `corvuspayAdapter(config)`

| Option                | Type                  | Default       | Description                                                                                                                                                                          |
| --------------------- | --------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `storeId`             | `string`              | **required**  | CorvusPay Store ID from the Merchant Portal.                                                                                                                                         |
| `secretKey`           | `string`              | **required**  | CorvusPay Secret Key for HMAC-SHA256 (checkout) and SHA1 (refund) signatures.                                                                                                        |
| `certificateBase64`   | `string`              | optional      | Base64-encoded PFX bundle for the CorvusPay-issued client certificate. Required for the success-URL status API call AND for refunds. **Bundle yourself — see [Certificate bundling](#certificate-bundling).** |
| `certificatePassword` | `string`              | optional      | Password for the PFX bundle.                                                                                                                                                          |
| `testMode`            | `boolean`             | `false`       | Routes traffic to `test-checkout.corvuspay.com` / `test-cps.corvuspay.com` (sandbox).                                                                                                |
| `lang`                | `CorvusPayLanguage`   | `'sr'`        | Checkout page language. One of `sr`, `en`, `hr`, `sl`, `de`, `it`.                                                                                                                   |
| `requireComplete`     | `boolean`             | `false`       | Two-phase auth + capture mode.                                                                                                                                                        |
| `label`               | `string`              | `'CorvusPay'` | Admin label.                                                                                                                                                                          |
| `serverUrl`           | `string`              | env / `localhost:3000` | Base URL for return redirects. Falls back to `process.env.NEXT_PUBLIC_SERVER_URL`.                                                                                          |
| `successUrl`          | `string`              | derived       | Overrides the success URL set in the Merchant Portal (API v1.6 feature). Default: `${serverUrl}/${locale}/checkout/confirm-order`.                                                    |
| `cancelUrl`           | `string`              | derived       | Overrides the cancel URL set in the Merchant Portal. Default: `${serverUrl}/${locale}/checkout/cancel`.                                                                              |
| `locale`              | `string`              | `'rs'`        | Next.js locale segment used in derived success/cancel URLs (separate from `lang`).                                                                                                   |
| `groupOverrides`      | `{ fields?, admin? }` | —             | Override the `corvuspay` group on the `transactions` collection.                                                                                                                     |

### `corvuspayAdapterClient(config)`

| Option  | Type     | Default       | Description                              |
| ------- | -------- | ------------- | ---------------------------------------- |
| `label` | `string` | `'CorvusPay'` | Display label inside `EcommerceProvider`. |

## Currency support

Currently **only `RSD` (Serbian Dinar)** is supported — `initiatePayment` throws `PaymentError('CorvusPay adapter only supports RSD currency.')` for anything else. CorvusPay itself supports more currencies; widening the adapter is a deliberate future change.

## Certificate bundling

CorvusPay's Management API endpoints (`/refund`, `/partial_refund`, `/checkout-status` per Integration Manual §4.1.10) require **mutual TLS** with a client certificate issued by Corvus Pay d.o.o.

The flow is:

1. Generate a CSR + private key (`private.key`) on your side.
2. Send the CSR to CorvusPay (Ivana on the CorvusPay side).
3. Ivana sends back `cert.crt.pem` (the signed cert), but the adapter expects a `.p12` (PFX) bundle. Bundle it locally:

   ```bash
   openssl pkcs12 -export \
     -in cert.crt.pem \
     -inkey private.key \
     -out cert.p12 \
     -name <alias>
   ```

4. Base64-encode the PFX and pass it via `certificateBase64`:

   ```bash
   base64 -w0 cert.p12
   ```

5. Pass the export password as `certificatePassword`.

### Fail-closed policy

If `certificateBase64` + `certificatePassword` are configured but the dispatcher cannot be built (bad password, malformed PFX, etc.), the adapter throws `PaymentError('CORVUSPAY_CERT_INVALID')` at factory time. The previous behaviour (log a `console.warn` and continue) silently skipped the success-URL status API call and confirmed orders using only URL params — bypassing the very check the certificate exists for.

If you intentionally run without a cert (mock-mode / dev), leave both options unset. The adapter then skips the status call with an info log.

## Runtime behaviour

### `initiatePayment` (success path)

1. Validates `currency === 'RSD'`, `customerEmail` and `cart.subtotal`. Throws `PaymentError` otherwise.
2. Resolves customer via `resolveCustomerId(req, email)` — auth user or `null` for guests.
3. Recomputes the total server-side: `max(0, subtotalCents − discountCents) + shippingCents`. Difference vs. client `pricing.grandTotal > 1 unit` → structured `payload.logger.warn`; the **server** total is what gets persisted and signed.
4. Creates the `transactions` row with `status: 'pending'`, `req` threaded so the multi-tenant `assignTenantFromCurrency` hook reads `x-tenant-id` (commit `40502ef1`). Persists subtotal/discount/shipping/grand total/freeShipping plus addresses, OSS data, invoice type, tax number.
5. Generates `orderNumber = '${epoch}-${transactionId}'` — the timestamp prefix avoids CorvusPay test-env "already processed" errors after local DB resets (CorvusPay test env remembers order numbers permanently).
6. Builds checkout params (HMAC-SHA256 signature) with cardholder pre-fill from the shipping address, mandatory `cardholder_country_code` + `cardholder_country` (P1 fix from commit `f45867cc`), `success_url` + `cancel_url`. CorvusPay requires POST, so the redirect URL is an intermediate route that renders an auto-submit form (`buildPostRedirectUrl`).
7. Mock mode → fabricates redirect, persists `corvuspay.transId = 'MOCK-…'`.
8. On failure: marks the transaction `failed` with `overrideAccess: true` and re-throws as `PaymentError`.

### `confirmOrder` (success path)

1. Looks up the transaction by `corvuspay.orderNumber`. Throws `PaymentError('Transaction not found')` if missing.
2. **Idempotency** — if `transaction.order` is already linked, returns it.
3. **Concurrency guard** — atomically sets `corvuspay.confirming = true`, re-checks `.order`. CorvusPay drives both a server-to-server notification AND a browser redirect to `success_url` for the same transaction; both can land here within milliseconds. Without the guard the order is double-booked. (Same pattern Comgate uses.)
4. Verifies the `success_url` signature (`approval_code` + `language` + `order_number`, per Integration Manual §3.4.1.1) using the shared constant-time `verifySignature` helper. Missing `approval_code` → `PaymentError('APPROVAL_CODE_MISSING')`. Bad signature → `PaymentError('SIGNATURE_INVALID')`.
5. Calls `getPaymentStatus` (§4.1.10) over the mTLS dispatcher to fetch `cardDetails`, `ccType`, `referenceNumber`, `responseCode`. If no dispatcher is configured the call is **skipped** with an info log; if it errors the order still completes with whatever's in the URL.
6. Builds order items with currency-specific prices (`priceInRSD`, `salePriceInRSD`), creates the order with `overrideAccess: true` (webhook has no user/tenant session), passes through OSS VAT data, marks the cart `purchasedAt`, updates the transaction with `status: 'succeeded'` and the `corvuspay.{status, approvalCode, maskedPan, cardBrand, transId, responseCode, confirming: false}` group.

### Customer linking — never `req.user.id`

`confirmOrder` always uses the customer stored on the transaction during `initiatePayment`. It does **not** fall back to `req.user?.id` — the shopper returning to `success_url` may not be the same browser session (shared computer, stale cookie, email click from a different browser). Guest checkouts stay guest; the order keeps `customerEmail`.

## Refunds

```typescript
import { refundPayment, partialRefundPayment } from 'payload-corvuspay-adapter/refund'
import type { RefundConfig, RefundResult } from 'payload-corvuspay-adapter/refund'

const config: RefundConfig = {
  storeId: process.env.CORVUSPAY_STORE_ID!,
  secretKey: process.env.CORVUSPAY_SECRET_KEY!,
  certificateBase64: process.env.CORVUSPAY_CERT_BASE64,
  certificatePassword: process.env.CORVUSPAY_CERT_PASSWORD,
  currency: 'RSD',
  testMode: process.env.NODE_ENV !== 'production',
}

const result: RefundResult = await refundPayment(config, orderNumber, amount)

if (!result.success) {
  console.error(result.error)
}
```

Implementation notes (commit `8616402f`):

- `POST /refund` (full) or `/partial_refund`, `application/x-www-form-urlencoded`, `application/xml` response parsed via `fast-xml-parser`.
- **mTLS via undici Agent**: pass a pre-built `dispatcher` (preferred — share the adapter factory's dispatcher), or pass `certificateBase64` + `certificatePassword` and one will be built per call. **Without either, the call throws `PaymentError('REFUND_MTLS_MISSING')` — fail closed.** The old behaviour (no cert ⇒ plain HTTPS) blew up at the TLS handshake against real CorvusPay with a cryptic network error.
- **SHA1 hash** over `secretKey + order_number + store_id + currency_code + timestamp + version` (numeric currency code resolved via `getNumericCurrencyCode`). The old refund code used HMAC-SHA256 + JSON; do not regress.
- 30-second timeout via `AbortController`. `AbortError` → `PaymentError('REFUND_TIMEOUT')`. Other network errors → `PaymentError('REFUND_NETWORK_ERROR', { cause })`.
- Mock mode (resolved via `resolvePaymentMode` from the shared package) returns `{ success: true, refundId: 'mock-…' }` without hitting the network.

## Webhook

CorvusPay posts async notifications to the merchant's configured webhook URL:

```
POST https://yourdomain.com/api/payments/corvuspay/webhook
```

Verify the signature with the exported `verifySignature(params, signature, secretKey)` (constant-time compare with length guard) and call `confirmOrder` — the idempotency + concurrency guards already protect against duplicates from the parallel browser redirect.

## Transaction `corvuspay` group

Persisted on the `transactions` collection (visible when `paymentMethod === 'corvuspay'`):

| Field          | Type   | Description                              |
| -------------- | ------ | ---------------------------------------- |
| `orderNumber`  | `text` | Internal order reference (`epoch-txid`). |
| `transId`      | `text` | CorvusPay transaction id.                |
| `status`       | `text` | Last seen status (`approved` etc.).      |
| `approvalCode` | `text` | Bank approval code.                      |
| `responseCode` | `text` | Response code (`0`/`00` = success).      |
| `maskedPan`    | `text` | Masked card number from status API.      |
| `cardBrand`    | `text` | Card brand (Visa / Mastercard / …).      |

Internal field: `confirming` (concurrency flag set during order creation).

Override via `groupOverrides.fields`.

## Mock mode

Activated automatically when `storeId` and `secretKey` match the documented mock literals (audit P1: do **not** import `MOCK_STORE_ID` / `MOCK_SECRET_KEY` from the public API — they are intentionally kept private). For tests inside this package that need them, import from `./utils/mock`. Set `PAYMENT_MOCK_MODE=true` (or `mode: 'mock'` on refund config) in production code.

In mock mode:

- No real API calls — checkout redirects to a synthesised URL that pretends to come back from CorvusPay.
- Mock signature short-circuits verification.
- `confirmOrder` returns mock card details from `createMockStatusResponse`.
- Refunds short-circuit to `{ success: true, refundId: 'mock-…' }`.

## TypeScript surface

```typescript
import { corvuspayAdapter } from 'payload-corvuspay-adapter'
import { corvuspayAdapterClient } from 'payload-corvuspay-adapter/client'
import { refundPayment, partialRefundPayment } from 'payload-corvuspay-adapter/refund'
import type {
  CorvusPayAdapterArgs,
  CorvusPayAdapterClientArgs,
  CorvusPayLanguage,
  CorvusPayCheckoutRequest,
  CorvusPayCallbackParams,
  CorvusPayWebhookPayload,
  CorvusPayStatusResponse,
  CorvusPayPaymentRequest,
  InitiatePaymentReturnType,
  ConfirmOrderReturnType,
} from 'payload-corvuspay-adapter'
import type { RefundResult, RefundConfig } from 'payload-corvuspay-adapter/refund'
```

Plus the re-exported utilities for advanced use: `PaymentError`, `calculateSignature`, `verifySignature`, `buildCheckoutParams`, `CORVUSPAY_CHECKOUT_URL`, `CORVUSPAY_CHECKOUT_URL_TEST`, `CORVUSPAY_API_URL`, `CORVUSPAY_API_URL_TEST`, `getCheckoutUrl`, `getApiUrl`, `formatAmount`, `buildCartDescription`, `getPaymentStatus`, `buildCheckoutRedirectUrl`, `isMockMode`, `isMockTransactionId`.

## Recent changes

| Commit     | Change                                                                                                                                       |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `8616402f` | P0 — refund via mTLS + SHA1 (was HMAC-SHA256 + JSON, would never authenticate). P0 — concurrency guard on `confirmOrder` (matches Comgate). P1 — fail-closed if certificate is configured but dispatcher build fails. |
| `0105f837` | Rewrite `getPaymentStatus` per Integration Manual §4.1.10.                                                                                   |
| `c7abdb2e` | Persist `transId` + `responseCode` from the success-URL status fetch.                                                                        |
| `f45867cc` | Send both `cardholder_country_code` and `cardholder_country` to CorvusPay (validation + form prefill).                                       |
| `3a08ce28` | Use the correct CorvusPay parameter name for country prefill.                                                                                |
| `40502ef1` | Pass `req` to transaction create so the tenant hook can read `x-tenant-id`.                                                                  |
| `f7df6fdb` | `overrideAccess` on `confirmOrder` (matches Comgate).                                                                                        |
| `5573aa7b` | Link transactions to customer via email lookup (now in shared package).                                                                      |
| `e59d0409` | `crypto.timingSafeEqual` for signatures + always validate tenant.                                                                            |
| `b830dbeb` | Use `PaymentError` in refund for structured error handling.                                                                                  |
| `438dad07` | Prefix order numbers with timestamp to avoid test-env conflicts.                                                                             |
| `441c8951` | Publish `0.3.0` alongside Comgate `0.3.0` and COD `0.1.0`.                                                                                   |
| `2209d361` | Convert to ESM-first (`type: module`).                                                                                                       |
| `5533b8a1` | Replace `Record` casts with shared utilities.                                                                                                |

## Getting CorvusPay credentials

1. Register at the [CorvusPay Merchant Portal](https://merchant.corvuspay.com) (production) or [Test Portal](https://test-merchant.corvuspay.com).
2. Complete merchant verification.
3. Note your Store ID + Secret Key.
4. For the Management API: send Ivana a CSR + your account details, receive `cert.crt.pem`, [bundle into PFX](#certificate-bundling), upload to your secrets store.
5. Configure success / cancel / webhook URLs in the portal.

## License

MIT © [blaze IT s.r.o.](https://www.blazeit.sk/)

## Links

- [CorvusPay documentation](https://cps.corvuspay.com/documentation/)
- [Test merchant portal](https://test-merchant.corvuspay.com)
- [PayloadCMS ecommerce plugin](https://payloadcms.com/docs/ecommerce/overview)
