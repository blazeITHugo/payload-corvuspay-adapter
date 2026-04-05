import type { CorvusPayStatusResponse } from '../types'
import { PaymentError } from './errors'
import { calculateSignature } from './signature'

/**
 * CorvusPay checkout URL (production)
 */
export const CORVUSPAY_CHECKOUT_URL = 'https://wallet.corvuspay.com/checkout/'

/**
 * CorvusPay checkout URL (test/sandbox)
 */
export const CORVUSPAY_CHECKOUT_URL_TEST = 'https://wallet.test.corvuspay.com/checkout/'

/**
 * CorvusPay Management API URL (production)
 * Used for: complete, cancel, refund, partial_refund, status, next_sub_payment
 * Requires client certificate authentication
 */
export const CORVUSPAY_API_URL = 'https://cps.corvus.hr/'

/**
 * CorvusPay Management API URL (test/sandbox)
 */
export const CORVUSPAY_API_URL_TEST = 'https://testcps.corvus.hr/'

/**
 * Get checkout URL based on test mode
 */
export function getCheckoutUrl(testMode: boolean): string {
  return testMode ? CORVUSPAY_CHECKOUT_URL_TEST : CORVUSPAY_CHECKOUT_URL
}

/**
 * Get API URL based on test mode
 */
export function getApiUrl(testMode: boolean): string {
  return testMode ? CORVUSPAY_API_URL_TEST : CORVUSPAY_API_URL
}

/**
 * Format amount for CorvusPay (string with 2 decimal places)
 * CorvusPay expects: "1234.56" format
 *
 * @param amount - Amount in currency units (e.g., 1234.56 RSD)
 * @returns Formatted amount string
 */
export function formatAmount(amount: number): string {
  return amount.toFixed(2)
}

/**
 * Build cart description from items
 *
 * @param items - Cart items with name and quantity
 * @returns Cart description string
 */
export function buildCartDescription(items: Array<{ name: string; quantity: number }>): string {
  if (items.length === 0) {
    return 'Order items'
  }

  return items
    .map((item) => `${item.quantity}x ${item.name}`)
    .join(', ')
    .substring(0, 255) // CorvusPay cart field limit
}

/**
 * Check payment status via CorvusPay API
 *
 * @param storeId - Store ID
 * @param secretKey - Secret key
 * @param orderNumber - Order number to check
 * @param testMode - Use test environment
 * @returns Payment status response
 */
export async function getPaymentStatus(
  storeId: string,
  secretKey: string,
  orderNumber: string,
  testMode: boolean,
): Promise<CorvusPayStatusResponse> {
  const apiUrl = getApiUrl(testMode)
  const timestamp = Math.floor(Date.now() / 1000).toString()

  const params = {
    store_id: storeId,
    order_number: orderNumber,
    timestamp,
  }

  const signature = calculateSignature(params, secretKey)

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 30_000)

  let response: Response
  try {
    response = await fetch(`${apiUrl}status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ...params,
        signature,
      }),
      signal: controller.signal,
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new PaymentError('CorvusPay API request timed out (30s)')
    }
    throw error
  } finally {
    clearTimeout(timeout)
  }

  if (!response.ok) {
    throw new PaymentError(`CorvusPay API error: ${response.status} ${response.statusText}`)
  }

  const data = (await response.json()) as CorvusPayStatusResponse & {
    error?: string
    error_message?: string
  }

  if (data.error) {
    throw new PaymentError(`CorvusPay error: ${data.error_message || data.error}`)
  }

  return data
}

/**
 * Build redirect URL for CorvusPay checkout (GET - deprecated, kept for compatibility)
 *
 * @param checkoutUrl - Base checkout URL
 * @param params - Checkout parameters with signature
 * @returns Full redirect URL with query params
 * @deprecated Use buildPostRedirectUrl instead - CorvusPay requires POST
 */
export function buildCheckoutRedirectUrl(
  checkoutUrl: string,
  params: Record<string, string>,
): string {
  const searchParams = new URLSearchParams(params)
  return `${checkoutUrl}?${searchParams.toString()}`
}

/**
 * Build redirect URL to the intermediate POST form route.
 * CorvusPay requires form POST, not GET. This encodes params as base64url
 * and redirects to our own route that renders an auto-submitting form.
 *
 * @param serverUrl - Our server base URL
 * @param checkoutUrl - CorvusPay checkout URL (target of POST)
 * @param params - Checkout parameters with signature
 * @returns URL to our intermediate POST form route
 */
export function buildPostRedirectUrl(
  serverUrl: string,
  checkoutUrl: string,
  params: Record<string, string>,
): string {
  const encodedParams = Buffer.from(JSON.stringify(params)).toString('base64url')
  const encodedTarget = Buffer.from(checkoutUrl).toString('base64url')
  return `${serverUrl}/api/payments/corvuspay-redirect?d=${encodedParams}&t=${encodedTarget}`
}
