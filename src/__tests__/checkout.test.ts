import { afterEach, expect, it, vi } from 'vitest'
import type { PayloadRequest } from 'payload'
import type { CorvusPayAdapterArgs } from '../types'
import { calculateSignature, corvuspayAdapter } from '../index'
import { verifyCharge } from '../verification'
import { settings } from '../settings'
import type { Agent } from 'undici'

const credentials = { storeId: 'fixture', secretKey: 'secret' }
const sandbox = { ...credentials, testMode: true, skipSandboxStatus: true }

function fixture(options: Partial<CorvusPayAdapterArgs> = {}) {
  const config = { ...sandbox, ...options }
  const adapter = corvuspayAdapter(config)
  const product = { id: 5, priceInRSD: 255, inventory: 10 }
  const cart = { id: 3, items: [{ product, quantity: 2 }], subtotal: 510, currency: 'RSD' }
  const data = {
    cart,
    customerEmail: 'buyer@example.com',
    currency: 'RSD',
    shippingAddress: { city: 'City' },
  }
  const tx: Record<string, any> = {}
  const payload = {
    db: {
      name: 'postgres',
      sessions: { abc: { db: { execute: vi.fn() } } },
      updateOne: vi.fn(async (_args: Record<string, unknown>): Promise<object | null> => ({})),
    },
    config: { serverURL: 'https://shop.example.com', routes: { api: '/api' } },
    logger: { error: vi.fn(), warn: vi.fn() },
    findByID: vi.fn(async ({ collection }) =>
      collection === (options.slugMap?.carts ?? 'carts') ? cart : tx,
    ),
    create: vi.fn(async ({ data }) =>
      Object.assign(tx, structuredClone(data), { id: 7, createdAt: new Date().toISOString() }),
    ),
    update: vi.fn(async ({ data }) =>
      Object.assign(tx, { ...data, corvuspay: { ...tx.corvuspay, ...data.corvuspay } }),
    ),
    find: vi.fn(async ({ where }) => ({
      docs: where.and?.some((key: object) => 'corvuspay.orderNumber' in key) ? [tx] : [],
    })),
  }
  const req = { payload, transactionID: 'abc', query: {}, data: {} } as unknown as PayloadRequest
  const start = async () =>
    adapter.initiatePayment({
      req,
      data: data as never,
      transactionsSlug: options.slugMap?.transactions ?? 'transactions',
    })
  const finalizeOrder = vi.fn(async () => ({ id: 9 }))
  const signed = () => {
    const fields = { order_number: tx.corvuspay.orderNumber, approval_code: 'ok', language: 'sr' }
    return { ...fields, signature: calculateSignature(fields, config.secretKey) }
  }
  const confirm = (changes = {}) =>
    adapter.confirmOrder({
      req,
      finalizeOrder,
      data: { cartID: 3, customerEmail: data.customerEmail, ...signed(), ...changes },
    })
  const route = async (path: string, query: Record<string, string>) => {
    const handler = adapter.endpoints!.find((e) => e.path === path && e.method === 'get')!.handler
    return handler(Object.assign(req, { method: 'GET', query }))
  }
  return {
    adapter,
    req,
    product,
    payload,
    cart,
    data,
    tx,
    start,
    confirm,
    finalizeOrder,
    route,
    signed,
  }
}

afterEach(() => vi.restoreAllMocks())

it('re-reads with guest access, ignores client charges and writes stock inventory targets in minor units', async () => {
  const { start, tx, req, payload, data } = fixture()
  Object.assign(data, { discount: { calculatedAmount: 509 }, shippingMethod: { cost: 10 } })
  req.data = { ...data }
  const { redirect } = await start()
  expect(payload.findByID).toHaveBeenCalledWith(
    expect.objectContaining({ overrideAccess: false, req }),
  )
  expect(tx).toMatchObject({
    amount: 510,
    currency: 'RSD',
    items: [{ product: 5, quantity: 2 }],
    customer: null,
    corvuspay: { snapshot: { subtotalMinor: 510, shipping: 0, discount: 0 } },
  })
  expect(redirect).not.toContain('buyer')
})

it('uses only server callbacks for shipping and discount and honors the displayed total', async () => {
  const { req, tx, start } = fixture({
    resolveDiscountCents: () => 10,
    resolveShippingCents: async ({ goodsTotalCents }) => {
      expect(goodsTotalCents).toBe(500)
      return 40
    },
  })
  req.data = { corvuspay: { totalCents: 1 } }
  await expect(start()).rejects.toMatchObject({ code: 'CART_TOTAL_MISMATCH' })
  req.data = { corvuspay: { totalCents: 540 } }
  await start()
  expect(tx.amount).toBe(540)
})

it.each([-1, 1.3, 511, NaN])('rejects invalid discount %s', async (value) => {
  await expect(fixture({ resolveDiscountCents: () => value }).start()).rejects.toThrow()
})

it('rejects stale totals, currency, UUIDs, unavailable stock and changed catalog prices', async () => {
  const { product, req, start, cart, data } = fixture()
  req.data = { expectedCurrency: 'EUR' }
  await expect(start()).rejects.toThrow()
  req.data = {}
  data.currency = 'EUR'
  await expect(start()).rejects.toThrow()
  data.currency = 'RSD'
  product.inventory = 1
  await expect(start()).rejects.toThrow()
  product.inventory = 2
  product.priceInRSD = 999
  await expect(start()).rejects.toMatchObject({ code: 'CART_SUBTOTAL_STALE' })
  Object.assign(product, { id: 'uuid' })
  await expect(start()).rejects.toMatchObject({ code: 'INVALID_ID' })
  Object.assign(cart, { id: 'uuid' })
  await expect(start()).rejects.toMatchObject({ code: 'INVALID_ID' })
})

it('uses custom slugs and authenticated numeric customer IDs', async () => {
  const { req, start, payload, tx, adapter } = fixture({
    slugMap: { carts: 'baskets', transactions: 'charges', customers: 'buyers' },
  })
  Object.assign(req, { user: { id: 99, collection: 'buyers' } })
  await start()
  expect(tx.customer).toBe(99)
  expect(payload.findByID).toHaveBeenCalledWith(expect.objectContaining({ collection: 'baskets' }))
  expect(payload.create).toHaveBeenCalledWith(expect.objectContaining({ collection: 'charges' }))
  expect(adapter.endpoints?.some((e) => e.path === '/start')).toBe(true)
})

it('freezes the paid lines and calls the plugin finalizer exactly once', async () => {
  const { start, confirm, finalizeOrder, cart, data } = fixture()
  await start()
  cart.items[0].quantity = 10
  data.shippingAddress.city = 'Changed'
  expect(await confirm()).toEqual({
    message: 'Payment confirmed',
    status: 'paid',
    transactionID: 7,
    orderID: 9,
  })
  expect(finalizeOrder).toHaveBeenCalledTimes(1)
  expect(finalizeOrder).toHaveBeenCalledWith({
    transactionID: 7,
    orderData: expect.objectContaining({
      items: [{ product: 5, variant: undefined, quantity: 2 }],
      amount: 510,
      shippingAddress: { city: 'City' },
    }),
  })
})

it('checks signatures before lookup even on replay and binds stock confirmation to the buyer', async () => {
  const { start, confirm, payload, tx, finalizeOrder } = fixture()
  await start()
  Object.assign(tx, { order: 9, status: 'succeeded' })
  for (const signature of [undefined, 'mock', 'é'.repeat(64)])
    await expect(confirm({ signature })).rejects.toMatchObject({ code: 'SIGNATURE_INVALID' })
  expect(payload.find).not.toHaveBeenCalled()
  await expect(confirm({ cartID: 8 })).rejects.toThrow()
  await expect(confirm({ customerEmail: 'other@example.com' })).rejects.toThrow()
  expect(finalizeOrder).not.toHaveBeenCalled()
  expect(await confirm()).not.toHaveProperty('customerEmail')
  expect(finalizeOrder).toHaveBeenCalledWith({ transactionID: 7, orderData: {} })
})

it('never settles an inconsistent snapshot or another payment method', async () => {
  const { start, confirm, tx, finalizeOrder } = fixture()
  await start()
  tx.items[0].quantity = 3
  await expect(confirm()).rejects.toThrow(/snapshot/)
  tx.paymentMethod = 'other'
  await expect(confirm()).rejects.toThrow(/unavailable/)
  expect(finalizeOrder).not.toHaveBeenCalled()
})

it('adopts an order that already references the transaction', async () => {
  const { start, confirm, payload, tx, finalizeOrder } = fixture()
  await start()
  payload.find
    .mockResolvedValueOnce({ docs: [tx] })
    .mockResolvedValueOnce({ docs: [] })
    .mockResolvedValueOnce({ docs: [] })
    .mockResolvedValueOnce({ docs: [{ id: 9, transactions: [7] }] })
  await confirm()
  expect(tx.order).toBe(9)
  expect(finalizeOrder).toHaveBeenCalledWith({ transactionID: 7, orderData: {} })
})

it('records and reports a paid sibling even after cart deletion without decrementing inventory', async () => {
  const report = vi.fn()
  const { start, route, tx, payload, signed } = fixture({ onDuplicatePayment: report })
  await start()
  tx.cart = null
  payload.find
    .mockResolvedValueOnce({ docs: [tx] })
    .mockResolvedValueOnce({ docs: [] })
    .mockResolvedValueOnce({ docs: [{ id: 1, order: 9 }] })
  const result = await route('/return', signed())
  expect(await result.json()).toEqual({ status: 'duplicate' })
  expect(report).toHaveBeenCalledWith(
    expect.objectContaining({ transactionId: 7, sibling: { transactionId: 1, orderId: 9 } }),
    expect.anything(),
  )
  expect(tx.corvuspay.duplicateOrder).toBe(9)
  expect(tx.status).toBe('succeeded')
  expect(tx.order).toBeUndefined()
  expect(payload.db.updateOne).not.toHaveBeenCalled()
})

it('requires explicit sandbox opt-out and never skips live or server reconciliation checks', async () => {
  expect(() => corvuspayAdapter({ ...credentials, skipSandboxStatus: true })).toThrow()
  expect(() =>
    corvuspayAdapter({ ...credentials, certificateBase64: 'bad', certificatePassword: 'bad' }),
  ).toThrow()
  const { start, adapter, req, tx, signed } = fixture()
  await start()
  await expect(adapter.reconcile(req, tx.corvuspay.orderNumber)).rejects.toMatchObject({
    code: 'STATUS_UNVERIFIABLE',
  })
  tx.corvuspay.test = false
  const live = corvuspayAdapter(credentials)
  await expect(
    live.confirmOrder({
      req,
      finalizeOrder: vi.fn(),
      data: {
        cartID: 3,
        customerEmail: tx.customerEmail,
        ...signed(),
      },
    }),
  ).rejects.toMatchObject({ code: 'STATUS_UNVERIFIABLE' })
  await expect(fixture({ skipSandboxStatus: false }).start()).rejects.toMatchObject({
    code: 'STATUS_UNVERIFIABLE',
  })
})

it('mock redirects use the configured locale and signed package return', async () => {
  const { start, route } = fixture({ mode: 'mock', locale: 'de' })
  const url = new URL((await start()).redirect)
  expect(url.pathname).toBe('/api/payments/corvuspay/return')
  expect(url.searchParams.get('locale')).toBe('de')
  expect((await route('/return', Object.fromEntries(url.searchParams))).status).toBe(200)
})

it('interstitial rejects target overrides and escapes server-provided values', async () => {
  const { start, route } = fixture({ successUrl: 'https://shop.example.com/?q="><script>' })
  const fields = Object.fromEntries(new URL((await start()).redirect).searchParams)
  for (const t of [
    'https://evilcorvuspay.com',
    'https://wallet.corvuspay.com@example.com',
    'http://wallet.corvuspay.com',
  ])
    expect((await route('/redirect', { ...fields, t })).status).toBe(400)
  expect((await route('/redirect', { ...fields, token: 'bad' })).status).toBe(400)
  const result = await route('/redirect', fields)
  expect(result.headers.get('Content-Security-Policy')).not.toContain('form-action')
  expect(await result.text()).toContain('&quot;&gt;&lt;script&gt;')
})

it('logs the reference and verdict when settlement fails after verification', async () => {
  const { start, confirm, finalizeOrder, payload, tx } = fixture()
  await start()
  finalizeOrder.mockRejectedValue(new Error('write failed'))
  await expect(confirm()).rejects.toThrow('write failed')
  expect(payload.logger.error).toHaveBeenCalledWith(
    expect.objectContaining({
      orderNumber: tx.corvuspay.orderNumber,
      verifiedStatus: 'approved',
      err: { name: 'Error', message: 'write failed' },
    }),
    expect.any(String),
  )
})

it.each([
  'declined', 'voided', 'refunded', 'reversed', 'expired', 'canceled', 'cancelled',
  'rejected', 'pending', 'preauthorized', 'chargeback', 'partially_completed', 'unknown',
])(
  'does not equate code zero with a charge for %s',
  async (state) => {
    const config = { ...settings(credentials), dispatcher: {} as Agent }
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        `<trans-status><order-number>ref</order-number><currency-code>941</currency-code>
      <transaction-amount>100</transaction-amount><response-code>0</response-code><status>${state}</status></trans-status>`,
      ),
    )
    await expect(
      verifyCharge(config, { kind: 'reconcile', orderNumber: 'ref' }, 100),
    ).rejects.toMatchObject({ code: 'PAYMENT_NOT_APPROVED' })
  },
)

it.each([
  ['order-number', 'other'],
  ['currency-code', '978'],
  ['transaction-amount', '99'],
  ['response-code', '51'],
])('rejects a conflicting status %s', async (key, value) => {
  const config = { ...settings(credentials), dispatcher: {} as Agent }
  const fields: Record<string, string> = {
    'order-number': 'ref',
    'currency-code': '941',
    'transaction-amount': '100',
    status: 'completed',
    'response-code': '00',
    [key]: value,
  }
  const xml = Object.entries(fields)
    .map(([field, text]) => `<${field}>${text}</${field}>`)
    .join('')
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response('<trans-status>' + xml + '</trans-status>'),
  )
  await expect(
    verifyCharge(config, { kind: 'reconcile', orderNumber: 'ref' }, 100),
  ).rejects.toThrow()
})

it('rejects cross-store and cross-mode callbacks', async () => {
  const { start, confirm, tx, finalizeOrder } = fixture()
  await start()
  for (const change of [{ storeId: 'other' }, { test: false }, { mock: true }]) {
    const previous = tx.corvuspay
    tx.corvuspay = { ...previous, ...change }
    await expect(confirm()).rejects.toMatchObject({ code: 'PAYMENT_UNAVAILABLE' })
    tx.corvuspay = previous
  }
  expect(finalizeOrder).not.toHaveBeenCalled()
})

it('authenticates all webhook fields before lookup and checks the signed price', async () => {
  const { start, req, adapter, payload, tx } = fixture()
  await start()
  const handler = adapter.endpoints!.find((e) => e.path === '/webhook')!.handler
  const fields = {
    order_number: tx.corvuspay.orderNumber,
    transaction_id: 'fixture',
    amount: '0.01',
    currency: 'RSD',
    response_code: '00',
    status: 'approved',
  }
  const signature = calculateSignature(fields, credentials.secretKey)
  const webhook = (changes: Record<string, string>) =>
    handler(
      Object.assign(req, {
        method: 'POST',
        headers: new Headers(),
        json: async () => ({ ...fields, signature, ...changes }),
      }),
    )
  expect((await webhook({ amount: '5.10' })).status).toBe(403)
  expect(payload.find).not.toHaveBeenCalled()
  expect((await webhook({})).status).toBe(503)
  expect(payload.update).not.toHaveBeenCalled()
})

it.each(['', '<status>completed</status>', '<status>APPROVED</status>', '<status>authorized</status>'])(
  'accepts a matching status without an order echo and with optional text %s',
  async (state) => {
    const config = { ...settings(credentials), dispatcher: {} as Agent }
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        '\n<?xml version="1.0"?><trans-status><currency-code>941</currency-code>' +
          '<transaction-amount>00100.00</transaction-amount><response-code>000</response-code>' +
          '<note>A&B & C</note>' +
          state +
          '</trans-status>',
      ),
    )
    await expect(
      verifyCharge(config, { kind: 'reconcile', orderNumber: 'ref' }, 100),
    ).resolves.toMatchObject({ responseCode: '0', outcome: 'paid' })
  },
)

it.each([5.1, '5.100', '5.1'])(
  'accepts webhook amount %s and signs only strings',
  async (amount) => {
    const { adapter, req, start, tx, payload } = fixture()
    await start()
    const fields = {
      order_number: tx.corvuspay.orderNumber,
      currency: 'RSD',
      response_code: ' 000',
      status: 'APPROVED',
      ...(typeof amount === 'string' ? { amount } : {}),
    }
    const signature = calculateSignature(fields, credentials.secretKey)
    const handler = adapter.endpoints!.find((e) => e.path === '/webhook')!.handler
    payload.create.mockResolvedValueOnce({ id: 8 })
    const response = await handler(
      Object.assign(req, {
        method: 'POST',
        headers: new Headers(),
        json: async () => ({ ...fields, signature, amount, approval_code: null, test: true }),
      }),
    )
    expect(response.status).toBe(200)
    expect(tx.status).toBe('succeeded')
  },
)

it.each(['declined', 'voided'])(
  'acknowledges and records signed %s without creating an order',
  async (status) => {
    const { adapter, req, start, tx, payload } = fixture()
    await start()
    const fields = {
      order_number: tx.corvuspay.orderNumber,
      currency: 'RSD',
      amount: '5.10',
      status,
      response_code: '05',
      transaction_id: 'charge',
    }
    const handler = adapter.endpoints!.find((e) => e.path === '/webhook')!.handler
    const response = await handler(
      Object.assign(req, {
        method: 'POST',
        headers: new Headers(),
        json: async () => ({
          ...fields,
          signature: calculateSignature(fields, credentials.secretKey),
        }),
      }),
    )
    expect(response.status).toBe(200)
    expect(tx).toMatchObject({
      status: 'pending',
      corvuspay: { status, responseCode: '05', transId: 'charge' },
    })
    expect(payload.db.updateOne).not.toHaveBeenCalled()
  },
)

it('accepts a return signed without language', async () => {
  const { start, confirm, tx } = fixture()
  await start()
  const fields = { order_number: tx.corvuspay.orderNumber, approval_code: 'ok' }
  await expect(
    confirm({ language: undefined, signature: calculateSignature(fields, credentials.secretKey) }),
  ).resolves.toMatchObject({ status: 'paid' })
})

it.each([{ city: 'x'.repeat(100000) }, { city: ['bad'] }, 'bad', []])(
  'refuses invalid shipping address before creating a payment',
  async (shippingAddress) => {
    const { data, start, payload } = fixture()
    Object.assign(data, { shippingAddress })
    await expect(start()).rejects.toMatchObject({ code: 'INVALID_SHIPPING_ADDRESS' })
    expect(payload.create).not.toHaveBeenCalled()
  },
)

it('applies order field limits at checkout and flags legacy address problems without losing payment', async () => {
  const { data, start, payload, confirm, finalizeOrder, tx } = fixture()
  const city = { type: 'text', name: 'city', maxLength: 3 }
  const group = { name: 'shippingAddress', type: 'group', flattenedFields: [city] }
  Object.assign(payload, { collections: { orders: { config: { flattenedFields: [group] } } } })
  await expect(start()).rejects.toMatchObject({ code: 'INVALID_SHIPPING_ADDRESS' })
  Object.assign(data, { shippingAddress: { city: ' ABC ', unknown: 'discard' } })
  await start()
  expect(tx.corvuspay.snapshot.shippingAddress).toEqual({ city: 'ABC' })
  city.maxLength = 2
  await expect(confirm()).resolves.toMatchObject({ status: 'paid' })
  expect(finalizeOrder).toHaveBeenCalledWith(
    expect.objectContaining({
      orderData: expect.objectContaining({ shippingAddress: undefined }),
    }),
  )
  expect(tx.corvuspay.addressReview).toBe(true)
  expect(payload.logger.error).toHaveBeenCalledWith(
    expect.objectContaining({
      orderNumber: tx.corvuspay.orderNumber,
    }),
    expect.stringMatching(/address/i),
  )
})

it.each(['get', 'post'])(
  'redirects browser %s to configured storefront URLs only',
  async (method) => {
    const { start, tx, signed, req, adapter } = fixture({
      storefrontUrls: { success: '/thanks', cancel: '/basket', pending: '/check' },
    })
    await start()
    const navigate = (path: string, changes = {}) => {
      const data = { ...signed(), ...changes }
      return adapter
        .endpoints!.find((e) => e.path === path && e.method === method)!
        .handler(
          Object.assign(req, {
            method: method.toUpperCase(),
            headers: new Headers({ Accept: 'text/html' }),
            query: data,
            json: async () => data,
          }),
        )
    }
    const cancel = await navigate('/cancel', { next: 'https://other.example.com' })
    expect(cancel.status).toBe(303)
    expect(cancel.headers.get('location')).toBe('https://shop.example.com/basket')
    expect(tx.status).toBe('pending')
    const bad = await navigate('/return', { signature: 'bad' })
    expect(bad.status).toBe(303)
    expect(bad.headers.get('location')).toBe('https://shop.example.com/check')
    Object.assign(tx, { status: 'succeeded', order: 9 })
    // An unsigned extra parameter is ignored and never chooses the destination.
    for (const changes of [{}, { next: 'https://other.example.com', utm_source: 'mail' }]) {
      const result = await navigate('/return', changes)
      expect(result.status).toBe(303)
      expect(result.headers.get('referrer-policy')).toBe('no-referrer')
      expect(result.headers.get('location')).toBe(
        'https://shop.example.com/thanks#order_number=' + tx.corvuspay.orderNumber,
      )
    }
  },
)

it('expires checkout forms, derives the token key and prefills a signed cart and address', async () => {
  const { start, data, route, tx, product } = fixture()
  Object.assign(product, { title: 'Example' })
  Object.assign(data.shippingAddress, {
    firstName: 'Test',
    lastName: 'Buyer',
    addressLine1: 'Street',
    postalCode: '11111',
    phone: '123',
    country: 'RS',
  })
  const fields = Object.fromEntries(new URL((await start()).redirect).searchParams)
  expect(fields.token).not.toBe(
    calculateSignature({ checkout: fields.order_number }, credentials.secretKey),
  )
  const html = await (await route('/redirect', fields)).text()
  for (const [name, value] of Object.entries({
    cart: '2x Example',
    cardholder_name: 'Test',
    cardholder_surname: 'Buyer',
    cardholder_address: 'Street',
    cardholder_city: 'City',
    cardholder_zip_code: '11111',
    cardholder_phone: '123',
    cardholder_country: 'RS',
  }))
    expect(html).toContain('name="' + name + '" value="' + value + '"')
  tx.createdAt = new Date(Date.now() - 31 * 60000).toISOString()
  expect((await route('/redirect', fields)).status).toBe(410)
})

it('allows sandbox config generation without secrets but refuses checkout at first use', async () => {
  expect(() => corvuspayAdapter({ testMode: true, mode: 'mock' })).not.toThrow()
  const { start } = fixture({ storeId: '', secretKey: '', mode: 'mock' })
  await expect(start()).rejects.toThrow(/credentials/)
  expect(() => corvuspayAdapter({ storeId: '', secretKey: '' })).toThrow(/credentials/)
})

it.each(['failed', 'cancelled', 'expired'])(
  'records a late paid %s transaction once for refund review',
  async (status) => {
    const review = vi.fn()
    const { start, tx, signed, route, payload } = fixture({ onDuplicatePayment: review })
    await start()
    tx.status = status
    for (let i = 0; i < 2; i++) {
      expect(await (await route('/return', signed())).json()).toEqual({ status: 'review' })
    }
    expect(tx.corvuspay).toMatchObject({ status: 'approved', closedStatus: status })
    expect(review).toHaveBeenCalledTimes(1)
    expect(review).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'late',
        sibling: null,
        transactionId: tx.id,
      }),
      expect.anything(),
    )
    expect(payload.db.updateOne).not.toHaveBeenCalled()
  },
)

it('marks the cart purchased on the lock connection without running cart hooks', async () => {
  const { start, route, signed, payload, req, cart } = fixture()
  await start()
  const find = payload.find.getMockImplementation()!
  payload.find.mockImplementation(async (args: any) =>
    args.collection === 'carts' ? { docs: [cart] } : find(args),
  )
  expect(await (await route('/return', signed())).json()).toEqual({ status: 'paid' })
  expect(payload.db.updateOne).toHaveBeenCalledWith({
    collection: 'carts',
    id: 3,
    req,
    data: { purchasedAt: expect.any(String) },
  })
  expect(payload.update).not.toHaveBeenCalledWith(expect.objectContaining({ collection: 'carts' }))
  for (const [args] of payload.db.updateOne.mock.calls) expect(args.req).toBe(req)

  const second = fixture()
  await second.start()
  second.payload.find.mockImplementation(async (args: any) =>
    args.collection === 'carts' ? { docs: [second.cart] } : find(args),
  )
  second.payload.db.updateOne.mockImplementation(async ({ collection }) =>
    collection === 'carts' ? null : {},
  )
  expect((await second.route('/return', second.signed())).status).toBe(503)
  expect(second.payload.update).not.toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ order: expect.anything() }) }),
  )
})

it('requires a certificate for pending payment sweeps', async () => {
  const { req, adapter } = fixture()
  await expect(adapter.reconcilePending(req)).rejects.toMatchObject({ code: 'STATUS_UNVERIFIABLE' })
})

it('refuses the certificate bypass in production even for a test store', () => {
  vi.stubEnv('NODE_ENV', 'production')
  try {
    expect(() => corvuspayAdapter(sandbox)).toThrow(/skipSandboxStatus.*production/)
  } finally {
    vi.unstubAllEnvs()
  }
})

it.each([
  { customerEmail: 'John.Carter@example.com' },
  { customerEmail: 'paramount.status@example.com' },
  { customerEmail: 'order_number@example.com' },
  { shippingAddress: { lastName: 'mccarthy', addressLine1: 'Cathcart Road 12', city: 'Cartagena' } },
  { shippingAddress: { firstName: 'response_code', city: 'cardholder_address' } },
  { billingAddress: { company: 'Paramount d.o.o.', addressLine1: 'Rue Descartes 5' } },
  { title: 'Toner cartridge' },
  { title: 'English language course, new version' },
])('accepts ordinary checkout text that contains a gateway field name %j', async (changes) => {
  const { start, route, data, product, tx } = fixture()
  const { title, ...buyer } = changes as { title?: string }
  Object.assign(data, buyer)
  if (title) Object.assign(product, { title })
  const query = Object.fromEntries(new URL((await start()).redirect).searchParams)
  if (title) expect(tx.corvuspay.snapshot.description).toBe('2x ' + title)
  const response = await route('/redirect', query)
  expect(response.status).toBe(200)
  const { signature, ...fields } = Object.fromEntries(
    Array.from((await response.text()).matchAll(/name="([^"]+)" value="([^"]*)"/g), (m) => [
      m[1],
      m[2],
    ]),
  )
  expect(signature).toBe(calculateSignature(fields, credentials.secretKey))
})

it.each([
  [{ shippingAddress: { phone: '123\n456' } }, 'shippingAddress.phone'],
  [{ shippingAddress: { addressLine1: 'Knez Mihailova 12\r\nsprat 2' } }, 'shippingAddress.addressLine1'],
  [{ billingAddress: { city: 'Novi\rSad' } }, 'billingAddress.city'],
  [{ billingAddress: { lastName: 'Buyer\0' + 'x' } }, 'billingAddress.lastName'],
])('names the field when a form value has a line break or NUL %j', async (changes, field) => {
  const { start, payload, data } = fixture()
  Object.assign(data, changes)
  await expect(start()).rejects.toMatchObject({
    code: 'INVALID_CHECKOUT_FIELD',
    status: 400,
    details: { field },
  })
  expect(payload.create).not.toHaveBeenCalled()
})

it('keeps line breaks in address fields that never reach the gateway form', async () => {
  const { start, data, tx } = fixture()
  Object.assign(data, {
    shippingAddress: { city: 'City', addressLine2: 'Floor 2\nDoor 5' },
    billingAddress: { company: 'Example\nd.o.o.' },
  })
  await expect(start()).resolves.toMatchObject({ transactionID: 7 })
  expect(tx.corvuspay.snapshot.shippingAddress.addressLine2).toBe('Floor 2\nDoor 5')
})

it('flattens a line break in a product title instead of refusing the checkout', async () => {
  const { start, product, tx } = fixture()
  Object.assign(product, { title: 'Two\r\nlines' })
  await start()
  expect(tx.corvuspay.snapshot.description).toBe('2x Two lines')
})

it('answers the renamed-carts start route with a coded 400 that names the field', async () => {
  const { adapter, req, payload } = fixture({ slugMap: { carts: 'baskets' } })
  const handler = adapter.endpoints!.find((e) => e.path === '/start')!.handler
  const response = await handler(
    Object.assign(req, {
      method: 'POST',
      headers: new Headers(),
      json: async () => ({
        cartID: 3,
        customerEmail: 'buyer@example.com',
        shippingAddress: { city: 'Novi\nSad' },
      }),
    }),
  )
  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({
    status: 'invalid',
    code: 'INVALID_CHECKOUT_FIELD',
    field: 'shippingAddress.city',
  })
  expect(payload.create).not.toHaveBeenCalled()
})

it('leaves buyer text that could spell gateway parameters out of the signed form', async () => {
  const { start, route, data, tx } = fixture()
  // Posted with this form's signature, these bytes would read as a pre-authorization
  // of another reference if the value were part of the signed string.
  const crafted =
    '11000cart1x Itemcurrencyrsdlanguagesrorder_number' +
    'a'.repeat(32) +
    'require_completetruestore_idfixtureversion1.6z'
  Object.assign(data, {
    customerEmail: 'first_last@example.com',
    shippingAddress: { city: 'City', lastName: 'Buyer', postalCode: crafted },
  })
  const query = Object.fromEntries(new URL((await start()).redirect).searchParams)
  // The buyer is not refused and the order keeps what was typed.
  expect(tx.corvuspay.snapshot.shippingAddress.postalCode).toBe(crafted)
  const response = await route('/redirect', query)
  expect(response.status).toBe(200)
  const { signature, ...fields } = Object.fromEntries(
    Array.from((await response.text()).matchAll(/name="([^"]+)" value="([^"]*)"/g), (m) => [
      m[1],
      m[2],
    ]),
  )
  expect(fields).not.toHaveProperty('cardholder_zip_code')
  expect(fields).not.toHaveProperty('cardholder_email')
  expect(fields).toMatchObject({
    cardholder_surname: 'Buyer',
    cardholder_city: 'City',
    require_complete: 'false',
    order_number: tx.corvuspay.orderNumber,
  })
  expect(Object.values(fields).join('')).not.toContain('require_completetrue')
  expect(signature).toBe(calculateSignature(fields, credentials.secretKey))
})

it('refuses a stored line break again immediately before signing', async () => {
  const { start, route, tx } = fixture()
  const query = Object.fromEntries(new URL((await start()).redirect).searchParams)
  tx.corvuspay.snapshot.shippingAddress.city = 'Novi\nSad'
  expect((await route('/redirect', query)).status).toBe(503)
})

it('rejects an unexpected webhook field and a return signed over one before looking up the order', async () => {
  const { start, req, adapter, signed, payload } = fixture()
  await start()
  const { signature: _, ...proof } = signed()
  for (const path of ['/webhook', '/return']) {
    const fields = { ...proof, extra: 'unexpected' }
    const handler = adapter.endpoints!.find((e) => e.path === path && e.method === 'post')!.handler
    const response = await handler(Object.assign(req, {
      method: 'POST',
      headers: new Headers(),
      json: async () => ({ ...fields, signature: calculateSignature(fields, credentials.secretKey) }),
    }))
    expect(response.status).toBe(403)
  }
  expect(payload.find).not.toHaveBeenCalled()
})

it('sends expired and unavailable browser redirects to the configured pending page', async () => {
  const { start, route, tx, req } = fixture({ storefrontUrls: { pending: '/check' } })
  const fields = Object.fromEntries(new URL((await start()).redirect).searchParams)
  Object.assign(req, { headers: new Headers({ 'Sec-Fetch-Mode': 'navigate' }) })
  tx.createdAt = new Date(Date.now() - 31 * 60_000).toISOString()
  for (const status of ['pending', 'succeeded']) {
    tx.status = status
    const response = await route('/redirect', fields)
    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe('https://shop.example.com/check')
    expect(await response.text()).toBe('')
  }
})

it('does not treat an explicitly empty status as an absent status', async () => {
  const config = { ...settings(credentials), dispatcher: {} as Agent }
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(
      '<trans-status><currency-code>941</currency-code><transaction-amount>100</transaction-amount>' +
        '<response-code>0</response-code><status/></trans-status>',
    ),
  )
  await expect(
    verifyCharge(config, { kind: 'reconcile', orderNumber: 'ref' }, 100),
  ).rejects.toMatchObject({ code: 'STATUS_UNVERIFIABLE' })
})

it('logs an unavailable reconciliation at warn level', async () => {
  const { req, adapter, start, tx, payload } = fixture()
  await start()
  await expect(adapter.reconcile(req, tx.corvuspay.orderNumber)).rejects.toThrow()
  expect(payload.logger.warn).toHaveBeenCalledWith(
    expect.objectContaining({ path: 'reconcile', code: 'STATUS_UNVERIFIABLE' }),
    expect.any(String),
  )
  expect(payload.logger.error).not.toHaveBeenCalled()
})
