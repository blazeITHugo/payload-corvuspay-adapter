/**
 * CorvusPay checkout form parameters
 * Sent to https://wallet.corvuspay.com/checkout/
 */
export interface CorvusPayCheckoutRequest {
  /**
   * API version
   */
  version: '1.6'

  /**
   * Merchant's store identifier
   */
  store_id: string

  /**
   * Unique order number (your transaction ID)
   */
  order_number: string

  /**
   * Payment page language (sr, en, hr, sl)
   */
  language: string

  /**
   * Currency code (RSD for Serbia)
   */
  currency: string

  /**
   * Amount in format "1234.56"
   */
  amount: string

  /**
   * Cart items description
   */
  cart: string

  /**
   * HMAC-SHA256 signature
   */
  signature: string

  /**
   * Require authorization only (two-phase)
   * 'true' or 'false' as string
   */
  require_complete: 'true' | 'false'

  /**
   * Customer email (optional)
   */
  cardholder_email?: string

  /**
   * Cardholder name (optional)
   */
  cardholder_name?: string

  /**
   * Cardholder surname (optional)
   */
  cardholder_surname?: string

  /**
   * Cardholder address (optional)
   */
  cardholder_address?: string

  /**
   * Cardholder city (optional)
   */
  cardholder_city?: string

  /**
   * Cardholder ZIP code (optional)
   */
  cardholder_zip_code?: string

  /**
   * Cardholder country code (MANDATORY - ISO 3166-1 alpha-2)
   */
  cardholder_country_code: string

  /**
   * Cardholder phone (optional)
   */
  cardholder_phone?: string
}

/**
 * CorvusPay success_url redirect parameters (manual §3.4.1.1)
 * Signature is calculated from: approval_code, language, order_number
 */
export interface CorvusPayCallbackParams {
  /**
   * Order number (your transaction ID)
   */
  order_number: string

  /**
   * HMAC-SHA256 signature (calculated from approval_code, language, order_number)
   */
  signature: string

  /**
   * Language code
   */
  language: string

  /**
   * Bank approval code (present only for successful transactions)
   */
  approval_code: string
}

/**
 * CorvusPay webhook notification payload
 */
export interface CorvusPayWebhookPayload {
  /**
   * Order number (your transaction ID)
   */
  order_number: string

  /**
   * CorvusPay transaction ID
   */
  transaction_id: string

  /**
   * Payment status: approved, declined, voided, partially_refunded, refunded
   */
  status: 'approved' | 'declined' | 'voided' | 'partially_refunded' | 'refunded'

  /**
   * Approval code (for approved transactions)
   */
  approval_code?: string

  /**
   * Response code
   */
  response_code: string

  /**
   * Amount
   */
  amount: string

  /**
   * Currency
   */
  currency: string

  /**
   * HMAC-SHA256 signature
   */
  signature: string

  /**
   * Timestamp
   */
  timestamp?: string
}

/**
 * CorvusPay payment status response (from status API)
 */
export interface CorvusPayStatusResponse {
  /**
   * Order number
   */
  order_number: string

  /**
   * CorvusPay transaction ID
   */
  transaction_id: string

  /**
   * Payment status
   */
  status: 'approved' | 'declined' | 'pending' | 'voided' | 'refunded'

  /**
   * Amount
   */
  amount: string

  /**
   * Currency
   */
  currency: string

  /**
   * Approval code
   */
  approval_code?: string

  /**
   * Response code
   */
  response_code?: string

  /**
   * Card masked PAN
   */
  masked_pan?: string

  /**
   * Card brand (visa, mastercard, etc.)
   */
  card_brand?: string
}

/**
 * Internal payment request for building checkout form
 */
export interface CorvusPayPaymentRequest {
  orderNumber: string
  amount: number // In RSD (will be formatted to string)
  currency: string
  cart: string
  customerEmail?: string
  customerName?: string
  customerSurname?: string
  customerAddress?: string
  customerCity?: string
  customerZip?: string
  customerCountry?: string
  customerPhone?: string
}
