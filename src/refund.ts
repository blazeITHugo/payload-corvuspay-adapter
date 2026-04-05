import { getApiUrl, formatAmount } from './utils/api'
import { calculateSignature } from './utils/signature'
import { PaymentError } from './utils/errors'
import { isMockMode } from './utils/mock'

export interface RefundResult {
  success: boolean
  refundId?: string
  error?: string
}

export interface RefundConfig {
  storeId: string
  secretKey: string
  testMode?: boolean
}

/**
 * Refund a CorvusPay payment via the Management API.
 *
 * @param config - Adapter config with storeId, secretKey, testMode
 * @param orderNumber - CorvusPay order number from the original payment
 * @param amount - Amount to refund in currency units (e.g., 1234.56 RSD)
 * @returns RefundResult
 */
export async function refundPayment(
  config: RefundConfig,
  orderNumber: string,
  amount: number,
): Promise<RefundResult> {
  const { storeId, secretKey, testMode = false } = config

  // Mock mode for testing
  if (isMockMode(storeId, secretKey)) {
    console.log(
      `[CorvusPay Refund MOCK] Refund: orderNumber=${orderNumber}, amount=${amount}`,
    )
    return { success: true, refundId: `mock-refund-${Date.now()}` }
  }

  const apiUrl = getApiUrl(testMode)
  const timestamp = Math.floor(Date.now() / 1000).toString()

  const params: Record<string, string> = {
    store_id: storeId,
    order_number: orderNumber,
    amount: formatAmount(amount),
    timestamp,
  }

  const signature = calculateSignature(params, secretKey)

  try {
    const response = await fetch(`${apiUrl}refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...params, signature }),
    })

    if (!response.ok) {
      const text = await response.text().catch(() => '')
      return {
        success: false,
        error: `CorvusPay API error ${response.status}: ${text || response.statusText}`,
      }
    }

    const data = (await response.json()) as {
      response_code?: string
      approval_code?: string
      error?: string
      error_message?: string
    }

    if (data.error) {
      return {
        success: false,
        error: `CorvusPay refund error: ${data.error_message || data.error}`,
      }
    }

    return {
      success: true,
      refundId: data.approval_code || `refund-${orderNumber}-${Date.now()}`,
    }
  } catch (error) {
    throw new PaymentError(
      `CorvusPay refund request failed: ${error instanceof Error ? error.message : String(error)}`,
      { code: 'REFUND_FAILED' },
    )
  }
}

/**
 * Partial refund a CorvusPay payment via the Management API.
 *
 * @param config - Adapter config with storeId, secretKey, testMode
 * @param orderNumber - CorvusPay order number from the original payment
 * @param amount - Partial amount to refund
 * @returns RefundResult
 */
export async function partialRefundPayment(
  config: RefundConfig,
  orderNumber: string,
  amount: number,
): Promise<RefundResult> {
  const { storeId, secretKey, testMode = false } = config

  if (isMockMode(storeId, secretKey)) {
    return { success: true, refundId: `mock-partial-refund-${Date.now()}` }
  }

  const apiUrl = getApiUrl(testMode)
  const timestamp = Math.floor(Date.now() / 1000).toString()

  const params: Record<string, string> = {
    store_id: storeId,
    order_number: orderNumber,
    amount: formatAmount(amount),
    timestamp,
  }

  const signature = calculateSignature(params, secretKey)

  try {
    const response = await fetch(`${apiUrl}partial_refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...params, signature }),
    })

    if (!response.ok) {
      const text = await response.text().catch(() => '')
      return {
        success: false,
        error: `CorvusPay API error ${response.status}: ${text || response.statusText}`,
      }
    }

    const data = (await response.json()) as {
      response_code?: string
      approval_code?: string
      error?: string
      error_message?: string
    }

    if (data.error) {
      return {
        success: false,
        error: `CorvusPay partial refund error: ${data.error_message || data.error}`,
      }
    }

    return {
      success: true,
      refundId: data.approval_code || `partial-refund-${orderNumber}-${Date.now()}`,
    }
  } catch (error) {
    throw new PaymentError(
      `CorvusPay partial refund request failed: ${error instanceof Error ? error.message : String(error)}`,
      { code: 'PARTIAL_REFUND_FAILED' },
    )
  }
}
