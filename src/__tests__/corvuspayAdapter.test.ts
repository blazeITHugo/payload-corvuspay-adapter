import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  calculateSignature,
  verifySignature,
  buildCheckoutParams,
} from '../utils/signature'
import {
  isMockMode,
  isMockTransactionId,
  isMockSignature,
  createMockCheckoutRedirect,
  createMockStatusResponse,
  MOCK_STORE_ID,
  MOCK_SECRET_KEY,
} from '../utils/mock'
import { formatAmount, buildCartDescription, getPaymentStatus } from '../utils/api'
import { PaymentError } from '../utils/errors'

// ---------- Signature Tests ----------

describe('calculateSignature', () => {
  it('produces consistent HMAC-SHA256 hex output', () => {
    const sig = calculateSignature(
      { amount: '100.00', store_id: '123', order_number: 'ORD-1' },
      'secret',
    )
    expect(sig).toMatch(/^[0-9a-f]{64}$/)

    // Same input → same output
    const sig2 = calculateSignature(
      { amount: '100.00', store_id: '123', order_number: 'ORD-1' },
      'secret',
    )
    expect(sig).toBe(sig2)
  })

  it('sorts keys alphabetically before signing', () => {
    const a = calculateSignature({ z: '1', a: '2' }, 'key')
    const b = calculateSignature({ a: '2', z: '1' }, 'key')
    expect(a).toBe(b)
  })

  it('produces different output for different secrets', () => {
    const params = { order_number: '1' }
    const a = calculateSignature(params, 'key-a')
    const b = calculateSignature(params, 'key-b')
    expect(a).not.toBe(b)
  })
})

describe('verifySignature', () => {
  const secret = 'test-key'
  const params = { store_id: '1', amount: '500.00' }

  it.each([undefined, null, 123, 'é'.repeat(64), 'x'.repeat(64)])('rejects malformed %s', value => {
    expect(verifySignature(params, value, secret)).toBe(false)
  })

  it('returns true for valid signature', () => {
    const sig = calculateSignature(params, secret)
    expect(verifySignature(params, sig, secret)).toBe(true)
  })

  it('returns false for tampered params', () => {
    const sig = calculateSignature(params, secret)
    expect(verifySignature({ ...params, amount: '999.00' }, sig, secret)).toBe(false)
  })

  it('returns false for wrong secret', () => {
    const sig = calculateSignature(params, secret)
    expect(verifySignature(params, sig, 'wrong')).toBe(false)
  })

  it('returns false for length mismatch', () => {
    expect(verifySignature(params, 'short', secret)).toBe(false)
  })

  it('strips signature key from params before verifying', () => {
    const sig = calculateSignature(params, secret)
    expect(verifySignature({ ...params, signature: sig }, sig, secret)).toBe(true)
  })
})

describe('buildCheckoutParams', () => {
  it('builds params with signature', () => {
    const result = buildCheckoutParams(
      'store-1', 'ORD-1', '1000.00', 'RSD', 'items', 'sr', false, 'secret',
    )
    expect(result.store_id).toBe('store-1')
    expect(result.order_number).toBe('ORD-1')
    expect(result.amount).toBe('1000.00')
    expect(result.currency).toBe('RSD')
    expect(result.signature).toMatch(/^[0-9a-f]{64}$/)
    expect(result.version).toBe('1.6')
    expect(result.require_complete).toBe('false')
  })

  it('includes additional params in signature', () => {
    const a = buildCheckoutParams(
      'store-1', 'ORD-1', '100.00', 'RSD', 'items', 'sr', false, 'secret',
    )
    const b = buildCheckoutParams(
      'store-1', 'ORD-1', '100.00', 'RSD', 'items', 'sr', false, 'secret',
      { cardholder_email: 'test@example.com' },
    )
    expect(a.signature).not.toBe(b.signature)
    expect(b.cardholder_email).toBe('test@example.com')
  })

  it('strips empty values', () => {
    const result = buildCheckoutParams(
      'store-1', 'ORD-1', '100.00', 'RSD', 'items', 'sr', false, 'secret',
      { empty: '', filled: 'yes' },
    )
    expect(result.empty).toBeUndefined()
    expect(result.filled).toBe('yes')
  })
})

// ---------- Mock Utilities ----------

describe('mock utilities', () => {
  it('detects mock mode from credentials', () => {
    expect(isMockMode(MOCK_STORE_ID, MOCK_SECRET_KEY)).toBe(true)
    expect(isMockMode('real-store', 'real-key')).toBe(false)
    expect(isMockMode(MOCK_STORE_ID, 'real-key')).toBe(false)
  })

  it('detects mock transaction IDs', () => {
    expect(isMockTransactionId('MOCK-123-456')).toBe(true)
    expect(isMockTransactionId('TXN-789')).toBe(false)
  })

  it('detects mock signatures', () => {
    expect(isMockSignature('mock')).toBe(true)
    expect(isMockSignature('abc123')).toBe(false)
  })

  it('creates mock checkout redirect with correct params', () => {
    const url = createMockCheckoutRedirect('ORD-42', 'http://localhost:3000')
    expect(url).toContain('/rs/checkout/confirm-order')
    expect(url).toContain('order_number=ORD-42')
    expect(url).toContain('signature=mock')
  })

  it('creates mock status response', () => {
    const status = createMockStatusResponse('ORD-1', 5000, 'RSD')
    expect(status.orderNumber).toBe('ORD-1')
    expect(status.status).toBe('completed')
    expect(status.transactionAmount).toBe(5000)
    expect(status.currencyCode).toBe('941')
    expect(status.approvalCode).toBe('MOCK-APPROVAL')
    expect(status.cardDetails).toBe('400000xxxx0000')
    expect(status.ccType).toBe('visa')
    expect(status.responseCode).toBe(0)
    expect(status.referenceNumber).toMatch(/^MOCK-RRN-/)
  })
})

// ---------- API Utilities ----------

describe('formatAmount', () => {
  it('formats to 2 decimal places', () => {
    expect(formatAmount(1234.5)).toBe('1234.50')
    expect(formatAmount(100)).toBe('100.00')
    expect(formatAmount(0.1)).toBe('0.10')
    expect(formatAmount(99.999)).toBe('100.00')
  })
})

describe('buildCartDescription', () => {
  it('builds description from items', () => {
    const desc = buildCartDescription([
      { name: 'Protein Bar', quantity: 2 },
      { name: 'Shaker', quantity: 1 },
    ])
    expect(desc).toBe('2x Protein Bar, 1x Shaker')
  })

  it('returns default for empty items', () => {
    expect(buildCartDescription([])).toBe('Order items')
  })

  it('truncates to 255 characters', () => {
    const longItems = Array.from({ length: 50 }, (_, i) => ({
      name: `Very Long Product Name Number ${i}`,
      quantity: 1,
    }))
    const desc = buildCartDescription(longItems)
    expect(desc.length).toBeLessThanOrEqual(255)
  })
})

// ---------- getPaymentStatus (network) ----------

import { Agent } from 'undici'

const mockDispatcher = new Agent()

const SUCCESS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<trans-status>
  <order-number>ORD-1</order-number>
  <transaction-amount>50000</transaction-amount>
  <transaction-date-and-time>20260416071419</transaction-date-and-time>
  <status>completed</status>
  <response-message>approved</response-message>
  <response-code>0</response-code>
  <currency-code>941</currency-code>
  <cc-type>visa</cc-type>
  <card-details>400000xxxx0000</card-details>
  <reference-number>REFERENCE</reference-number>
  <approval-code>A12345</approval-code>
  <acquirer-code>13</acquirer-code>
  <transaction-type>0</transaction-type>
  <installments-number></installments-number>
  <cardholder-name>Test</cardholder-name>
  <cardholder-surname>Buyer</cardholder-surname>
  <cardholder-country>Serbia</cardholder-country>
  <cardholder-email>buyer@example.com</cardholder-email>
</trans-status>`

const ILLEGAL_OPERATION_XML = `<?xml version="1.0" encoding="UTF-8"?>
<errors>
  <description>Illegal operation</description>
  <action>partial_complete</action>
</errors>`

describe('getPaymentStatus', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>

  afterEach(() => {
    fetchSpy?.mockRestore()
    vi.restoreAllMocks()
  })

  it('parses a valid <trans-status> XML response into the expected shape', async () => {
    fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(SUCCESS_XML, {
          status: 200,
          headers: { 'Content-Type': 'application/xml' },
        }),
      )

    const result = await getPaymentStatus(
      'store',
      'secret',
      'ORD-1',
      'RSD',
      true,
      mockDispatcher,
    )

    expect(result.orderNumber).toBe('ORD-1')
    expect(result.status).toBe('completed')
    expect(result.responseCode).toBe(0)
    expect(result.ccType).toBe('visa')
    expect(result.cardDetails).toBe('400000xxxx0000')
    expect(result.referenceNumber).toBe('REFERENCE')
    expect(result.approvalCode).toBe('A12345')
    expect(result.acquirerCode).toBe(13)
    expect(result.currencyCode).toBe('941')
  })

  it('POSTs form-urlencoded body with SHA-1 hash + numeric currency_code', async () => {
    fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(SUCCESS_XML, { status: 200 }))

    await getPaymentStatus('store', 'secret', 'ORD-1', 'EUR', true, mockDispatcher)

    const [, init] = fetchSpy.mock.calls[0] ?? []
    expect((init as RequestInit)?.method).toBe('POST')
    const headers = (init as RequestInit)?.headers as Record<string, string>
    expect(headers['Content-Type']).toBe('application/x-www-form-urlencoded')
    const body = (init as RequestInit)?.body as URLSearchParams
    expect(body.get('store_id')).toBe('store')
    expect(body.get('order_number')).toBe('ORD-1')
    expect(body.get('currency_code')).toBe('978')
    expect(body.get('version')).toBe('1.6')
    expect(body.get('hash')).toMatch(/^[0-9a-f]{40}$/)
    expect(body.get('timestamp')).toMatch(/^\d{14}$/)
  })

  it('throws PaymentError on HTTP error', async () => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('Server Error', { status: 500, statusText: 'Internal Server Error' }),
    )

    await expect(
      getPaymentStatus('store', 'secret', 'ORD-1', 'RSD', true, mockDispatcher),
    ).rejects.toThrow(PaymentError)
  })

  it('throws PaymentError on <errors> envelope (§6.4.2 Illegal operation)', async () => {
    fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(ILLEGAL_OPERATION_XML, { status: 200 }))

    await expect(
      getPaymentStatus('store', 'secret', 'ORD-1', 'RSD', true, mockDispatcher),
    ).rejects.toMatchObject({code: 'STATUS_UNVERIFIABLE'})
  })

  it('throws when XML lacks a <trans-status> root', async () => {
    fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('<?xml version="1.0"?><whatever/>', { status: 200 }))

    await expect(
      getPaymentStatus('store', 'secret', 'ORD-1', 'RSD', true, mockDispatcher),
    ).rejects.toMatchObject({code: 'STATUS_UNVERIFIABLE'})
  })

  it('throws on network timeout (AbortError)', async () => {
    const abort = new DOMException('signal timed out', 'AbortError')
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(abort)

    await expect(
      getPaymentStatus('store', 'secret', 'ORD-1', 'RSD', true, mockDispatcher),
    ).rejects.toThrow(/timed out/)
  })

  it('uses test URL in test mode', async () => {
    fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(SUCCESS_XML, { status: 200 }))

    await getPaymentStatus('store', 'secret', 'ORD-1', 'RSD', true, mockDispatcher)
    const calledUrl = fetchSpy.mock.calls[0]?.[0] as string
    expect(calledUrl).toContain('testcps.corvus.hr')
  })

  it('uses production URL when not in test mode', async () => {
    fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(SUCCESS_XML, { status: 200 }))

    await getPaymentStatus('store', 'secret', 'ORD-1', 'RSD', false, mockDispatcher)
    const calledUrl = fetchSpy.mock.calls[0]?.[0] as string
    expect(calledUrl).toContain('cps.corvus.hr')
  })
})

// ---------- PaymentError ----------

describe('PaymentError (shared)', () => {
  it('has correct name', () => {
    const err = new PaymentError('test')
    expect(err.name).toBe('PaymentError')
    expect(err).toBeInstanceOf(Error)
  })

  it('exposes `.code` directly for Sentry grouping (stable)', () => {
    const err = new PaymentError('fail', { code: 'TIMEOUT' })
    expect(err.code).toBe('TIMEOUT')
  })

  it('exposes `.details` for dynamic payload (never in grouping)', () => {
    const err = new PaymentError('fail', { code: 'TIMEOUT', details: { orderNumber: 'ORD-1' } })
    expect(err.details).toEqual({ orderNumber: 'ORD-1' })
  })

  it('`.message` is a plain string (NOT JSON-stringified)', () => {
    const err = new PaymentError('human-readable message', { code: 'X' })
    expect(err.message).toBe('human-readable message')
  })

  it('plainMessage mirrors message for back-compat', () => {
    const err = new PaymentError('human-readable message')
    expect(err.plainMessage).toBe('human-readable message')
  })

  it('propagates cause (ES2022 Error.cause) when provided', () => {
    const original = new Error('network')
    const err = new PaymentError('wrapped', { cause: original })
    expect(err.cause).toBe(original)
  })
})

it.each(['order-number', 'transaction-amount', 'response-code', 'currency-code', 'status'])(
  'treats a missing %s as unverifiable', async key => {
    const xml = SUCCESS_XML.replace(new RegExp('<' + key + '>.*?</' + key + '>'), '')
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(xml))
    await expect(getPaymentStatus('store','secret','ORD-1','RSD',true,mockDispatcher))
      .rejects.toMatchObject({code: 'STATUS_UNVERIFIABLE'})
    vi.restoreAllMocks()
  },
)
