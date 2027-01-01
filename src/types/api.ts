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
  success_url?: string
  cancel_url?: string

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
  cardholder_country?: string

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
  language?: string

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
  transaction_id?: string | number

  /**
   * Payment status: approved, declined, voided, partially_refunded, refunded
   */
  status: string

  /**
   * Approval code (for approved transactions)
   */
  approval_code?: string | null

  /**
   * Response code
   */
  response_code?: string | number

  /**
   * Amount
   */
  amount: string | number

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
 * CorvusPay /status API response, parsed from the <trans-status> XML
 * envelope per Integration Manual §6.3.11. Fields are named to match the
 * XML tags (dashed → camelCase). Only a handful are documented here; the
 * endpoint returns more, but we keep this interface narrow to what the
 * adapter actually writes to the transaction row.
 */
export interface CorvusPayStatusResponse {
  orderNumber: string
  /** Amount in minor units (integer cents per XML). */
  transactionAmount: number
  transactionDateAndTime: string
  /** e.g. 'completed', 'authorized', 'partially_completed', 'declined', 'voided'. */
  status: string
  responseMessage: string
  /** Zero also requires an absent status or an approved, authorized or completed status. */
  responseCode: number
  /** Numeric ISO 4217 (e.g. '978' for EUR, '941' for RSD). */
  currencyCode: string
  /** Card scheme — 'visa' | 'master' | 'maestro' | 'amex' | 'diners' | 'discover' | 'jcb' | 'dina'. */
  ccType?: string
  /** Masked PAN like '4000001xxxx0000'. */
  cardDetails?: string
  /** Bank Retrieval Reference Number (RRN). Stored as transId. */
  referenceNumber?: string
  approvalCode?: string
  acquirerCode?: number
  transactionType?: number
  installmentsNumber?: number | null
  cardholderName?: string
  cardholderSurname?: string
  cardholderCountry?: string
  cardholderEmail?: string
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
