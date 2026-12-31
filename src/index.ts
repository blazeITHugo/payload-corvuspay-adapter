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
  CheckoutContext,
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
export type { RefundResult, RefundConfig, RefundAmount } from './refund'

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
export { REFUND_REQUEST_TIMEOUT_MS } from './refund'
