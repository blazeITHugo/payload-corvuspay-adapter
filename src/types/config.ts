import type {
  PaymentAdapterArgs,
  PaymentAdapterClientArgs,
} from '@payloadcms/plugin-ecommerce/types'
import type { Currency } from 'payload-payment-shared'

/**
 * Supported CorvusPay languages
 */
export type CorvusPayLanguage = 'sr' | 'en' | 'hr' | 'sl' | 'de' | 'it'

/**
 * Supported CorvusPay currencies (ISO 4217), narrowed from the shared
 * `Currency` superset in `payload-payment-shared`. CorvusPay is currently
 * RSD-only on the merchant accounts we use — the adapter also explicitly
 * rejects non-RSD at runtime in `initiatePayment` for defence in depth.
 *
 * Using `Extract<Currency, ...>` keeps the union structurally compatible
 * with the shared `Currency` type used by carts / orders / invoices.
 */
export type CorvusPayCurrency = Extract<Currency, 'RSD'>

/**
 * Server-side CorvusPay adapter configuration
 */
export interface CorvusPayAdapterArgs extends PaymentAdapterArgs {
  /**
   * CorvusPay Store ID
   * Get this from CorvusPay Merchant Portal
   */
  storeId: string

  /**
   * CorvusPay Secret Key for HMAC-SHA256 signatures
   * Get this from CorvusPay Merchant Portal
   */
  secretKey: string

  /**
   * Base64-encoded PFX certificate for API authentication
   * Optional: only needed for certain API calls
   */
  certificateBase64?: string

  /**
   * Password for the PFX certificate
   */
  certificatePassword?: string

  /**
   * Enable CorvusPay test/sandbox mode
   * When true, payments are processed in sandbox environment
   * @default false
   */
  testMode?: boolean

  /**
   * Payment page language
   * @default 'sr'
   */
  lang?: CorvusPayLanguage

  /**
   * Require complete (two-phase) transaction
   * When true, authorization and capture are separate
   * @default false
   */
  requireComplete?: boolean

  /**
   * Base URL for return redirects
   * If not set, uses NEXT_PUBLIC_SERVER_URL or falls back to localhost:3000
   */
  serverUrl?: string

  /**
   * URL where buyer is redirected after successful payment
   * API v1.6 feature. Overrides the value set in Merchant Portal.
   * If not set, CorvusPay uses the URL from Merchant Portal settings.
   */
  successUrl?: string

  /**
   * URL where buyer is redirected if they cancel the payment
   * API v1.6 feature. Overrides the value set in Merchant Portal.
   * If not set, CorvusPay uses the URL from Merchant Portal settings.
   */
  cancelUrl?: string

  /**
   * Next.js locale for success/cancel URL paths (e.g. 'rs', 'en', 'cs')
   * This is separate from `lang` (CorvusPay UI language).
   * @default 'rs'
   */
  locale?: string
}

/**
 * Client-side CorvusPay adapter configuration
 */
export interface CorvusPayAdapterClientArgs extends PaymentAdapterClientArgs {
  /**
   * Display label for the payment method
   * @default 'CorvusPay'
   */
  label?: string
}
