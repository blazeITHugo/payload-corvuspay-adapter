import { strict as assert } from 'node:assert'
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { test } from 'node:test'
import { buildConfig, getPayload, handleEndpoints, createLocalReq } from 'payload'
import { postgresAdapter } from '@payloadcms/db-postgres'
import { ecommercePlugin } from '@payloadcms/plugin-ecommerce'
import { corvuspayAdapter } from 'payload-corvuspay-adapter'

function certificate() {
  const dir = mkdtempSync('node_modules/.fixture-')
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-subj',
        '/CN=fixture',
        '-keyout',
        dir + '/key',
        '-out',
        dir + '/cert',
      ],
      { stdio: 'ignore' },
    )
    return execFileSync('openssl', [
      'pkcs12',
      '-export',
      '-passout',
      'pass:fixture',
      '-inkey',
      dir + '/key',
      '-in',
      dir + '/cert',
    ]).toString('base64')
  } finally {
    rmSync(dir, { recursive: true })
  }
}

test('unpatched ecommerce, PostgreSQL and simulated CorvusPay', async (t) => {
  const port = process.env.CORVUSPAY_E2E_PORT
  assert.ok(port && /^\d+$/.test(port), 'Set CORVUSPAY_E2E_PORT to a disposable database port')
  process.env.PAYLOAD_TELEMETRY_DISABLED = '1'
  const secretKey = randomUUID()
  const duplicates: (number | string)[] = []
  const adapter = corvuspayAdapter({
    storeId: 'fixture',
    secretKey,
    testMode: true,
    certificateBase64: certificate(),
    certificatePassword: 'fixture',
    onDuplicatePayment: (info) => {
      duplicates.push(info.transactionId)
    },
  })
  const sign = (fields: Record<string, string>) => {
    const hmac = createHmac('sha256', secretKey)
    for (const key of Object.keys(fields).sort()) hmac.update(key).update(fields[key])
    return hmac.digest('hex')
  }
  type Payment = { amount: number; status: string; down?: boolean }
  const payments = new Map<string, Payment>()
  let calls = 0
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    assert.equal(url, 'https://testcps.corvus.hr/status')
    assert.ok(init && 'dispatcher' in init)
    const fields = Object.fromEntries(init.body as URLSearchParams)
    const { store_id, order_number, currency_code, version, timestamp, hash } = fields
    assert.equal(store_id, 'fixture')
    assert.equal(currency_code, '941')
    assert.equal(version, '1.6')
    assert.equal(
      hash,
      createHash('sha1')
        .update(secretKey + order_number + store_id + currency_code + timestamp + version)
        .digest('hex'),
    )
    calls++
    const payment = payments.get(order_number)!
    if (payment.down) throw new TypeError('fetch failed')
    return new Response(`<trans-status><order-number>${order_number}</order-number>
      <transaction-amount>${payment.amount}</transaction-amount><currency-code>941</currency-code>
      <response-code>${payment.status === 'declined' ? '51' : '0'}</response-code><status>${payment.status}</status></trans-status>`)
  }
  t.after(async () => {
    globalThis.fetch = original
    await adapter.close()
  })
  // Older db-postgres versions retain the initial connectivity probe.
  // Remember it so the disposable pool can drain after the final request.
  let releaseProbe: (() => void) | undefined
  const config = await buildConfig({
    secret: randomUUID(),
    serverURL: 'https://store.example',
    typescript: { autoGenerate: false },
    admin: { importMap: { autoGenerate: false } },
    db: postgresAdapter({
      pool: {
        // Keep the default pool size, but let a regression fail and drain the pool.
        connectionTimeoutMillis: 10_000,
        connectionString: 'postgres://postgres:fixture@127.0.0.1:' + port + '/corvuspay_e2e',
        onConnect(client) {
          releaseProbe ??= () => {
            if ('release' in client && typeof client.release === 'function') client.release()
          }
        },
      },
      push: true,
    }),
    collections: [{ slug: 'users', auth: true, fields: [] }],
    plugins: [
      ecommercePlugin({
        access: {
          isAdmin: () => false,
          adminOnlyFieldAccess: () => false,
          adminOrPublishedStatus: () => ({ _status: { equals: 'published' } }),
          isDocumentOwner: ({ req }) => (req.user ? { customer: { equals: req.user.id } } : false),
        },
        customers: { slug: 'users' },
        products: true,
        carts: { allowGuestCarts: true },
        currencies: {
          defaultCurrency: 'RSD',
          supportedCurrencies: [
            { code: 'RSD', label: 'Serbian dinar', decimals: 2, symbol: 'RSD' },
          ],
        },
        payments: { paymentMethods: [adapter] },
      }),
    ],
  })
  const payload = await getPayload({ config })
  t.after(async () => {
    const pool = payload.db.pool
    await payload.destroy()
    if (pool.totalCount - pool.idleCount === 1) releaseProbe?.()
    await pool.end()
  })

  const call = (path: string, data?: Record<string, unknown>, form = false) =>
    handleEndpoints({
      config,
      request: new Request(
        'https://store.example/api/payments/corvuspay/' + path,
        data
          ? {
              method: 'POST',
              headers: {
                'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json',
              },
              body: form
                ? new URLSearchParams(data as Record<string, string>).toString()
                : JSON.stringify(data),
            }
          : {},
      ),
    })
  const formOf = async (redirect: string) => {
    const url = new URL(redirect)
    assert.equal(url.pathname, '/api/payments/corvuspay/redirect')
    const interstitial = await call('redirect' + url.search)
    assert.equal(interstitial.status, 200)
    const html = await interstitial.text()
    assert.match(
      html,
      /<form method="post" action="https:\/\/wallet\.test\.corvuspay\.com\/checkout\/">/,
    )
    return Object.fromEntries(
      Array.from(html.matchAll(/name="([^"]+)" value="([^"]*)"/g), (m) => [m[1], m[2]]),
    ) as Record<string, string>
  }
  const row = (id: number) => payload.findByID({ collection: 'transactions', id, depth: 0 })
  const age = (id: number, hours: number) =>
    payload.update({
      collection: 'transactions',
      id,
      data: { createdAt: new Date(Date.now() - hours * 3_600_000).toISOString() },
    })
  // Backoff schedules the next check in the future. Make the row due again.
  const due = (id: number) =>
    payload.db.updateOne({
      collection: 'transactions',
      id,
      data: { corvuspay: { reconcileAt: new Date(Date.now() - 1000).toISOString() } },
    })
  const close = (id: number) =>
    payload.update({ collection: 'transactions', id, data: { status: 'cancelled' } })
  const fixture = async () => {
    const product = await payload.create({
      collection: 'products',
      data: {
        inventory: 20,
        priceInRSD: 1499,
        priceInRSDEnabled: true,
        _status: 'published',
      },
    })
    const cart = await payload.create({
      collection: 'carts',
      data: {
        currency: 'RSD',
        items: [{ product: product.id, quantity: 2 }],
      },
    })
    const buyer = { cartID: cart.id, secret: cart.secret, customerEmail: 'buyer@example.com' }
    const start = async () => {
      const response = await call('initiate', {
        ...buyer,
        shippingAddress: { city: 'Test City' },
        discount: { calculatedAmount: 2997 },
        shippingMethod: { cost: -100 },
        corvuspay: { totalCents: 2998 },
      })
      assert.equal(response.status, 200)
      const { redirect, orderNumber, transactionID: id } = await response.json()
      const url = new URL(redirect)
      const { signature, ...fields } = await formOf(redirect)
      assert.equal(signature, sign(fields))
      assert.equal(fields.order_number, orderNumber)
      assert.equal(fields.amount, '29.98')
      assert.equal(fields.success_url, 'https://store.example/api/payments/corvuspay/return')
      assert.equal((await call('redirect' + url.search + '&t=https://example.com')).status, 400)
      const payment: Payment = { amount: 2998, status: 'completed' }
      payments.set(orderNumber, payment)
      const success = { approval_code: 'APPROVED', language: 'sr', order_number: orderNumber }
      const proof = { ...success, signature: sign(success) }
      const webhook = {
        order_number: orderNumber,
        transaction_id: randomUUID(),
        amount: '29.98',
        currency: 'RSD',
        response_code: '00',
        status: 'approved',
        approval_code: 'APPROVED',
      }
      const notify = (signature = sign(webhook)) => call('webhook', { ...webhook, signature })
      const browser = () => call('return', proof)
      const stock = () => call('confirm-order', { ...buyer, ...proof })
      return { proof, payment, orderNumber, id, notify, browser, stock }
    }
    const verify = async () => {
      const txs = await payload.find({
        collection: 'transactions',
        depth: 0,
        pagination: false,
        where: { 'corvuspay.cartId': { equals: cart.id } },
      })
      const orders = await payload.find({
        collection: 'orders',
        depth: 0,
        where: { transactions: { in: txs.docs.map((tx) => tx.id) } },
      })
      assert.equal(orders.totalDocs, 1)
      const order = orders.docs[0]
      assert.equal(order.amount, 2998)
      assert.equal(order.currency, 'RSD')
      assert.equal(order.shippingAddress.city, 'Test City')
      assert.equal(order.items.length, 1)
      assert.equal(order.items[0].product, product.id)
      assert.equal(order.items[0].quantity, 2)
      assert.equal(
        (await payload.findByID({ collection: 'products', id: product.id })).inventory,
        18,
      )
      assert.equal(
        txs.docs.filter((tx) => tx.order === order.id && tx.status === 'succeeded').length,
        1,
      )
      return txs.docs
    }
    return { start, verify, buyer, cart, product }
  }
  await t.test(
    'overlapping bounded sweeps isolate unknown results and settle or decline exactly once',
    async () => {
      const a = await (await fixture()).start()
      const paid = await fixture()
      const b = await paid.start()
      const c = await (await fixture()).start()
      a.payment.amount = 1
      c.payment.status = 'declined'
      const req = await createLocalReq({}, payload)
      const recent = await adapter.reconcilePending(req, { olderThanMinutes: 10 })
      assert.equal(recent.results.length, 0)
      const first = await adapter.reconcilePending(req, { olderThanMinutes: 0, limit: 1 })
      assert.deepEqual(first.results, [{ orderNumber: a.orderNumber, status: 'unavailable' }])
      const sweep = () => adapter.reconcilePending(req, { olderThanMinutes: 0, limit: 2 })
      const runs = await Promise.all([sweep(), sweep()])
      assert.ok(
        runs.some((run) =>
          run.results.some((row) => row.orderNumber === b.orderNumber && row.status === 'paid'),
        ),
      )
      await paid.verify()
      const failed = await payload.findByID({ collection: 'transactions', id: c.id })
      assert.equal(failed.status, 'pending')
      assert.equal(failed.corvuspay.status, 'declined')
      assert.equal(failed.corvuspay.responseCode, '51')
      assert.ok(!failed.order)
      assert.equal(
        (await payload.findByID({ collection: 'transactions', id: a.id })).status,
        'pending',
      )
      a.payment.amount = 2998
      assert.equal((await a.notify()).status, 200)
      c.payment.status = 'completed'
      assert.equal((await c.notify()).status, 200)
    },
  )

  await t.test('late paid deliveries produce one refund review with no order', async () => {
    const { start } = await fixture()
    const { id, notify } = await start()
    await payload.update({ collection: 'transactions', id, data: { status: 'failed' } })
    const replies = await Promise.all([notify(), notify()])
    assert.deepEqual(
      replies.map((reply) => reply.status),
      [200, 200],
    )
    assert.equal(duplicates.filter((value) => value === id).length, 1)
    const tx = await payload.findByID({ collection: 'transactions', id })
    assert.equal(tx.corvuspay.closedStatus, 'failed')
    assert.equal(tx.corvuspay.status, 'completed')
    assert.ok(!tx.order)
  })

  await t.test(
    'sweeps rotate past unavailable rows and expire only on a readable gateway answer',
    async () => {
      const req = await createLocalReq({}, payload)
      const sweep = (maxAgeHours?: number) =>
        adapter.reconcilePending(req, { olderThanMinutes: 0, limit: 1, maxAgeHours })
      for (const options of [{ limit: 101 }, { maxAgeHours: 0.5 }, { maxAgeHours: NaN }])
        await assert.rejects(adapter.reconcilePending(req, options), /sweep parameters/)
      const a = await (await fixture()).start()
      const b = await (await fixture()).start()
      a.payment.amount = 1
      assert.deepEqual((await sweep()).results, [
        { orderNumber: a.orderNumber, status: 'unavailable' },
      ])
      assert.deepEqual((await sweep()).results, [{ orderNumber: b.orderNumber, status: 'paid' }])
      await age(a.id, 2)
      assert.equal((await sweep()).results[0].status, 'unavailable')
      // At the age limit an unreadable answer closes nothing and backs off.
      let before = calls
      assert.deepEqual((await sweep(1)).results, [
        { orderNumber: a.orderNumber, status: 'unavailable' },
      ])
      assert.equal(calls, before + 1)
      let tx = await row(a.id)
      assert.equal(tx.status, 'pending')
      assert.equal(tx.corvuspay.reconcileFailures, 1)
      assert.ok(Date.parse(tx.corvuspay.reconcileAt) > Date.now() + 20 * 60_000)
      // The hook-less bookkeeping write leaves the rest of the group alone.
      assert.equal(tx.corvuspay.snapshot.subtotalMinor, 2998)
      assert.equal(tx.corvuspay.orderNumber, a.orderNumber)
      assert.deepEqual((await sweep(1)).results, [])
      assert.equal(calls, before + 1)
      // A readable answer that is not a payment expires it, once.
      Object.assign(a.payment, { amount: 2998, status: 'declined' })
      await due(a.id)
      before = calls
      assert.deepEqual((await sweep(1)).results, [
        { orderNumber: a.orderNumber, status: 'expired' },
      ])
      assert.equal(calls, before + 1)
      await due(a.id)
      assert.deepEqual((await sweep(1)).results, [])
      assert.equal(calls, before + 1)
      tx = await row(a.id)
      assert.equal(tx.status, 'expired')
      assert.equal(tx.corvuspay.status, 'declined')
      a.payment.status = 'completed'
      assert.equal((await adapter.reconcile(req, a.orderNumber)).status, 'review')
    },
  )

  await t.test(
    'a payment never checked before the age limit still becomes exactly one order',
    async () => {
      const { start, verify } = await fixture()
      const { id, orderNumber } = await start()
      // The scheduler was down. Nobody returned and no notification arrived.
      await age(id, 25)
      const req = await createLocalReq({}, payload)
      const sweep = () => adapter.reconcilePending(req, { olderThanMinutes: 0 })
      const before = calls
      assert.deepEqual((await sweep()).results, [{ orderNumber, status: 'paid' }])
      assert.equal(calls, before + 1)
      assert.deepEqual((await sweep()).results, [])
      await verify()
    },
  )

  await t.test(
    'a gateway outage at the age limit keeps the payment and the sweep settles it later',
    async () => {
      const { start, verify } = await fixture()
      const { id, orderNumber, payment } = await start()
      await age(id, 72)
      const req = await createLocalReq({}, payload)
      const sweep = () => adapter.reconcilePending(req, { olderThanMinutes: 0 })
      payment.down = true
      let wait = 0
      for (const failures of [1, 2, 3]) {
        assert.deepEqual((await sweep()).results, [{ orderNumber, status: 'unavailable' }])
        const tx = await row(id)
        assert.equal(tx.status, 'pending')
        assert.equal(tx.corvuspay.reconcileFailures, failures)
        const next = Date.parse(tx.corvuspay.reconcileAt) - Date.now()
        assert.ok(next > wait * 1.5, 'each failed check waits longer')
        wait = next
        assert.deepEqual((await sweep()).results, [])
        await due(id)
      }
      payment.down = false
      assert.deepEqual((await sweep()).results, [{ orderNumber, status: 'paid' }])
      await verify()
    },
  )

  await t.test('a row the sweep cannot read backs off and ends in manual review', async () => {
    const bad = await (await fixture()).start()
    const good = await fixture()
    const paid = await good.start()
    // Stored data that fails the adapter's own check, as after a manual edit.
    await payload.db.updateOne({ collection: 'transactions', id: bad.id, data: { amount: 0 } })
    const req = await createLocalReq({}, payload)
    const sweep = () => adapter.reconcilePending(req, { olderThanMinutes: 0, limit: 1 })
    assert.deepEqual((await sweep()).results, [
      { orderNumber: bad.orderNumber, status: 'unavailable' },
    ])
    // It no longer takes the only slot of the next run.
    assert.deepEqual((await sweep()).results, [{ orderNumber: paid.orderNumber, status: 'paid' }])
    await good.verify()
    const before = calls
    for (let failures = 2; failures <= 12; failures++) {
      await due(bad.id)
      assert.deepEqual((await sweep()).results, [
        { orderNumber: bad.orderNumber, status: failures < 12 ? 'unavailable' : 'manual-review' },
      ])
      assert.equal((await row(bad.id)).corvuspay.reconcileFailures, failures)
    }
    assert.equal(calls, before)
    const tx = await row(bad.id)
    assert.equal(tx.status, 'pending')
    assert.equal(tx.corvuspay.manualReview, 'unreadable')
    await due(bad.id)
    assert.deepEqual((await sweep()).results, [])
  })

  await t.test(
    'a paid verdict that cannot become an order leaves the sweep for manual review',
    async () => {
      const req = await createLocalReq({}, payload)
      const sweep = () => adapter.reconcilePending(req, { olderThanMinutes: 0 })
      const update = payload.db.updateOne
      const failing = async <T>(run: () => Promise<T>) => {
        payload.db.updateOne = async (args) => {
          if (args.collection === 'products') throw new Error('injected inventory failure')
          return update.call(payload.db, args)
        }
        try {
          return await run()
        } finally {
          payload.db.updateOne = update
        }
      }
      // Staff reversed the charge in the merchant portal. Polling cannot help.
      const a = await (await fixture()).start()
      assert.equal((await failing(a.notify)).status, 503)
      assert.equal((await row(a.id)).corvuspay.status, 'completed')
      await age(a.id, 30 * 24)
      a.payment.status = 'declined'
      assert.deepEqual((await sweep()).results, [
        { orderNumber: a.orderNumber, status: 'manual-review' },
      ])
      let tx = await row(a.id)
      assert.equal(tx.status, 'pending')
      assert.equal(tx.corvuspay.manualReview, 'paid-without-order')
      assert.equal(tx.corvuspay.status, 'completed')
      await due(a.id)
      assert.deepEqual((await sweep()).results, [])

      // The order write keeps failing: a bounded number of checks, then review.
      const kept = await fixture()
      const b = await kept.start()
      assert.equal((await failing(b.notify)).status, 503)
      await age(b.id, 25)
      for (let failures = 1; failures <= 12; failures++) {
        assert.deepEqual((await failing(sweep)).results, [
          { orderNumber: b.orderNumber, status: failures < 12 ? 'unavailable' : 'manual-review' },
        ])
        await due(b.id)
      }
      assert.deepEqual((await sweep()).results, [])
      tx = await row(b.id)
      assert.equal(tx.status, 'pending')
      assert.equal(tx.corvuspay.manualReview, 'paid-without-order')
      // Once staff fix the cause, a manual check still creates the one order.
      assert.equal((await adapter.reconcile(req, b.orderNumber)).status, 'paid')
      assert.ok(!(await row(b.id)).corvuspay.manualReview)
      await kept.verify()
    },
  )

  await t.test('a checkout address cannot authorize a decline on another cart', async () => {
    const victim = await fixture()
    const { id, orderNumber, browser } = await victim.start()
    const { buyer } = await fixture()
    // The buyer is not refused, but text that spells gateway fields stays out
    // of the signed form.
    const addressLine1 = 'amount29.98currencyRSDorder_number' + orderNumber + 'statusdeclinedt'
    const initiated = await call('initiate', { ...buyer, shippingAddress: { addressLine1 } })
    assert.equal(initiated.status, 200)
    const attempt = await initiated.json()
    const { signature, ...form } = await formOf(attempt.redirect)
    assert.equal(signature, sign(form))
    assert.ok(!('cardholder_address' in form))
    assert.ok(!Object.values(form).some((value) => value.includes(orderNumber)))
    // Even a form signed with those bytes fails as a notification. The only
    // split into allowed fields keeps the form's other text inside amount.
    const legacy: Record<string, string> = {
      amount: '29.98',
      cancel_url: form.cancel_url,
      cardholder_address: addressLine1,
      cart: '2x Item',
    }
    const signed = Object.keys(legacy)
      .sort()
      .map((key) => key + legacy[key])
      .join('')
    const split = {
      amount: signed.slice('amount'.length, signed.indexOf('currencyRSDorder_number')),
      currency: 'RSD',
      order_number: orderNumber,
      status: signed.slice(signed.indexOf('statusdeclinedt') + 'status'.length),
    }
    assert.equal(sign(split), sign(legacy))
    const before = calls
    const replies = []
    for (const [fields, proof] of [
      [split, sign(legacy)],
      [{ amount: 29.98, currency: 'RSD', order_number: orderNumber, status: 'declined' }, signature],
      [{ ...form, order_number: orderNumber, status: 'declined' }, signature],
    ] as const)
      replies.push((await call('webhook', { ...fields, signature: proof })).status)
    assert.deepEqual(replies, [503, 403, 403])
    assert.equal(calls, before)
    const tx = await row(id)
    assert.equal(tx.status, 'pending')
    assert.ok(!tx.corvuspay.status)
    await close(attempt.transactionID)
    assert.equal((await browser()).status, 200)
    await victim.verify()
  })

  await t.test(
    'ordinary names, addresses and e-mails containing gateway field names start a payment',
    async () => {
      for (const body of [
        { customerEmail: 'John.Carter@example.com' },
        { customerEmail: 'paramount.status@example.com' },
        {
          shippingAddress: { lastName: 'mccarthy', addressLine1: 'Cathcart Road 12', city: 'Cartagena' },
        },
        { billingAddress: { company: 'Paramount d.o.o.', addressLine1: 'Rue Descartes 5' } },
      ]) {
        const { buyer } = await fixture()
        const reply = await call('initiate', { ...buyer, ...body })
        assert.equal(reply.status, 200, JSON.stringify(body))
        const { redirect, transactionID } = await reply.json()
        const { signature, ...fields } = await formOf(redirect)
        assert.equal(signature, sign(fields))
        await close(transactionID)
      }
      // A line break would reach the gateway as other bytes than the signed ones.
      const { buyer, cart } = await fixture()
      const refused = await call('initiate', {
        ...buyer,
        shippingAddress: { addressLine1: 'Knez Mihailova 12\nsprat 2' },
      })
      assert.ok(refused.status >= 400)
      const created = await payload.find({
        collection: 'transactions',
        where: { 'corvuspay.cartId': { equals: cart.id } },
      })
      assert.equal(created.totalDocs, 0)
    },
  )

  for (const withReturn of [true, false]) {
    await t.test('a declined card can be retried on the same reference, return=' + withReturn, async () => {
      const { start, verify } = await fixture()
      const { id, orderNumber, payment, browser } = await start()
      const fields = {
        order_number: orderNumber, amount: '29.98', currency: 'RSD', status: 'declined',
      }
      payment.status = 'declined'
      const before = calls
      assert.equal((await call('webhook', { ...fields, signature: sign(fields) })).status, 200)
      assert.equal(calls, before + 1)
      const row = await payload.findByID({ collection: 'transactions', id })
      assert.equal(row.status, 'pending')
      assert.equal(row.corvuspay.responseCode, '51')
      payment.status = 'completed'
      if (withReturn) assert.equal((await browser()).status, 200)
      else {
        const run = await adapter.reconcilePending(await createLocalReq({}, payload), {
          olderThanMinutes: 0,
        })
        assert.ok(run.results.some((r) => r.orderNumber === orderNumber && r.status === 'paid'))
      }
      assert.equal((await adapter.reconcile(await createLocalReq({}, payload), orderNumber)).status, 'paid')
      await verify()
    })
  }

  await t.test(
    'stock confirm releases the empty transaction for status and persists a verdict after rollback',
    async () => {
      const { start, verify } = await fixture()
      const { stock, id } = await start()
      const gateway = globalThis.fetch
      const update = payload.db.updateOne
      let active = -1
      try {
        globalThis.fetch = async (...args) => {
          active = Object.keys(payload.db.sessions ?? {}).length
          return gateway(...args)
        }
        payload.db.updateOne = async (args) => {
          if (args.collection === 'products') throw new Error('injected stock failure')
          return update.call(payload.db, args)
        }
        assert.equal((await stock()).status, 500)
      } finally {
        globalThis.fetch = gateway
        payload.db.updateOne = update
      }
      assert.equal(active, 0)
      const row = await payload.findByID({ collection: 'transactions', id })
      assert.equal(row.status, 'pending')
      assert.equal(row.corvuspay.status, 'completed')
      assert.equal((await stock()).status, 200)
      await verify()
    },
  )

  await t.test(
    'oversized addresses fail before payment and legacy addresses cannot block settlement',
    async () => {
      const { buyer, start } = await fixture()
      const shippingAddress = { city: 'x'.repeat(100000) }
      const invalid = await call('initiate', { ...buyer, shippingAddress })
      assert.ok(invalid.status >= 400)
      const { id, notify } = await start()
      const tx = await payload.findByID({ collection: 'transactions', id, depth: 0 })
      await payload.update({
        collection: 'transactions',
        id,
        data: { corvuspay: { snapshot: { ...tx.corvuspay.snapshot, shippingAddress } } },
      })
      assert.equal((await notify()).status, 200)
      const paid = await payload.findByID({ collection: 'transactions', id, depth: 0 })
      assert.ok(paid.order)
      assert.equal(paid.corvuspay.addressReview, true)
      assert.equal(paid.status, 'succeeded')
    },
  )
  for (const route of ['webhook', 'confirm-order']) {
    await t.test(route + ' retries shipping-only validation failures without the address', async () => {
      const { start } = await fixture()
      const { id, notify, stock } = await start()
      const group = payload.collections.orders.config.flattenedFields.find(
        (f) => f.name === 'shippingAddress',
      )
      assert.ok(group?.type === 'group')
      const city = group.flattenedFields.find((f) => f.name === 'city')
      assert.ok(city?.type === 'text' && !city.hasMany)
      const validate = city.validate
      try {
        let complete = 0
        city.validate = (value, { data }) => {
          if (value && data && 'transactions' in data && ++complete > 1) return 'Manual review'
          return true
        }
        const before = calls
        if (route === 'confirm-order') {
          assert.equal((await stock()).status, 500)
          const committed = await payload.findByID({ collection: 'transactions', id, depth: 0 })
          assert.ok(committed.order)
          const retry = await stock()
          assert.equal(retry.status, 200)
          assert.equal((await retry.json()).orderID, committed.order)
          const orders = await payload.find({
            collection: 'orders',
            where: { transactions: { equals: id } },
          })
          assert.equal(orders.totalDocs, 1)
        } else assert.equal((await notify()).status, 200)
        assert.equal(calls, before + 1)
      } finally {
        city.validate = validate
      }
      const tx = await payload.findByID({ collection: 'transactions', id, depth: 0 })
      assert.ok(tx.order)
      assert.equal(tx.corvuspay.addressReview, true)
      assert.equal(tx.status, 'succeeded')
    })
  }

  await t.test(
    'browser form POST uses 303 and only a paid return carries an opaque fragment',
    async () => {
      const { start, verify } = await fixture()
      const { proof, orderNumber } = await start()
      const navigate = (path: string, fields: Record<string, string>) =>
        handleEndpoints({
          config,
          request: new Request('https://store.example/api/payments/corvuspay/' + path, {
            method: 'POST',
            headers: { Accept: 'text/html', 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams(fields),
          }),
        })
      for (const [path, fields, expected] of [
        ['cancel', { target: 'https://other.example.com' }, 'cancel'],
        ['return', { ...proof, signature: 'invalid' }, 'pending'],
        ['return', proof, 'success#order_number=' + orderNumber],
      ] as const) {
        const response = await navigate(path, fields)
        assert.equal(response.status, 303)
        assert.equal(response.headers.get('Location'), 'https://store.example/?payment=' + expected)
        assert.equal(response.headers.get('Referrer-Policy'), 'no-referrer')
      }
      await verify()
    },
  )

  await t.test(
    'mixed JSON signs only strings and still needs matching amount and mTLS',
    async () => {
      const { start, verify } = await fixture()
      const { orderNumber } = await start()
      const fields = {
        order_number: orderNumber,
        status: 'approved',
        currency: 'RSD',
        response_code: '000',
      }
      const webhook = (amount: number) =>
        call('webhook', {
          ...fields,
          amount,
          approval_code: null,
          test: true,
          signature: sign(fields),
        })
      const before = calls
      assert.equal((await webhook(1)).status, 503)
      assert.equal((await webhook(29.98)).status, 200)
      assert.equal(calls, before + 1)
      await verify()
    },
  )

  await t.test('signed webhook alone settles paid lines across cart edits', async () => {
    const { start, verify, product, cart } = await fixture()
    const { notify, proof, payment } = await start()
    const before = calls
    assert.equal((await notify('bad')).status, 403)
    assert.equal(calls, before)
    payment.status = 'voided'
    assert.equal((await notify()).status, 503)
    payment.status = 'completed'
    payment.amount = 1
    assert.equal((await notify()).status, 503)
    payment.amount = 2998
    await payload.update({
      collection: 'carts',
      id: cart.id,
      data: { items: [{ product: product.id, quantity: 9 }] },
    })
    assert.deepEqual(await (await notify()).json(), { status: 'OK' })
    const settledCalls = calls
    assert.equal((await notify()).status, 200)
    assert.equal(calls, settledCalls)
    assert.ok((await payload.findByID({ collection: 'carts', id: cart.id })).purchasedAt)
    assert.deepEqual(await (await call('return?' + new URLSearchParams(proof))).json(), {
      status: 'paid',
    })
    await verify()
  })
  await t.test('stock provider credentials and currency accompany the signed return', async () => {
    const { buyer, start, verify } = await fixture()
    const { proof, id } = await start()
    const { cartID, secret, customerEmail } = buyer
    const additionalData = { customerEmail, ...proof }
    const response = await call('confirm-order', { cartID, currency: 'RSD', secret, ...additionalData })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).transactionID, id)
    await verify()
  })
  await t.test('GET return ignores unrelated query parameters', async () => {
    const { start, verify } = await fixture()
    const { proof } = await start()
    const query = new URLSearchParams({ ...proof, utm_source: 'checkout' })
    const response = await call('return?' + query)
    assert.equal(response.status, 200)
    assert.equal((await response.json()).status, 'paid')
    await verify()
  })
  await t.test(
    'stock confirm-order finalizes once, unsigned replay cannot see the order',
    async () => {
      const { start, verify, buyer } = await fixture()
      const { stock, id, proof } = await start()
      const response = await stock()
      assert.equal(response.status, 200)
      assert.equal((await response.json()).transactionID, id)
      assert.equal((await stock()).status, 200)
      const unsigned = await call('confirm-order', { ...buyer, order_number: proof.order_number })
      assert.equal(unsigned.status, 500)
      assert.doesNotMatch(await unsigned.text(), /customerEmail|orderID/)
      await verify()
    },
  )
  await t.test('browser return, webhook and second charge race on one cart', async () => {
    const { start, verify } = await fixture()
    const a = await start(),
      b = await start()
    const results = await Promise.all([a.notify(), a.browser(), b.notify(), a.stock()])
    assert.deepEqual(
      results.map((r) => r.status),
      [200, 200, 200, 200],
    )
    const txs = await verify()
    const duplicate = txs.find((tx) => tx.corvuspay.duplicateOrder)!
    assert.equal(duplicate.order, null)
    assert.equal(duplicate.status, 'succeeded')
    assert.equal(duplicates.filter((id) => id === duplicate.id).length, 1)
    assert.equal((await b.stock()).status, 200)
    await verify()
  })
  await t.test('deleted cart still settles, a second payment is recorded for refund', async () => {
    const { start, verify, cart } = await fixture()
    const a = await start(),
      b = await start()
    await payload.delete({ collection: 'carts', id: cart.id })
    assert.equal((await a.notify()).status, 200)
    assert.deepEqual(await (await a.browser()).json(), { status: 'paid' })
    assert.equal((await b.notify()).status, 200)
    assert.deepEqual(await (await b.browser()).json(), { status: 'duplicate' })
    const txs = await verify()
    assert.equal(txs.find((tx) => tx.corvuspay.duplicateOrder)?.id, b.id)
    assert.equal(duplicates.filter((id) => id === b.id).length, 1)
  })
  await t.test(
    'server reconciliation recovers missing browser and webhook deliveries',
    async () => {
      const { start, verify } = await fixture()
      const { orderNumber } = await start()
      const req = await createLocalReq({}, payload)
      assert.equal((await adapter.reconcile(req, orderNumber)).status, 'paid')
      await verify()
    },
  )
  await t.test('stock variant lines settle with the variant price and inventory', async () => {
    const type = await payload.create({
      collection: 'variantTypes',
      data: { name: 'size', label: 'Size' },
    })
    const option = await payload.create({
      collection: 'variantOptions',
      data: {
        variantType: type.id,
        label: 'Medium',
        value: 'medium',
      },
    })
    const product = await payload.create({
      collection: 'products',
      data: {
        variantTypes: [type.id],
        enableVariants: true,
        _status: 'published',
      },
    })
    const variant = await payload.create({
      collection: 'variants',
      data: {
        product: product.id,
        options: [option.id],
        priceInRSD: 450,
        priceInRSDEnabled: true,
        inventory: 10,
        _status: 'published',
      },
    })
    const cart = await payload.create({
      collection: 'carts',
      data: {
        currency: 'RSD',
        items: [{ product: product.id, variant: variant.id, quantity: 3 }],
      },
    })
    const response = await call('initiate', {
      cartID: cart.id,
      secret: cart.secret,
      customerEmail: 'buyer@example.com',
    })
    assert.equal(response.status, 200)
    const { orderNumber, transactionID } = await response.json()
    payments.set(orderNumber, { amount: 1350, status: 'authorized' })
    const fields = { order_number: orderNumber, language: 'sr', approval_code: 'APPROVED' }
    assert.deepEqual(
      await (await call('return', { ...fields, signature: sign(fields) }, true)).json(),
      { status: 'paid' },
    )
    const tx = await payload.findByID({ collection: 'transactions', id: transactionID, depth: 0 })
    const order = await payload.findByID({ collection: 'orders', id: tx.order, depth: 0 })
    assert.equal(order.items[0].variant, variant.id)
    assert.equal((await payload.findByID({ collection: 'variants', id: variant.id })).inventory, 7)
  })
  await t.test(
    'failed inventory write rolls back order and keeps the verified verdict for retry',
    async () => {
      const { start, verify, cart } = await fixture()
      const { notify, id } = await start()
      const originalUpdate = payload.db.updateOne
      try {
        payload.db.updateOne = async (args) => {
          if (args.collection === 'products') throw new Error('injected inventory failure')
          return originalUpdate.call(payload.db, args)
        }
        assert.equal((await notify()).status, 503)
      } finally {
        payload.db.updateOne = originalUpdate
      }
      const tx = await payload.findByID({ collection: 'transactions', id, depth: 0 })
      assert.equal(tx.status, 'pending')
      assert.equal(tx.corvuspay.status, 'completed')
      assert.ok(!tx.order)
      assert.ok(!(await payload.findByID({ collection: 'carts', id: cart.id })).purchasedAt)
      assert.equal(
        (await payload.find({ collection: 'orders', where: { transactions: { equals: id } } }))
          .totalDocs,
        0,
      )
      await payload.update({
        collection: 'transactions', id,
        data: { createdAt: new Date(Date.now() - 25 * 3_600_000).toISOString() },
      })
      const recovery = await adapter.reconcilePending(await createLocalReq({}, payload))
      assert.ok(recovery.results.some((r) => r.orderNumber === tx.corvuspay.orderNumber && r.status === 'paid'))
      await verify()
    },
  )
  await t.test('12 paid callbacks settle on the default pool', { timeout: 30_000 }, async () => {
    const checkouts = []
    for (let i = 0; i < 12; i++) {
      const { start, verify } = await fixture()
      checkouts.push({ notify: (await start()).notify, verify })
    }
    const replies = await Promise.all(checkouts.map(({ notify }) => notify()))
    for (const reply of replies) assert.equal(reply.status, 200)
    for (const { verify } of checkouts) await verify()
  })
  await t.test('paid callback races 30 initiations on its cart', { timeout: 30_000 }, async () => {
    const { buyer, start, verify } = await fixture()
    const { notify } = await start()
    const attempts = Array.from({ length: 30 }, () => call('initiate', buyer))
    const [paid] = await Promise.all([notify(), ...attempts])
    assert.equal(paid.status, 200)
    await verify()
  })
})
