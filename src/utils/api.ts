import { XMLParser } from 'fast-xml-parser'
import type { Agent } from 'undici'
import type { CorvusPayStatusResponse } from '../types'
import { PaymentError } from './errors'
import { calculateSha1Hash } from './signature'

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
 * Numeric ISO 4217 codes for the currencies CorvusPay supports that we
 * actually settle on. §3.1 of the Integration Manual lists the full set;
 * we extend on demand. Used for /status where `currency_code` is numeric,
 * unlike the Form Service which takes the alphabetic code.
 */
const NUMERIC_CURRENCY_CODES: Record<string, string> = {
  RSD: '941',
  EUR: '978',
  USD: '840',
  GBP: '826',
  CHF: '756',
  HRK: '191',
  BAM: '977',
  MKD: '807',
  PLN: '985',
  RON: '946',
  CZK: '203',
  HUF: '348',
  DKK: '208',
  NOK: '578',
  SEK: '752',
  CAD: '124',
  AUD: '036',
  RUB: '643',
  BHD: '048',
  ISK: '352',
  BGN: '975',
  ALL: '008',
  TRY: '949',
  ILS: '376',
  AED: '784',
  CNY: '156',
  JPY: '392',
}

/**
 * Resolve an alphabetic ISO 4217 code (e.g. 'EUR') to the numeric string
 * (e.g. '978') required by the CorvusPay /status `currency_code` param.
 * If already numeric, returns as-is. Throws if the currency is unknown.
 */
export function getNumericCurrencyCode(currency: string): string {
  if (!currency) {
    throw new PaymentError('Cannot resolve numeric currency code: input is empty')
  }
  if (/^\d+$/.test(currency)) {
    return currency
  }
  const code = NUMERIC_CURRENCY_CODES[currency.toUpperCase()]
  if (!code) {
    throw new PaymentError(`Unsupported currency for CorvusPay status API: ${currency}`)
  }
  return code
}

/**
 * Format a Date as CorvusPay's `yyyyMMddHHmmss` UTC timestamp string per
 * Integration Manual §4.1.10.
 */
export function formatCorvusTimestamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    date.getUTCFullYear().toString() +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds())
  )
}

/**
 * CorvusPay XML parser — shared instance, cheap to reuse. Disables
 * attribute parsing because the /status response uses text-only tags.
 */
const xmlParser = new XMLParser({
  ignoreAttributes: true,
  parseAttributeValue: false,
  parseTagValue: false,
  trimValues: true,
})

type XmlStatusNode = Record<string, string | number | null | undefined>

function readString(node: XmlStatusNode, key: string): string | undefined {
  const raw = node[key]
  if (raw === null || raw === undefined || raw === '') {
    return undefined
  }
  return String(raw)
}

function readNumber(node: XmlStatusNode, key: string): number | undefined {
  const raw = node[key]
  if (raw === null || raw === undefined || raw === '') {
    return undefined
  }
  const n = Number(raw)
  return Number.isFinite(n) ? n : undefined
}

/**
 * Check card payment status via CorvusPay Management API (§4.1.10).
 *
 * Requires an mTLS client certificate (§2.1) — pass an undici Agent built
 * from the merchant-issued PFX bundle. The call will fail at TLS handshake
 * without it.
 *
 * @param storeId          Store ID (numeric string)
 * @param secretKey        Security key from Merchant Portal → Stores → Edit
 * @param orderNumber      The merchant's order_number used at checkout
 * @param currency         Alphabetic (e.g. 'EUR') or numeric ('978') ISO 4217
 * @param testMode         Use testcps.corvus.hr sandbox when true
 * @param dispatcher       undici Agent carrying the PFX cert
 */
export async function getPaymentStatus(
  storeId: string,
  secretKey: string,
  orderNumber: string,
  currency: string,
  testMode: boolean,
  dispatcher: Agent,
): Promise<CorvusPayStatusResponse> {
  const apiUrl = getApiUrl(testMode)
  const version = '1.6'
  const timestamp = formatCorvusTimestamp()
  const currencyCode = getNumericCurrencyCode(currency)

  // §4.1.10: hash = SHA1(key + order_number + store_id + currency_code + timestamp + version)
  const hashInput = `${secretKey}${orderNumber}${storeId}${currencyCode}${timestamp}${version}`
  const hash = calculateSha1Hash(hashInput)

  const body = new URLSearchParams({
    store_id: storeId,
    order_number: orderNumber,
    currency_code: currencyCode,
    timestamp,
    version,
    hash,
  })

  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), 30_000)

  let response: Response
  try {
    response = await fetch(`${apiUrl}status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: controller.signal,
      dispatcher,
    } as RequestInit & { dispatcher: Agent })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new PaymentError('CorvusPay API request timed out (30s)')
    }
    throw error
  } finally {
    clearTimeout(timeoutId)
  }

  if (!response.ok) {
    throw new PaymentError(
      `CorvusPay status API error: ${response.status} ${response.statusText}`,
    )
  }

  const xmlText = await response.text()
  const parsed = xmlParser.parse(xmlText) as Record<string, unknown>

  // Error envelope per §6.4.2: <errors><description>Illegal operation</description>…</errors>
  if (parsed.errors) {
    const errors = parsed.errors as XmlStatusNode
    const description = readString(errors, 'description') ?? 'Unknown CorvusPay error'
    const action = readString(errors, 'action')
    throw new PaymentError(
      action ? `CorvusPay error: ${description} (${action})` : `CorvusPay error: ${description}`,
    )
  }

  const status = parsed['trans-status'] as XmlStatusNode | undefined
  if (!status) {
    throw new PaymentError('CorvusPay status response missing <trans-status> root')
  }

  return {
    orderNumber: readString(status, 'order-number') ?? orderNumber,
    transactionAmount: readNumber(status, 'transaction-amount') ?? 0,
    transactionDateAndTime: readString(status, 'transaction-date-and-time') ?? '',
    status: readString(status, 'status') ?? '',
    responseMessage: readString(status, 'response-message') ?? '',
    responseCode: readNumber(status, 'response-code') ?? 0,
    currencyCode: readString(status, 'currency-code') ?? currencyCode,
    ccType: readString(status, 'cc-type'),
    cardDetails: readString(status, 'card-details'),
    referenceNumber: readString(status, 'reference-number'),
    approvalCode: readString(status, 'approval-code'),
    acquirerCode: readNumber(status, 'acquirer-code'),
    transactionType: readNumber(status, 'transaction-type'),
    installmentsNumber: readNumber(status, 'installments-number') ?? null,
    cardholderName: readString(status, 'cardholder-name'),
    cardholderSurname: readString(status, 'cardholder-surname'),
    cardholderCountry: readString(status, 'cardholder-country'),
    cardholderEmail: readString(status, 'cardholder-email'),
  }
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
