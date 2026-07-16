import { describe, it, expect, vi, afterEach } from 'vitest'
import { refundPayment, partialRefundPayment, type RefundConfig } from '../refund'
import { PaymentError } from '../utils/errors'

// Mock config using legacy literals → triggers mock mode in non-prod NODE_ENV.
const mockConfig: RefundConfig = {
  storeId: 'test-store-id',
  secretKey: 'test-secret-key',
  currency: 'RSD',
  testMode: true,
}

// Real-looking config WITHOUT an mTLS cert — must fail closed.
const realConfigNoCert: RefundConfig = {
  storeId: '12345',
  secretKey: 'real-secret-key-abc',
  currency: 'RSD',
  testMode: true,
}

describe('CorvusPay refundPayment', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('returns success in mock mode (legacy literal credentials)', async () => {
    const result = await refundPayment(mockConfig, 'order-789', 5000)

    expect(result.success).toBe(true)
    expect(result.refundId).toBeDefined()
    expect(result.refundId).toMatch(/^mock-refund-\d+$/)
    expect(result.error).toBeUndefined()
  })

  it('partialRefundPayment succeeds in mock mode', async () => {
    const result = await partialRefundPayment(mockConfig, 'order-123', 1000)
    expect(result.success).toBe(true)
    expect(result.refundId).toMatch(/^mock-partial-refund-\d+$/)
  })

  it('generates unique refundIds', async () => {
    const result1 = await refundPayment(mockConfig, 'a', 1000)
    await new Promise((r) => setTimeout(r, 5))
    const result2 = await refundPayment(mockConfig, 'b', 2000)

    expect(result1.refundId).not.toBe(result2.refundId)
  })

  it('fails closed when no mTLS certificate is configured', async () => {
    // No dispatcher, no cert → must throw a structured PaymentError, not
    // silently issue a plaintext request.
    await expect(refundPayment(realConfigNoCert, 'order-nocert', 1000)).rejects.toBeInstanceOf(
      PaymentError,
    )
    await expect(refundPayment(realConfigNoCert, 'order-nocert', 1000)).rejects.toMatchObject({
      code: 'REFUND_MTLS_MISSING',
    })
  })

  it('returns error on non-ok HTTP response', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('Unauthorized', { status: 401, statusText: 'Unauthorized' }),
    )

    const result = await refundPayment(
      {
        ...realConfigNoCert,
        // Skip cert enforcement by supplying a bogus dispatcher the tests never
        // actually use; fetch is mocked.
        dispatcher: {} as never,
      },
      'order-401',
      1000,
    )

    expect(result.success).toBe(false)
    expect(result.error).toContain('401')
    fetchSpy.mockRestore()
  })

  it('returns error when XML response contains <errors><description>', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        '<?xml version="1.0"?><errors><description>Invalid order</description></errors>',
        { status: 200, headers: { 'Content-Type': 'application/xml' } },
      ),
    )

    const result = await refundPayment(
      { ...realConfigNoCert, dispatcher: {} as never },
      'order-err',
      1000,
    )

    expect(result.success).toBe(false)
    expect(result.error).toContain('Invalid order')
    fetchSpy.mockRestore()
  })

  it('returns success with approval code on valid XML response', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        '<?xml version="1.0"?><trans-status><response-code>0</response-code><approval-code>ABC123</approval-code></trans-status>',
        { status: 200, headers: { 'Content-Type': 'application/xml' } },
      ),
    )

    const result = await refundPayment(
      { ...realConfigNoCert, dispatcher: {} as never },
      'order-ok',
      5000,
    )

    expect(result.success).toBe(true)
    expect(result.refundId).toBe('ABC123')
    fetchSpy.mockRestore()
  })

  it('reports declined refund when response_code is non-zero', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        '<?xml version="1.0"?><trans-status><response-code>55</response-code></trans-status>',
        { status: 200, headers: { 'Content-Type': 'application/xml' } },
      ),
    )

    const result = await refundPayment(
      { ...realConfigNoCert, dispatcher: {} as never },
      'order-55',
      1000,
    )
    expect(result.success).toBe(false)
    expect(result.error).toContain('response_code=55')
    fetchSpy.mockRestore()
  })
})
