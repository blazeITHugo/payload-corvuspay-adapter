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
  MOCK_STORE_ID,
  MOCK_SECRET_KEY,
  isMockMode,
  isMockTransactionId,
} from './utils'
