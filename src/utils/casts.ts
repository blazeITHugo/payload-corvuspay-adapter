/**
 * Typed unwrappers for Payload documents returned by `payload.find` /
 * `payload.findByID` inside the CorvusPay adapter.
 *
 * Mirrors the pattern in `payload-comgate-adapter/src/utils/casts.ts` — the
 * plugin-ecommerce contract hands us `transactionsSlug` as a runtime string,
 * so the doc shape is opaque to TypeScript at the adapter site. Rather than
 * scatter `as unknown as CorvuspayTransaction` casts across the adapter,
 * this helper concentrates the narrowing in one runtime-guarded boundary.
 */

// The canonical implementation now lives in `payload-payment-shared`
// (single source of truth across all adapters). This file stays as a thin
// re-export so `./utils` barrel + adapter imports are unchanged.
export { asTransactionDoc } from 'payload-payment-shared'
