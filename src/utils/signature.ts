import { createHmac } from 'crypto'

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
export function calculateSignature(
  params: Record<string, string>,
  secretKey: string
): string {
  // Sort keys alphabetically
  const sortedKeys = Object.keys(params).sort()

  // Concatenate key+value pairs
  const dataToSign = sortedKeys
    .map((key) => `${key}${params[key]}`)
    .join('')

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
  signature: string,
  secretKey: string
): boolean {
  // Remove signature from params before calculating
  const paramsWithoutSignature = { ...params }
  delete paramsWithoutSignature.signature

  const calculatedSignature = calculateSignature(paramsWithoutSignature, secretKey)

  // Constant-time comparison to prevent timing attacks
  if (calculatedSignature.length !== signature.length) {
    return false
  }

  let result = 0
  for (let i = 0; i < calculatedSignature.length; i++) {
    result |= calculatedSignature.charCodeAt(i) ^ signature.charCodeAt(i)
  }

  return result === 0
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
  additionalParams?: Record<string, string>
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
    }
  })

  // Calculate and add signature
  params.signature = calculateSignature(params, secretKey)

  return params
}
