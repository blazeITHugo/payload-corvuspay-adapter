import { XMLParser } from 'fast-xml-parser'
import type { Agent } from 'undici'
import { getApiUrl, formatAmount, formatCorvusTimestamp, getNumericCurrencyCode } from './utils/api'
import { calculateSha1Hash } from './utils/signature'
import { PaymentError } from './utils/errors'
import { createCorvusPayDispatcher } from './utils/tls'
import { resolvePaymentMode, type PaymentMode } from 'payload-payment-shared'

export interface RefundResult {
  success: boolean
  refundId?: string
  error?: string
}

/**
 * Config for CorvusPay Management API refund calls.
 *
 * Per Integration Manual §4.1.10, the /refund and /partial_refund
 * endpoints require:
 *
 *   - mTLS: a client certificate issued by Corvus Pay d.o.o. (PFX + password)
 *   - SHA1 `hash` param over `secretKey + order_number + store_id + currency_code + timestamp + version`
 *   - `application/x-www-form-urlencoded` POST body
 *   - XML response (parsed with `fast-xml-parser`)
 *
 * The old implementation used HMAC-SHA256, JSON, and no client cert. It
 * would fail at TLS handshake against the real CorvusPay Management
 * endpoint. Do not regress to that shape.
 */
export interface RefundConfig {
  storeId: string
  secretKey: string
  /**
   * Alphabetic ISO 4217 code (e.g. 'RSD'). Required for the SHA1 hash —
   * CorvusPay uses numeric codes ('941' etc.) internally; we resolve
   * via `getNumericCurrencyCode`.
   */
  currency?: string
  testMode?: boolean
  /**
   * Optional pre-built undici Agent with the merchant PFX. If omitted we
   * build one per call from `certificateBase64` / `certificatePassword`.
   * Prefer passing a shared dispatcher from the adapter factory so TLS
   * sessions are reused.
   */
  dispatcher?: Agent
  certificateBase64?: string
  certificatePassword?: string
  /** Explicit mock flag. If set or legacy literals pass, mock mode is active. */
  mode?: PaymentMode
}

const xmlParser = new XMLParser({
  ignoreAttributes: true,
  parseAttributeValue: false,
  parseTagValue: false,
  trimValues: true,
})

type XmlNode = Record<string, string | number | null | undefined>

function readString(node: XmlNode, key: string): string | undefined {
  const raw = node[key]
  if (raw === null || raw === undefined || raw === '') return undefined
  return String(raw)
}

async function callManagementApi(
  config: RefundConfig,
  endpoint: 'refund' | 'partial_refund',
  orderNumber: string,
  amount: number,
): Promise<RefundResult> {
  const { storeId, secretKey, currency = 'RSD', testMode = false } = config

  const mode = resolvePaymentMode({
    mode: config.mode,
    merchantId: storeId,
    secret: secretKey,
  })

  if (mode === 'mock') {
    return {
      success: true,
      refundId: `mock-${endpoint.replace('_', '-')}-${Date.now()}`,
    }
  }

  // Build or acquire the mTLS dispatcher. If missing, fail closed — the
  // old behaviour (no cert ⇒ plain HTTPS request) would bomb at the TLS
  // handshake against real CorvusPay and surface as a cryptic network error.
  let dispatcher: Agent
  if (config.dispatcher) {
    dispatcher = config.dispatcher
  } else if (config.certificateBase64 && config.certificatePassword) {
    dispatcher = createCorvusPayDispatcher(config.certificateBase64, config.certificatePassword)
  } else {
    throw new PaymentError(
      'CorvusPay refund requires a mTLS client certificate. Pass `dispatcher` or `certificateBase64`+`certificatePassword`.',
      { code: 'REFUND_MTLS_MISSING', details: { endpoint, orderNumber } },
    )
  }

  const apiUrl = getApiUrl(testMode)
  const version = '1.6'
  const timestamp = formatCorvusTimestamp()
  const currencyCode = getNumericCurrencyCode(currency)

  // §4.1.10: hash = SHA1(key + order_number + store_id + currency_code + timestamp + version)
  const hashInput = `${secretKey}${orderNumber}${storeId}${currencyCode}${timestamp}${version}`
  const hash = calculateSha1Hash(hashInput)

  const body = new URLSearchParams({
    store_id: storeId,
    order_number: orderNumber,
    currency_code: currencyCode,
    amount: formatAmount(amount),
    timestamp,
    version,
    hash,
  })

  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), 30_000)

  let response: Response
  try {
    response = await fetch(`${apiUrl}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: controller.signal,
      dispatcher,
    } as RequestInit & { dispatcher: Agent })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new PaymentError('CorvusPay refund request timed out (30s)', {
        code: 'REFUND_TIMEOUT',
        details: { endpoint, orderNumber },
      })
    }
    throw new PaymentError(
      `CorvusPay refund request failed: ${error instanceof Error ? error.message : String(error)}`,
      {
        code: 'REFUND_NETWORK_ERROR',
        details: { endpoint, orderNumber },
        cause: error,
      },
    )
  } finally {
    clearTimeout(timeoutId)
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '')
    return {
      success: false,
      error: `CorvusPay API error ${response.status}: ${text || response.statusText}`,
    }
  }

  const xmlText = await response.text()
  const parsed = xmlParser.parse(xmlText) as Record<string, unknown>

  // Error envelope per §6.4.2: <errors><description>…</description></errors>
  if (parsed.errors) {
    const errors = parsed.errors as XmlNode
    const description = readString(errors, 'description') ?? 'Unknown CorvusPay error'
    return {
      success: false,
      error: `CorvusPay refund error: ${description}`,
    }
  }

  // Success envelope typically <trans-status> with approval / response_code
  const status = (parsed['trans-status'] as XmlNode | undefined) ?? (parsed.response as XmlNode | undefined)
  const approvalCode = status ? readString(status, 'approval-code') || readString(status, 'approval_code') : undefined
  const responseCode = status ? readString(status, 'response-code') || readString(status, 'response_code') : undefined

  // CorvusPay uses `response-code` "0" for success, otherwise the code
  // indicates a bank/gateway rejection.
  if (responseCode && responseCode !== '0' && responseCode !== '00') {
    return {
      success: false,
      error: `CorvusPay refund declined: response_code=${responseCode}`,
    }
  }

  return {
    success: true,
    refundId: approvalCode || `corvuspay-refund-${orderNumber}-${Date.now()}`,
  }
}

/**
 * Full refund via CorvusPay Management API /refund (§4.1.10).
 */
export async function refundPayment(
  config: RefundConfig,
  orderNumber: string,
  amount: number,
): Promise<RefundResult> {
  return callManagementApi(config, 'refund', orderNumber, amount)
}

/**
 * Partial refund via CorvusPay Management API /partial_refund (§4.1.10).
 */
export async function partialRefundPayment(
  config: RefundConfig,
  orderNumber: string,
  amount: number,
): Promise<RefundResult> {
  return callManagementApi(config, 'partial_refund', orderNumber, amount)
}
