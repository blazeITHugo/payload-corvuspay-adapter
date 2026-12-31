import { it, expect, vi, afterEach } from 'vitest'
import type { Agent } from 'undici'
import { refundPayment, partialRefundPayment, REFUND_REQUEST_TIMEOUT_MS } from '../refund'
import * as tls from '../utils/tls'

const config = { storeId: 'fixture', secretKey: 'secret', testMode: true }
const close = vi.fn(async () => {})
const dispatcher = { close } as unknown as Agent
const issue = (changes = {}, amount = 5.01) =>
  refundPayment({ ...config, dispatcher, ...changes }, 'reference', amount)

afterEach(() => {
  vi.restoreAllMocks()
  close.mockClear()
})

it.each([
  { testMode: undefined },
  { testMode: 'false' },
  { mode: 'mock' },
  { currency: 'EUR' },
  { dispatcher: undefined },
  { dispatcher: undefined, certificateBase64: 'bad', certificatePassword: 'bad' },
])('rejects invalid configuration before sending %j', async (changes) => {
  const fetch = vi.spyOn(globalThis, 'fetch')
  await expect(issue(changes)).rejects.toMatchObject({ details: { outcome: 'not_sent' } })
  expect(fetch).not.toHaveBeenCalled()
})

it.each([0, NaN, -1, 0.001])('rejects invalid amount %s', async (amount) => {
  await expect(issue({}, amount)).rejects.toMatchObject({ details: { outcome: 'not_sent' } })
})

it.each([
  [401, '<response><response-code>0</response-code></response>'],
  [502, 'proxy error'],
  [200, '<response/>'],
  [200, '<errors/>'],
  [200, '<response><response-code>?</response-code></response>'],
  [200, '<response><response-code>0</response-code>'],
  [200, '<response><response-code>0</response-code><response-code>1</response-code></response>'],
  [200, '<response><response-code>0</response-code><response_code>0</response_code></response>'],
] as const)('reports unknown for HTTP %s and %s', async (status, xml) => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(xml, { status }))
  await expect(issue()).rejects.toMatchObject({
    details: { outcome: 'unknown', orderNumber: 'reference' },
  })
})

it.each(['TimeoutError', 'AbortError', 'TypeError'])(
  'keeps the refund pending on %s',
  async (name) => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new DOMException('failed', name))
    await expect(issue()).rejects.toMatchObject({
      code: name === 'TypeError' ? 'REFUND_UNVERIFIABLE' : 'REFUND_TIMEOUT',
      details: { outcome: 'unknown' },
    })
    expect(timeout).toHaveBeenCalledWith(REFUND_REQUEST_TIMEOUT_MS)
  },
)

it.each([
  '<errors><description>Rejected</description></errors>',
  '<trans-status><response-code>55</response-code></trans-status>',
])('recognizes refusal %s', async (xml) => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(xml))
  expect(await issue()).toMatchObject({ success: false, error: expect.any(String) })
})

it('uses the original mode, sends two decimal places and never fabricates an id', async () => {
  const send = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response('<response><response_code>00</response_code></response>'))
  expect(await issue({ testMode: false })).toEqual({ success: true })
  const [url, init] = send.mock.calls[0]
  expect(url).toBe('https://cps.corvus.hr/refund')
  expect((init?.body as URLSearchParams).get('amount')).toBe('5.01')
  expect(close).not.toHaveBeenCalled()
})

it('closes owned agents on success and transport error', async () => {
  vi.spyOn(tls, 'createCorvusPayDispatcher').mockReturnValue(dispatcher)
  const send = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(
      new Response(
        '<trans-status><response-code>0</response-code><approval-code>approval</approval-code></trans-status>',
      ),
    )
    .mockRejectedValueOnce(new Error())
  const partial = () =>
    partialRefundPayment(
      { ...config, certificateBase64: 'fixture', certificatePassword: 'fixture' },
      'reference',
      1,
    )
  expect(await partial()).toEqual({ success: true, refundId: 'approval' })
  expect(send.mock.calls[0][0]).toBe('https://testcps.corvus.hr/partial_refund')
  await expect(partial()).rejects.toMatchObject({ details: { outcome: 'unknown' } })
  expect(close).toHaveBeenCalledTimes(2)
})
