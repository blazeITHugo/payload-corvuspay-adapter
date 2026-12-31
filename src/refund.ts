import type { Agent } from 'undici'
import { PaymentError, type RefundResult } from 'payload-payment-shared'
import { getApiUrl } from './utils/api'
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

export interface RefundAmount {
  amountMinor: number
  /** Read from the original transaction on the server. */
  transactionAmountMinor: number
}

async function send(
  config: RefundConfig,
  endpoint: 'refund' | 'partial_refund',
  orderNumber: string,
  input: RefundAmount,
): Promise<RefundResult> {
  const notSent = (code: string) =>
    new PaymentError('Invalid CorvusPay refund configuration or input', {
      code,
      details: { outcome: 'not_sent', endpoint, orderNumber },
    })
  const { storeId, secretKey, currency = 'RSD', testMode } = config
  const { amountMinor, transactionAmountMinor } = input ?? {}
  if (typeof testMode !== 'boolean' || 'mode' in config) throw notSent('REFUND_MODE_REQUIRED')
  if (currency !== 'RSD') throw notSent('REFUND_CURRENCY_UNSUPPORTED')
  if (
    !storeId?.trim() ||
    !secretKey?.trim() ||
    !orderNumber?.trim() ||
    !Number.isSafeInteger(amountMinor) ||
    !Number.isSafeInteger(transactionAmountMinor) ||
    amountMinor <= 0 ||
    (endpoint === 'refund'
      ? amountMinor !== transactionAmountMinor
      : amountMinor >= transactionAmountMinor)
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

  // The PHP SDK hashes the ordered values, without field names or separators.
  const body = new URLSearchParams({ order_number: orderNumber, store_id: storeId })
  if (endpoint === 'partial_refund') {
    body.set('version', '1.6')
    body.set(
      'new_amount',
      Math.floor(amountMinor / 100) + '.' + String(amountMinor % 100).padStart(2, '0'),
    )
    body.set('currency', currency)
  }
  body.set('hash', calculateSha1Hash(secretKey + [...body.values()].join('')))

  let httpStatus: number | undefined
  let xml = ''
  try {
    const response = await fetch(getApiUrl(testMode) + endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      redirect: 'error',
      signal: AbortSignal.timeout(REFUND_REQUEST_TIMEOUT_MS),
      dispatcher,
      body,
    } as RequestInit & { dispatcher: Agent })
    httpStatus = response.status
    xml = await response.text()
    if (!response.ok && httpStatus !== 400) throw new Error('HTTP error')
    const { name, fields } = envelope(xml)
    const description = readString(fields, 'description')
    if (name === 'errors' && (description || httpStatus === 400)) {
      if ('response-code' in fields || 'response_code' in fields) throw new Error('Ambiguous error')
      return { success: false, error: description ?? 'Refund refused by CorvusPay' }
    }
    if (!response.ok) throw new Error('HTTP error')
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
      details: { outcome: 'unknown', orderNumber, endpoint, httpStatus, body: xml.slice(0, 1024) },
    })
  } finally {
    if (!config.dispatcher) await dispatcher.close().catch(() => undefined)
  }
}

export function refundPayment(config: RefundConfig, orderNumber: string, input: RefundAmount) {
  return send(config, 'refund', orderNumber, input)
}

export function partialRefundPayment(
  config: RefundConfig,
  orderNumber: string,
  input: RefundAmount,
) {
  return send(config, 'partial_refund', orderNumber, input)
}
