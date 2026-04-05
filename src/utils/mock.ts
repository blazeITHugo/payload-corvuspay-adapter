import type { CorvusPayStatusResponse } from '../types'

/**
 * Mock store credentials for development
 */
export const MOCK_STORE_ID = 'test-store-id'
export const MOCK_SECRET_KEY = 'test-secret-key'

/**
 * Check if mock mode is enabled based on credentials
 */
export function isMockMode(storeId: string, secretKey: string): boolean {
  return storeId === MOCK_STORE_ID && secretKey === MOCK_SECRET_KEY
}

/**
 * Check if transaction ID is from mock mode
 */
export function isMockTransactionId(transId: string): boolean {
  return transId.startsWith('MOCK-')
}

/**
 * Generate mock transaction ID
 */
export function generateMockTransId(orderNumber: string): string {
  return `MOCK-${orderNumber}-${Date.now()}`
}

/**
 * Create mock checkout redirect URL
 */
export function createMockCheckoutRedirect(
  orderNumber: string,
  serverUrl: string,
  locale: string = 'rs',
): string {
  const mockTransId = generateMockTransId(orderNumber)
  // Simulate successful payment by redirecting directly to confirm
  return `${serverUrl}/${locale}/checkout/confirm-order?order_number=${orderNumber}&transaction_id=${mockTransId}&response_code=00&signature=mock`
}

/**
 * Create mock status response for successful payment
 */
export function createMockStatusResponse(
  orderNumber: string,
  amount: number,
  currency?: string,
): CorvusPayStatusResponse {
  return {
    order_number: orderNumber,
    transaction_id: generateMockTransId(orderNumber),
    status: 'approved',
    amount: amount.toFixed(2),
    currency: currency || 'RSD',
    approval_code: 'MOCK-APPROVAL',
    response_code: '00',
    masked_pan: '************1234',
    card_brand: 'visa',
  }
}

/**
 * Check if mock signature (for callback verification in mock mode)
 */
export function isMockSignature(signature: string): boolean {
  return signature === 'mock'
}
