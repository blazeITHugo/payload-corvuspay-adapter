import type { PaymentAdapter } from '@payloadcms/plugin-ecommerce/types'
import {
  ValidationError,
  commitTransaction,
  initTransaction,
  killTransaction,
  type PayloadRequest,
} from 'payload'
import {
  PaymentError,
  extractRelationId,
  findPaidSiblingOrder,
  reportDuplicatePayment,
  requireNumericId,
  withPaymentLock,
  type TransactionLine,
} from 'payload-payment-shared'
import { shippingAddress } from './address'
import { requireVerification, type Settings } from './settings'
import { checkWebhook, savedCharge, validReference, verifyCharge, type Proof } from './verification'

type Confirm = Parameters<PaymentAdapter['confirmOrder']>[0]
type Transaction = Record<string, unknown> & {
  id: number
  status: string
  amount: number
  createdAt: string
  billingAddress?: Record<string, unknown>
  customerEmail: string
  items: Pick<TransactionLine, 'product' | 'variant' | 'quantity'>[]
  corvuspay: {
    orderNumber: string
    cartId: number
    storeId: string
    test: boolean
    mock: boolean
    status?: string
    responseCode?: string
    closedStatus?: string
    duplicateOrder?: number
    reconcileFailures?: number
    manualReview?: string
    snapshot: {
      items: TransactionLine[]
      description?: string
      subtotalMinor: number
      shipping: number
      discount: number
      shippingAddress?: Record<string, unknown>
    }
  }
}

function unavailable() {
  return new PaymentError('Payment unavailable', { code: 'PAYMENT_UNAVAILABLE', status: 404 })
}

function check(config: Settings, tx: Transaction, orderNumber: string, plugin?: Confirm) {
  const cp = tx.corvuspay
  if (
    tx.paymentMethod !== 'corvuspay' ||
    cp?.orderNumber !== orderNumber ||
    cp.storeId !== config.storeId ||
    cp.test !== config.testMode ||
    cp.mock !== config.mock ||
    tx.currency !== 'RSD' ||
    !Number.isSafeInteger(tx.amount) ||
    tx.amount <= 0 ||
    (tx.cart != null && requireNumericId(tx.cart) !== cp.cartId)
  )
    throw unavailable()
  requireNumericId(tx.id)
  requireNumericId(cp.cartId)
  if (
    plugin &&
    (String(cp.cartId) !== String(plugin.data.cartID) ||
      tx.customerEmail !== plugin.data.customerEmail?.trim().toLowerCase() ||
      extractRelationId(tx.customer) !== plugin.req.user?.id ||
      (plugin.req.user &&
        plugin.req.user.collection !==
          (config.slugMap?.customers ?? plugin.customersSlug ?? 'users')))
  )
    throw unavailable()
}

export async function lookup(
  config: Settings,
  req: PayloadRequest,
  orderNumber: string,
  plugin?: Confirm,
) {
  if (!validReference(orderNumber)) throw unavailable()
  const { docs } = await req.payload.find({
    collection: config.slugs.transactions,
    req,
    depth: 0,
    limit: 2,
    where: {
      and: [
        { paymentMethod: { equals: 'corvuspay' } },
        { 'corvuspay.orderNumber': { equals: orderNumber } },
      ],
    },
  })
  if (docs.length !== 1) throw unavailable()
  const tx = docs[0] as Transaction
  check(config, tx, orderNumber, plugin)
  return tx
}

function orderData(tx: Transaction) {
  const { items, subtotalMinor, shipping, discount, shippingAddress } = tx.corvuspay.snapshot
  if (
    !items.length ||
    items.length !== tx.items.length ||
    items.some(({ product, variant, quantity, unitPrice }, index) => {
      const line = tx.items[index]
      return (
        product !== line.product ||
        variant !== (line.variant ?? undefined) ||
        quantity !== line.quantity ||
        !Number.isSafeInteger(quantity) ||
        quantity <= 0 ||
        !Number.isSafeInteger(unitPrice) ||
        unitPrice < 0
      )
    }) ||
    ![subtotalMinor, shipping, discount].every(
      (value) => Number.isSafeInteger(value) && value >= 0,
    ) ||
    items.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0) !== subtotalMinor ||
    subtotalMinor - discount + shipping !== tx.amount
  )
    throw new PaymentError('Transaction snapshot mismatch')
  return {
    amount: tx.amount,
    currency: 'RSD',
    status: 'processing',
    shippingAddress,
    customer: tx.customer,
    customerEmail: tx.customerEmail,
    items: items.map(({ product, variant, quantity }) => ({ product, variant, quantity })),
  }
}

// The plugin supplies finalizeOrder only to confirm-order. All other paths
// perform the same stock writes on the lock's transaction.
async function finalizeCallback(
  config: Settings,
  req: PayloadRequest,
  tx: Transaction,
  data: ReturnType<typeof orderData>,
) {
  const { payload } = req
  const { slugs } = config
  const order = await payload.create({
    collection: slugs.orders,
    req,
    data: { ...data, transactions: [tx.id] },
  })
  const id = tx.corvuspay.cartId
  const cart = await payload.find({
    collection: slugs.carts,
    req,
    depth: 0,
    limit: 1,
    where: { id: { equals: id } },
  })
  // The stock cart hook reads products without req. That needs a second
  // connection, which a pool full of lock holders and waiters can never give.
  // Write on the lock's own connection, without hooks.
  if (cart.docs.length) {
    const updated = await payload.db.updateOne({
      collection: slugs.carts,
      id,
      req,
      data: { purchasedAt: new Date().toISOString() },
    })
    if (!updated) throw new PaymentError('Could not mark the cart as purchased')
  }
  for (const item of data.items) {
    const updated = await payload.db.updateOne({
      collection: item.variant ? slugs.variants : slugs.products,
      id: item.variant ?? item.product,
      data: { inventory: { $inc: -item.quantity } },
      req,
    })
    if (!updated) throw new PaymentError('Could not update inventory')
  }
  return order
}

// Deleting a cart nulls the relation used by shared's sibling lookup.
async function siblingOrder(req: PayloadRequest, collection: string, tx: Transaction) {
  const cartId = tx.corvuspay.cartId
  const sibling = await findPaidSiblingOrder({
    payload: req.payload,
    req,
    transactionsSlug: collection,
    cartId,
    excludeTransactionId: tx.id,
  })
  if (sibling) return sibling
  const { docs } = await req.payload.find({
    collection,
    req,
    depth: 0,
    limit: 1,
    where: {
      and: [
        { paymentMethod: { equals: 'corvuspay' } },
        { 'corvuspay.cartId': { equals: cartId } },
        { order: { exists: true } },
        { id: { not_equals: tx.id } },
      ],
    },
  })
  return docs.length
    ? { transactionId: requireNumericId(docs[0].id), orderId: requireNumericId(docs[0].order) }
    : null
}

export async function settle(
  config: Settings,
  req: PayloadRequest,
  proof: Proof,
  plugin?: Confirm,
) {
  const { payload } = req
  const { orderNumber } = proof
  const { transactions: collection, orders } = config.slugs
  // The stock REST handler opens an empty transaction immediately before
  // confirmOrder. Leave transactions supplied by direct callers alone.
  const stock =
    plugin &&
    req.payloadAPI === 'REST' &&
    req.pathname === payload.config.routes.api + '/payments/corvuspay/confirm-order' &&
    Boolean(await req.transactionID)
  let verified: Transaction | undefined
  let verdict: Awaited<ReturnType<typeof verifyCharge>> | undefined
  try {
    requireVerification(config)
    if (stock) await killTransaction(req)
    const first = await lookup(config, req, orderNumber, plugin)
    const cartId = first.corvuspay.cartId
    const replay = first.order || first.corvuspay.duplicateOrder || first.corvuspay.closedStatus
    if (replay) checkWebhook(proof, first.amount)
    else verdict = await verifyCharge(config, proof, first.amount)
    if (verdict?.outcome === 'paid') verified = first
    const { outcome, ...fields } = verdict ?? { outcome: 'replay' }
    // A fresh gateway answer supersedes the sweep's manual-review mark.
    const corvuspay = { ...fields, manualReview: null }
    if (stock && !(await initTransaction(req))) throw unavailable()
    const attempt = (omitAddress = false) =>
      withPaymentLock(payload, req, 'payment:cart:' + cartId, async () => {
        const finalizer = omitAddress ? undefined : plugin
        const tx = (await payload.findByID({
          collection,
          id: first.id,
          depth: 0,
          req,
        })) as Transaction
        check(config, tx, orderNumber, plugin)
        if (tx.amount !== first.amount || tx.corvuspay.cartId !== cartId) throw unavailable()
        const update = (data: Record<string, unknown>) =>
          payload.update({ collection, req, id: tx.id, data })
        const reuse = async (
          transactionID: number,
          orderID: number,
          status: 'paid' | 'duplicate',
        ) => {
          if (finalizer) {
            const order = await finalizer.finalizeOrder({ transactionID, orderData: {} })
            if (order.id !== orderID) throw unavailable()
          }
          return { transactionID, orderID, status }
        }
        if (tx.order) {
          if (tx.status === 'refunded' && !plugin)
            return { transactionID: tx.id, status: 'refunded' as const }
          if (tx.status !== 'succeeded') throw unavailable()
          return reuse(tx.id, requireNumericId(tx.order), 'paid')
        }
        if (tx.corvuspay.closedStatus) return { status: 'review' as const, transactionID: tx.id }
        const duplicate = tx.corvuspay.duplicateOrder
        if (outcome === 'replay' && !duplicate) throw unavailable()
        if (outcome === 'pending') {
          // A stale decline must not erase a verified charge saved after rollback.
          if (tx.status === 'pending' && !savedCharge(tx.corvuspay)) {
            // Only the sweep's last check at the age limit closes a payment,
            // and only on this readable answer that is not a payment.
            const expire = proof.kind === 'reconcile' && proof.final === true
            await update(expire ? { status: 'expired', corvuspay } : { corvuspay })
            if (expire) return { status: 'expired' as const, transactionID: tx.id }
          }
          return { status: outcome, transactionID: tx.id }
        }
        if (!duplicate && ['failed', 'cancelled', 'expired'].includes(tx.status)) {
          const closedStatus = tx.status
          await update({ status: 'succeeded', corvuspay: { ...corvuspay, closedStatus } })
          const info = {
            reason: 'late' as const,
            sibling: null,
            closedStatus,
            transactionId: tx.id,
            gatewayTransactionId: orderNumber,
            cartId,
            currency: 'RSD',
            amount: tx.amount,
            path: proof.kind === 'webhook' ? ('webhook' as const) : ('confirm' as const),
          }
          payload.logger.error(info, 'Late CorvusPay charge needs refund review')
          try {
            await config.onDuplicatePayment?.(info, { req })
          } catch {
            payload.logger.error({ orderNumber }, 'Could not report late CorvusPay charge')
          }
          return { status: 'review' as const, transactionID: tx.id }
        }
        if (tx.status !== 'pending' && !duplicate) throw unavailable()
        const sibling = await siblingOrder(req, collection, tx)
        if (duplicate && duplicate !== sibling?.orderId) throw unavailable()
        if (sibling) {
          if (plugin) {
            const owner = await payload.findByID({
              collection,
              id: sibling.transactionId,
              depth: 0,
              req,
            })
            if (
              owner.status !== 'succeeded' ||
              owner.customerEmail !== tx.customerEmail ||
              extractRelationId(owner.customer) !== extractRelationId(tx.customer)
            )
              throw unavailable()
          }
          const result = await reuse(sibling.transactionId, sibling.orderId, 'duplicate')
          if (!duplicate) {
            await update({
              status: 'succeeded',
              corvuspay: { ...corvuspay, duplicateOrder: sibling.orderId },
            })
            await reportDuplicatePayment({
              req,
              handler: config.onDuplicatePayment,
              logPrefix: '[CorvusPay ' + orderNumber + ']',
              info: {
                transactionId: tx.id,
                gatewayTransactionId: orderNumber,
                cartId,
                amount: tx.amount,
                currency: 'RSD',
                sibling,
                path: proof.kind === 'webhook' ? 'webhook' : 'confirm',
              },
            })
          }
          return result
        }

        const linked = await payload.find({
          collection: orders,
          req,
          depth: 0,
          limit: 2,
          where: { transactions: { equals: tx.id } },
        })
        if (linked.docs.length) {
          const existing = linked.docs[0]
          if (
            linked.docs.length !== 1 ||
            !Array.isArray(existing.transactions) ||
            !existing.transactions.some((value: unknown) => extractRelationId(value) === tx.id)
          )
            throw unavailable()
          const orderID = requireNumericId(existing.id)
          await update({ order: orderID, status: 'succeeded', corvuspay })
          return reuse(tx.id, orderID, 'paid')
        }
        const data = orderData(tx)
        if (!omitAddress) {
          try {
            data.shippingAddress = await shippingAddress(req, orders, data.shippingAddress, {
              ...data,
              transactions: [tx.id],
            })
          } catch {
            omitAddress = true
          }
        }
        if (omitAddress) {
          data.shippingAddress = undefined
          Object.assign(corvuspay, { addressReview: true })
          payload.logger.error(
            { orderNumber, transactionID: tx.id },
            'Paid order needs shipping address review',
          )
        }
        const order = finalizer
          ? await finalizer.finalizeOrder({ transactionID: tx.id, orderData: data })
          : await finalizeCallback(config, req, tx, data)
        const orderID = requireNumericId(order.id)
        await update(finalizer ? { corvuspay } : { corvuspay, status: 'succeeded', order: orderID })
        return { orderID, transactionID: tx.id, status: 'paid' as const }
      })
    const result = await attempt().catch(async (error: unknown) => {
      // A host hook can still invalidate a field during create. Payload has
      // rolled back the failed write. Reacquire the lock and check for races
      // before trying once without shipping. Never reuse a consumed finalizer.
      if (
        !(error instanceof ValidationError) ||
        !verified ||
        req.transactionID ||
        error.data?.collection !== orders ||
        !error.data.errors.length ||
        !error.data.errors.every(({ path }) => /^shippingAddress(?:\.|$)/.test(path))
      )
        throw error
      return attempt(true)
    })
    // Stock requires a finalized order to commit. Persist a negative verdict
    // or a late charge before handing the non-order outcome back to it.
    if (stock && req.transactionID && !('orderID' in result)) await commitTransaction(req)
    return result
  } catch (error) {
    if (stock) await killTransaction(req)
    payload.logger[proof.kind === 'reconcile' ? 'warn' : 'error'](
      {
        orderNumber,
        path: proof.kind,
        verifiedStatus: verdict?.status,
        err: {
          name: error instanceof Error ? error.name.slice(0, 100) : 'Error',
          message: (error instanceof Error ? error.message : String(error)).slice(0, 500),
        },
        reference: verdict?.transId,
        code: error instanceof PaymentError ? error.code : 'SETTLEMENT_ERROR',
      },
      'CorvusPay settlement failed',
    )
    // A callback's failed transaction has rolled back. Preserve the verified
    // verdict for operators without closing the payment or racing a retry.
    if (verified && verdict && !req.transactionID) {
      const first = verified
      const { outcome: _outcome, ...corvuspay } = verdict
      try {
        await withPaymentLock(payload, req, 'payment:cart:' + first.corvuspay.cartId, async () => {
          const tx = await lookup(config, req, orderNumber)
          if (
            tx.id === first.id &&
            tx.amount === first.amount &&
            tx.status === 'pending' &&
            tx.corvuspay.cartId === first.corvuspay.cartId &&
            !tx.order &&
            !tx.corvuspay.duplicateOrder
          )
            await payload.update({ collection, req, id: tx.id, data: { corvuspay } })
        })
      } catch {
        payload.logger.error({ orderNumber }, 'Could not save verified CorvusPay status')
      }
    }
    throw error
  }
}
