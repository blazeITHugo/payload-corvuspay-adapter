import { describe, it, expect, vi } from 'vitest'
import { refundPayment } from '../refund'

describe('CorvusPay refundPayment', () => {
  it('returns success with a stub refundId', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    const result = await refundPayment('order-789', 5000)

    expect(result.success).toBe(true)
    expect(result.refundId).toBeDefined()
    expect(result.refundId).toMatch(/^stub-\d+$/)
    expect(result.error).toBeUndefined()

    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('order-789'),
    )
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('5000 RSD'),
    )

    consoleSpy.mockRestore()
  })

  it('handles large RSD amounts', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    const result = await refundPayment('order-large', 150000)

    expect(result.success).toBe(true)
    expect(result.refundId).toMatch(/^stub-\d+$/)

    consoleSpy.mockRestore()
  })

  it('generates unique refundIds', async () => {
    const result1 = await refundPayment('a', 1000)
    await new Promise((r) => setTimeout(r, 5))
    const result2 = await refundPayment('b', 2000)

    expect(result1.refundId).not.toBe(result2.refundId)
  })
})
