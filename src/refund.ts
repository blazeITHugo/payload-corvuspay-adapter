import type { Agent } from 'undici'
import { PaymentError, type RefundResult } from 'payload-payment-shared'
import { getApiUrl, formatAmount, formatCorvusTimestamp } from './utils/api'
import { calculateSha1Hash } from './utils/hash'
import { createCorvusPayDispatcher } from './utils/tls'
import { envelope, readString } from './utils/xml'

export type { RefundResult }

export interface RefundConfig {
  storeId: string
  secretKey: string
  currency?: 'RSD'
  /** Must match the original transaction. No environment fallback. */
  testMode: boolean
  /** A caller-supplied mTLS agent remains the caller's responsibility. */
  dispatcher?: Agent
  certificateBase64?: string
  certificatePassword?: string
}

export const REFUND_REQUEST_TIMEOUT_MS = 30_000

async function send(
  config: RefundConfig,
  endpoint: 'refund' | 'partial_refund',
  orderNumber: string,
  amount: number,
): Promise<RefundResult> {
  const notSent = (code: string) =>
    new PaymentError('Invalid CorvusPay refund configuration or input', {
      code,
      details: { outcome: 'not_sent', endpoint, orderNumber },
    })
  const { storeId, secretKey, currency = 'RSD', testMode } = config
  if (typeof testMode !== 'boolean' || 'mode' in config) throw notSent('REFUND_MODE_REQUIRED')
  if (currency !== 'RSD') throw notSent('REFUND_CURRENCY_UNSUPPORTED')
  if (
    !storeId?.trim() ||
    !secretKey?.trim() ||
    !orderNumber?.trim() ||
    !Number.isFinite(amount) ||
    amount <= 0 ||
    !Number.isSafeInteger(Math.round(amount * 100)) ||
    Number(formatAmount(amount)) !== amount
  )
    throw notSent('REFUND_INVALID_INPUT')

  let dispatcher = config.dispatcher
  if (!dispatcher) {
    if (!config.certificateBase64 || !config.certificatePassword)
      throw notSent('REFUND_MTLS_MISSING')
    try {
      dispatcher = createCorvusPayDispatcher(config.certificateBase64, config.certificatePassword)
    } catch {
      throw notSent('REFUND_MTLS_INVALID')
    }
  }

  const timestamp = formatCorvusTimestamp()
  const version = '1.6'
  const hash = calculateSha1Hash(secretKey + orderNumber + storeId + '941' + timestamp + version)
  const body = new URLSearchParams({
    store_id: storeId,
    order_number: orderNumber,
    currency_code: '941',
    amount: formatAmount(amount),
    timestamp,
    version,
    hash,
  })

  try {
    const response = await fetch(getApiUrl(testMode) + endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      redirect: 'error',
      signal: AbortSignal.timeout(REFUND_REQUEST_TIMEOUT_MS),
      dispatcher,
      body,
    } as RequestInit & { dispatcher: Agent })
    const xml = await response.text()
    if (!response.ok) throw new Error('HTTP error')
    const { name, fields } = envelope(xml)
    const description = readString(fields, 'description')
    if (name === 'errors' && description) return { success: false, error: description }
    if (name !== 'trans-status' && name !== 'response') throw new Error('Unexpected root')
    if ('response-code' in fields && 'response_code' in fields) throw new Error('Ambiguous code')
    const code = readString(fields, 'response-code') ?? readString(fields, 'response_code')
    if (!code || !/^\d+$/.test(code)) throw new Error('Missing code')
    if (code !== '0' && code !== '00') {
      if (/^0+$/.test(code)) throw new Error('Unknown code')
      return { success: false, error: 'Refund declined, response_code=' + code }
    }
    const refundId = readString(fields, 'approval-code') ?? readString(fields, 'approval_code')
    return { success: true, ...(refundId && { refundId }) }
  } catch (error) {
    const timeout = error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)
    throw new PaymentError('Refund outcome unknown. Check the merchant portal before retrying.', {
      code: timeout ? 'REFUND_TIMEOUT' : 'REFUND_UNVERIFIABLE',
      details: { outcome: 'unknown', orderNumber, endpoint },
    })
  } finally {
    if (!config.dispatcher) await dispatcher.close().catch(() => undefined)
  }
}

/** Amount in major RSD units for compatibility with 0.4. */
export function refundPayment(config: RefundConfig, orderNumber: string, amount: number) {
  return send(config, 'refund', orderNumber, amount)
}

/** Amount in major RSD units for compatibility with 0.4. */
export function partialRefundPayment(config: RefundConfig, orderNumber: string, amount: number) {
  return send(config, 'partial_refund', orderNumber, amount)
}
