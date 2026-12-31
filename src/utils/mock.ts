import { resolvePaymentMode } from 'payload-payment-shared'

/** @deprecated Legacy credential detection. The adapter requires an explicit mode. */
export function isMockMode(storeId: string, secretKey: string): boolean {
  try {
    return resolvePaymentMode({ merchantId: storeId, secret: secretKey }) === 'mock'
  } catch {
    return false
  }
}

/**
 * Check if transaction ID is from mock mode
 */
export function isMockTransactionId(transId: string): boolean {
  return transId.startsWith('MOCK-')
}
