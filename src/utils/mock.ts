import type { CorvusPayStatusResponse } from '../types'
import { resolvePaymentMode } from 'payload-payment-shared'

/**
 * Legacy mock store credentials for development.
 *
 * @deprecated Prefer setting `PAYMENT_MOCK_MODE=true` via env or passing
 * an explicit `mode: 'mock'` flag in adapter config. String-literal
 * credentials will be rejected in `NODE_ENV=production` without
 * `ALLOW_MOCK_PAYMENTS=1` — see `payload-payment-shared/src/mockMode.ts`.
 */
export const MOCK_STORE_ID = 'test-store-id'
export const MOCK_SECRET_KEY = 'test-secret-key'

/**
 * Check if mock mode is enabled.
 *
 * Delegates to `resolvePaymentMode`, which:
 *   - Accepts legacy literal credentials only in non-prod `NODE_ENV`.
 *   - Accepts `PAYMENT_MOCK_MODE=true` env flag.
 *   - Refuses mock mode in production unless `ALLOW_MOCK_PAYMENTS=1`.
 *
 * Callers that want to force live mode regardless of env can pass
 * `resolvePaymentMode({ mode: 'live' })` directly.
 */
export function isMockMode(storeId: string, secretKey: string): boolean {
  try {
    return resolvePaymentMode({ merchantId: storeId, secret: secretKey }) === 'mock'
  } catch {
    // resolvePaymentMode throws in production with dangerous config —
    // treat that as "not mock mode" (the thrown error is already
    // surfaced at factory time via `new PaymentError(...)`).
    return false
  }
}

/**
 * Check if transaction ID is from mock mode
 */
export function isMockTransactionId(transId: string): boolean {
  return transId.startsWith('MOCK-')
}

/**
 * Generate mock transaction ID
 */
export function generateMockTransId(orderNumber: string): string {
  return `MOCK-${orderNumber}-${Date.now()}`
}

/**
 * Create mock checkout redirect URL
 */
export function createMockCheckoutRedirect(
  orderNumber: string,
  serverUrl: string,
  locale: string = 'rs',
): string {
  const mockTransId = generateMockTransId(orderNumber)
  // Simulate successful payment by redirecting directly to confirm
  return `${serverUrl}/${locale}/checkout/confirm-order?order_number=${orderNumber}&transaction_id=${mockTransId}&response_code=00&signature=mock`
}

/**
 * Create mock status response for successful payment.
 * Shape mirrors CorvusPayStatusResponse (parsed <trans-status> XML), so
 * the mock branch in confirmOrder can read the same fields as the live
 * branch without a type split.
 */
export function createMockStatusResponse(
  orderNumber: string,
  amount: number,
  currency?: string,
): CorvusPayStatusResponse {
  const numericCurrency =
    (currency || 'RSD').toUpperCase() === 'EUR'
      ? '978'
      : (currency || 'RSD').toUpperCase() === 'RSD'
        ? '941'
        : '941'

  return {
    orderNumber,
    transactionAmount: Math.round(amount),
    transactionDateAndTime: new Date()
      .toISOString()
      .replace(/[-:TZ.]/g, '')
      .slice(0, 14),
    status: 'completed',
    responseMessage: 'approved',
    responseCode: 0,
    currencyCode: numericCurrency,
    ccType: 'visa',
    cardDetails: '400000xxxx0000',
    referenceNumber: `MOCK-RRN-${orderNumber.slice(0, 12)}`,
    approvalCode: 'MOCK-APPROVAL',
    acquirerCode: 0,
    transactionType: 0,
    installmentsNumber: null,
    cardholderName: 'Mock',
    cardholderSurname: 'Buyer',
    cardholderCountry: 'Serbia',
    cardholderEmail: 'mock.buyer@example.com',
  }
}


/**
 * Check if mock signature (for callback verification in mock mode)
 */
export function isMockSignature(signature: string): boolean {
  return signature === 'mock'
}
