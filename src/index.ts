/**
 * CorvusPay payment adapter for PayloadCMS
 *
 * @packageDocumentation
 */

// Main adapter
export { corvuspayAdapter } from './corvuspayAdapter'

// Types
export type {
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
} from './types'

// Refund
export { refundPayment, partialRefundPayment } from './refund'
export type { RefundResult, RefundConfig } from './refund'

// Utils (for advanced usage)
//
// NOTE: `MOCK_STORE_ID` / `MOCK_SECRET_KEY` are intentionally NOT
// re-exported from the public API (audit P1). Consumers should switch
// to the explicit `PAYMENT_MOCK_MODE=true` env flag (or an adapter
// `mode: 'mock'` config option) instead of string-literal credentials.
// Tests inside this package that still need the literals import them
// directly from `./utils/mock`.
export {
  PaymentError,
  calculateSignature,
  verifySignature,
  buildCheckoutParams,
  CORVUSPAY_CHECKOUT_URL,
  CORVUSPAY_CHECKOUT_URL_TEST,
  CORVUSPAY_API_URL,
  CORVUSPAY_API_URL_TEST,
  getCheckoutUrl,
  getApiUrl,
  formatAmount,
  buildCartDescription,
  getPaymentStatus,
  buildCheckoutRedirectUrl,
  isMockMode,
  isMockTransactionId,
} from './utils'
