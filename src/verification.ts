import { PaymentError } from 'payload-payment-shared'
import { requireCredentials, requireVerification, type Settings } from './settings'
import { callbackFields, verifySignature } from './utils/signature'
import { getPaymentStatus, formatAmount } from './utils/api'

export type Proof =
  | { kind: 'return'; orderNumber: string; approvalCode: string }
  | { kind: 'webhook'; orderNumber: string; fields: Record<string, string> }
  | { kind: 'reconcile'; orderNumber: string; final?: boolean }

export function validReference(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
}

export function authenticate(
  config: Settings,
  body: Record<string, unknown>,
  kind: 'return' | 'webhook',
): Proof {
  requireCredentials(config)
  const { order_number, approval_code, language, signature } = body
  const invalid = new PaymentError('Invalid CorvusPay signature', {
    code: 'SIGNATURE_INVALID',
    status: 403,
    details: { orderNumber: validReference(order_number) ? order_number : undefined },
  })
  if (!validReference(order_number)) throw invalid
  const allowed = callbackFields[kind]
  const fields: Record<string, string> = {}
  for (const [key, value] of Object.entries(body)) {
    if (key === 'signature' || typeof value !== 'string') continue
    if (!allowed.includes(key)) {
      // Only notifications have a closed set of signed fields. Returns also
      // carry storefront parameters and stock provider credentials.
      if (kind === 'webhook') throw invalid
      continue
    }
    fields[key] = value
  }
  if (!verifySignature(fields, signature, config.secretKey)) throw invalid
  if (kind === 'return') {
    if (
      typeof approval_code !== 'string' ||
      !approval_code.trim() ||
      (language != null && typeof language !== 'string')
    )
      throw invalid
    return { kind, orderNumber: order_number, approvalCode: approval_code }
  }
  // JSON numbers are outside the signature. Compare them to the stored price
  // and always verify a live charge independently over mTLS.
  if (typeof body.amount === 'number') fields.amount = String(body.amount)
  if (typeof body.response_code === 'number') fields.response_code = String(body.response_code)
  return { kind, orderNumber: order_number, fields }
}

const charged = new Set(['approved', 'authorized', 'completed'])

// Only a previously verified success can keep a pending order recoverable
// past the normal sweep window after order creation rolled back.
export function savedCharge(fields: { status?: string; responseCode?: string }) {
  return fields.responseCode === '0' && charged.has(fields.status?.toLowerCase() ?? '')
}

export function checkWebhook(proof: Proof, amount: number) {
  if (proof.kind !== 'webhook') return
  const { fields } = proof
  if (
    !/^\d+(?:\.\d+)?$/.test(fields.amount?.trim()) ||
    formatAmount(Number(fields.amount)) !== formatAmount(amount / 100) ||
    fields.currency !== 'RSD'
  )
    throw new PaymentError('CorvusPay verification failed', { code: 'PAYMENT_MISMATCH' })
}

export async function verifyCharge(config: Settings, proof: Proof, amount: number) {
  requireVerification(config)
  const { orderNumber } = proof
  const mismatch = new PaymentError('CorvusPay verification failed', { code: 'PAYMENT_MISMATCH' })
  const declined = new PaymentError('Payment not confirmed', { code: 'PAYMENT_NOT_APPROVED' })
  checkWebhook(proof, amount)
  if (proof.kind === 'webhook' && !config.dispatcher) {
    const { fields } = proof
    const status = fields.status?.trim().toLowerCase() || 'unknown'
    const paid = charged.has(status) && /^0+$/.test(fields.response_code?.trim() ?? '')
    return {
      outcome: paid ? ('paid' as const) : ('pending' as const),
      status,
      transId: fields.transaction_id,
      responseCode: fields.response_code,
      approvalCode: fields.approval_code,
    }
  }
  if (!config.dispatcher) {
    if (proof.kind !== 'return')
      throw new PaymentError('Certificate required', { code: 'STATUS_UNVERIFIABLE' })
    return {
      outcome: 'paid' as const,
      status: 'approved',
      approvalCode: proof.approvalCode,
      transId: undefined,
    }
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
  const paid = result.responseCode === 0
  // The XML reader supplies approved/declined only for an absent status.
  if (paid !== charged.has(result.status.toLowerCase())) throw declined
  return {
    outcome: paid ? ('paid' as const) : ('pending' as const),
    status: result.status,
    responseCode: String(result.responseCode),
    approvalCode: result.approvalCode,
    transId: result.referenceNumber,
  }
}
