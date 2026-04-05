import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { refundPayment, type RefundConfig } from '../refund'

// Mock config using mock credentials → triggers mock mode
const mockConfig: RefundConfig = {
  storeId: 'test-store-id',
  secretKey: 'test-secret-key',
  testMode: true,
}

// Real-looking config (will attempt actual API call)
const realConfig: RefundConfig = {
  storeId: '12345',
  secretKey: 'real-secret-key-abc',
  testMode: true,
}

describe('CorvusPay refundPayment', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    consoleSpy.mockRestore()
    vi.restoreAllMocks()
  })

  it('returns success in mock mode', async () => {
    const result = await refundPayment(mockConfig, 'order-789', 5000)

    expect(result.success).toBe(true)
    expect(result.refundId).toBeDefined()
    expect(result.refundId).toMatch(/^mock-refund-\d+$/)
    expect(result.error).toBeUndefined()
  })

  it('generates unique refundIds', async () => {
    const result1 = await refundPayment(mockConfig, 'a', 1000)
    await new Promise((r) => setTimeout(r, 5))
    const result2 = await refundPayment(mockConfig, 'b', 2000)

    expect(result1.refundId).not.toBe(result2.refundId)
  })

  it('throws on network failure for real config', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network error'))

    await expect(refundPayment(realConfig, 'order-fail', 1000)).rejects.toThrow(/Network error/)
    fetchSpy.mockRestore()
  })

  it('returns error on non-ok response', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('Unauthorized', { status: 401, statusText: 'Unauthorized' }),
    )

    const result = await refundPayment(realConfig, 'order-401', 1000)

    expect(result.success).toBe(false)
    expect(result.error).toContain('401')
    fetchSpy.mockRestore()
  })

  it('returns error when API responds with error field', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ error: 'INVALID', error_message: 'Invalid order' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )

    const result = await refundPayment(realConfig, 'order-err', 1000)

    expect(result.success).toBe(false)
    expect(result.error).toContain('Invalid order')
    fetchSpy.mockRestore()
  })

  it('returns success with approval code on valid response', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ response_code: '0000', approval_code: 'ABC123' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )

    const result = await refundPayment(realConfig, 'order-ok', 5000)

    expect(result.success).toBe(true)
    expect(result.refundId).toBe('ABC123')
    fetchSpy.mockRestore()
  })
})
