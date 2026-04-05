import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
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
    expect(status.order_number).toBe('ORD-1')
    expect(status.status).toBe('approved')
    expect(status.amount).toBe('5000.00')
    expect(status.currency).toBe('RSD')
    expect(status.approval_code).toBe('MOCK-APPROVAL')
    expect(status.masked_pan).toBe('************1234')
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

describe('getPaymentStatus', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>

  afterEach(() => {
    fetchSpy?.mockRestore()
    vi.restoreAllMocks()
  })

  it('returns status on success', async () => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          order_number: 'ORD-1',
          status: 'approved',
          amount: '500.00',
          currency: 'RSD',
          approval_code: 'A1',
          response_code: '00',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )

    const result = await getPaymentStatus('store', 'secret', 'ORD-1', true)
    expect(result.status).toBe('approved')
    expect(result.approval_code).toBe('A1')
  })

  it('throws PaymentError on HTTP error', async () => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('Server Error', { status: 500, statusText: 'Internal Server Error' }),
    )

    await expect(getPaymentStatus('store', 'secret', 'ORD-1', true)).rejects.toThrow(PaymentError)
  })

  it('throws PaymentError on API error response', async () => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ error: 'NOT_FOUND', error_message: 'Order not found' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )

    await expect(getPaymentStatus('store', 'secret', 'ORD-1', true)).rejects.toThrow(
      /Order not found/,
    )
  })

  it('throws on network timeout (AbortError)', async () => {
    const abort = new DOMException('signal timed out', 'AbortError')
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(abort)

    await expect(getPaymentStatus('store', 'secret', 'ORD-1', true)).rejects.toThrow(
      /timed out/,
    )
  })

  it('uses test URL in test mode', async () => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ status: 'approved' }), { status: 200 }),
    )

    await getPaymentStatus('store', 'secret', 'ORD-1', true)
    const calledUrl = fetchSpy.mock.calls[0]?.[0] as string
    expect(calledUrl).toContain('testcps.corvus.hr')
  })

  it('uses production URL when not in test mode', async () => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ status: 'approved' }), { status: 200 }),
    )

    await getPaymentStatus('store', 'secret', 'ORD-1', false)
    const calledUrl = fetchSpy.mock.calls[0]?.[0] as string
    expect(calledUrl).toContain('cps.corvus.hr')
  })
})

// ---------- PaymentError ----------

describe('PaymentError', () => {
  it('has correct name', () => {
    const err = new PaymentError('test')
    expect(err.name).toBe('PaymentError')
    expect(err).toBeInstanceOf(Error)
  })

  it('stores cause', () => {
    const err = new PaymentError('fail', { code: 'TIMEOUT' })
    expect(err.cause).toEqual({ code: 'TIMEOUT' })
  })

  it('plainMessage extracts message from JSON', () => {
    const err = new PaymentError('human-readable message')
    expect(err.plainMessage).toBe('human-readable message')
  })
})
