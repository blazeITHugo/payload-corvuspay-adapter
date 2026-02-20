export interface RefundResult {
  success: boolean
  refundId?: string
  error?: string
}

/**
 * Refund a CorvusPay payment.
 *
 * @param orderNumber - CorvusPay order number from the original payment
 * @param amount - Amount to refund in RSD
 * @returns RefundResult
 */
// TODO: Implement CorvusPay refund API call - POST to refund/partial-refund endpoint
export async function refundPayment(
  orderNumber: string,
  amount: number,
): Promise<RefundResult> {
  console.log(
    `[CorvusPay Refund STUB] Refund requested: orderNumber=${orderNumber}, amount=${amount} RSD`,
  )

  return {
    success: true,
    refundId: `stub-${Date.now()}`,
  }
}
