import { PaymentError } from 'payload-payment-shared'
import { requireVerification, type Settings } from './settings'
import { verifySignature } from './utils/signature'
import { getPaymentStatus, formatAmount } from './utils/api'

export type Proof =
  | { kind: 'return'; orderNumber: string; approvalCode: string }
  | { kind: 'webhook'; orderNumber: string; fields: Record<string, string> }
  | { kind: 'reconcile'; orderNumber: string }

export function validReference(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
}

export function authenticate(
  config: Settings,
  body: Record<string, unknown>,
  kind: 'return' | 'webhook',
): Proof {
  const { order_number, approval_code, language, signature } = body
  const invalid = new PaymentError('Invalid CorvusPay signature', {
    code: 'SIGNATURE_INVALID',
    status: 403,
    details: { orderNumber: validReference(order_number) ? order_number : undefined },
  })
  if (!validReference(order_number)) throw invalid
  if (kind === 'return') {
    if (
      typeof approval_code !== 'string' ||
      !approval_code.trim() ||
      typeof language !== 'string' ||
      !language.trim() ||
      !verifySignature({ approval_code, language, order_number }, signature, config.secretKey)
    )
      throw invalid
    return { kind, orderNumber: order_number, approvalCode: approval_code }
  }
  if (!Object.values(body).every((value) => typeof value === 'string')) throw invalid
  const fields = body as Record<string, string>
  if (
    !fields.status ||
    !fields.transaction_id ||
    !fields.response_code ||
    !fields.currency ||
    !fields.amount ||
    !verifySignature(fields, signature, config.secretKey)
  )
    throw invalid
  return { kind, orderNumber: order_number, fields }
}

const charged = new Set(['approved', 'authorized', 'completed'])

export async function verifyCharge(config: Settings, proof: Proof, amount: number) {
  requireVerification(config)
  const { orderNumber } = proof
  const mismatch = new PaymentError('CorvusPay verification failed', { code: 'PAYMENT_MISMATCH' })
  const declined = new PaymentError('Payment not confirmed', { code: 'PAYMENT_NOT_APPROVED' })
  if (proof.kind === 'webhook') {
    const { fields } = proof
    if (
      !/^\d+(\.\d{1,2})?$/.test(fields.amount) ||
      formatAmount(Number(fields.amount)) !== formatAmount(amount / 100) ||
      fields.currency !== 'RSD'
    )
      throw mismatch
    if (!charged.has(fields.status.toLowerCase()) || !/^00?$/.test(fields.response_code))
      throw declined
  }
  if (!config.dispatcher) {
    if (proof.kind === 'reconcile')
      throw new PaymentError('Certificate required', { code: 'STATUS_UNVERIFIABLE' })
    return proof.kind === 'webhook'
      ? {
          status: proof.fields.status,
          transId: proof.fields.transaction_id,
          responseCode: proof.fields.response_code,
          approvalCode: proof.fields.approval_code,
        }
      : { status: 'approved', approvalCode: proof.approvalCode }
  }

  const result = await getPaymentStatus(
    config.storeId,
    config.secretKey,
    orderNumber,
    'RSD',
    config.testMode,
    config.dispatcher,
  )
  if (
    result.orderNumber !== orderNumber ||
    result.transactionAmount !== amount ||
    result.currencyCode !== '941'
  )
    throw mismatch
  if (result.responseCode !== 0 || /^(declined|voided|refunded|reversed|failed|cancelled)$/i.test(result.status))
    throw declined
  return {
    status: result.status,
    responseCode: String(result.responseCode),
    approvalCode: result.approvalCode,
    transId: result.referenceNumber,
  }
}
