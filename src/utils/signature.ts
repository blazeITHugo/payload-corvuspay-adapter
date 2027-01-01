import { createHmac, hkdfSync, timingSafeEqual } from 'crypto'
import { PaymentError } from './errors'

// The SDK sorts field names lexically and joins names and values without delimiters.
export const callbackFields = {
  return: ['approval_code', 'language', 'order_number'],
  webhook: [
    'amount', 'approval_code', 'currency', 'order_number', 'response_code',
    'status', 'timestamp', 'transaction_id',
  ],
}

const reserved = new Set([
  ...callbackFields.return, ...callbackFields.webhook, 'signature',
  'cancel_url', 'cart', 'require_complete', 'store_id', 'success_url', 'version',
  'cardholder_address', 'cardholder_city', 'cardholder_country', 'cardholder_country_code',
  'cardholder_email', 'cardholder_name', 'cardholder_phone', 'cardholder_surname',
  'cardholder_zip_code',
])

// Escaping would change the data CorvusPay receives. Reject embedded wire
// keys and characters that HTML form submission would normalize instead.
export function checkPrefill(value: string) {
  if (/[\0\r\n]/.test(value) || [...reserved].some((key) => value.includes(key)))
    throw new PaymentError('Reserved field sequence in CorvusPay checkout data', {
      code: 'INVALID_CHECKOUT_FIELD',
      status: 400,
    })
}

/**
 * Calculate HMAC-SHA256 signature for CorvusPay
 *
 * CorvusPay signature calculation:
 * 1. Sort parameters alphabetically by key
 * 2. Concatenate key+value pairs (no separator)
 * 3. Calculate HMAC-SHA256 with secret key
 * 4. Return hex-encoded result
 *
 * @param params - Parameters to sign (key-value pairs)
 * @param secretKey - CorvusPay secret key
 * @returns Hex-encoded HMAC-SHA256 signature
 */
export function calculateSignature(params: Record<string, string>, secretKey: string): string {
  // Sort keys alphabetically
  const sortedKeys = Object.keys(params).sort()

  // Concatenate key+value pairs
  const dataToSign = sortedKeys.map((key) => `${key}${params[key]}`).join('')

  // Calculate HMAC-SHA256
  const hmac = createHmac('sha256', secretKey)
  hmac.update(dataToSign, 'utf8')

  return hmac.digest('hex')
}

/**
 * Verify HMAC-SHA256 signature from CorvusPay callback
 *
 * @param params - Parameters received (including signature)
 * @param signature - Signature to verify
 * @param secretKey - CorvusPay secret key
 * @returns True if signature is valid
 */
export function verifySignature(
  params: Record<string, string>,
  signature: unknown,
  secretKey: string,
): boolean {
  if (typeof signature !== 'string' || !/^[0-9a-f]{64}$/i.test(signature)) return false
  const paramsWithoutSignature = { ...params }
  delete paramsWithoutSignature.signature

  const calculatedSignature = calculateSignature(paramsWithoutSignature, secretKey)

  return timingSafeEqual(Buffer.from(calculatedSignature, 'hex'), Buffer.from(signature, 'hex'))
}

/**
 * Build checkout form parameters with signature
 *
 * @param storeId - CorvusPay store ID
 * @param orderNumber - Unique order number
 * @param amount - Amount as string "1234.56"
 * @param currency - Currency code (RSD)
 * @param cart - Cart description
 * @param language - Language code
 * @param requireComplete - Two-phase transaction flag
 * @param secretKey - Secret key for signing
 * @param additionalParams - Optional additional parameters
 * @returns Parameters with signature ready for form submission
 */
export function buildCheckoutParams(
  storeId: string,
  orderNumber: string,
  amount: string,
  currency: string,
  cart: string,
  language: string,
  requireComplete: boolean,
  secretKey: string,
  additionalParams?: Record<string, string>,
): Record<string, string> {
  const params: Record<string, string> = {
    version: '1.6',
    store_id: storeId,
    order_number: orderNumber,
    amount,
    currency,
    cart,
    language,
    require_complete: requireComplete ? 'true' : 'false',
    ...additionalParams,
  }

  // Remove undefined/empty values
  Object.keys(params).forEach((key) => {
    if (params[key] === undefined || params[key] === '') {
      delete params[key]
    } else if (key.startsWith('cardholder_') || key === 'cart') {
      checkPrefill(params[key])
    }
  })

  // Calculate and add signature
  params.signature = calculateSignature(params, secretKey)

  return params
}

export function checkoutKey(secret: string) {
  return Buffer.from(hkdfSync('sha256', secret, '', 'corvuspay/redirect/v1', 32)).toString('hex')
}
