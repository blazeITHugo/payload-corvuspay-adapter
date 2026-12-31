// Config types
export type {
  CorvusPayAdapterArgs,
  CheckoutContext,
  CorvusPayAdapterClientArgs,
  CorvusPayCurrency,
  CorvusPayLanguage,
} from './config'

// API types
export type {
  CorvusPayCheckoutRequest,
  CorvusPayCallbackParams,
  CorvusPayWebhookPayload,
  CorvusPayStatusResponse,
  CorvusPayPaymentRequest,
} from './api'

/**
 * Return type from initiatePayment
 */
export interface InitiatePaymentReturnType {
  message: string
  redirect: string
  orderNumber: string
  transactionID: string | number
}

/**
 * Return type from confirmOrder
 */
export interface ConfirmOrderReturnType {
  status: 'paid' | 'duplicate'
  message: string
  orderID: string | number
  transactionID: string | number
}
