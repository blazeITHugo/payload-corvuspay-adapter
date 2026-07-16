/**
 * Re-export the shared, secure `resolveCustomerId` from
 * `payload-payment-shared`. The PREVIOUS local version looked up
 * guests by email — identical to COD, but OPPOSITE to Comgate. Guest
 * checkouts with someone else's email would silently link the order
 * to that user's account (account-takeover vector).
 *
 * If this adapter ever truly needs email-based linking, the caller can
 * pass `{ allowEmailLookup: true }` to the shared helper.
 */
export { resolveCustomerId } from 'payload-payment-shared'
