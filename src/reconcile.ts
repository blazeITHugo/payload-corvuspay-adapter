import { createLocalReq, type PayloadRequest } from 'payload'
import { PaymentError, withPaymentLock } from 'payload-payment-shared'
import { savedCharge } from './verification'
import { lookup, settle } from './settlement'
import { requireVerification, type Settings } from './settings'

export interface SweepOptions {
  olderThanMinutes?: number
  maxAgeHours?: number
  limit?: number
}

/** Rotate the oldest outstanding checks, including unreadable gateway replies. */
export async function reconcilePending(
  config: Settings,
  { payload }: PayloadRequest,
  { olderThanMinutes = 10, maxAgeHours = 24, limit = 25 }: SweepOptions = {},
) {
  requireVerification(config)
  if (!config.dispatcher)
    throw new PaymentError('Certificate required', { code: 'STATUS_UNVERIFIABLE' })
  const cutoff = new Date(Date.now() - olderThanMinutes * 60_000)
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isFinite(olderThanMinutes) ||
    !Number.isFinite(cutoff.getTime()) ||
    olderThanMinutes < 0 ||
    !Number.isFinite(maxAgeHours) ||
    // Leave at least 30 minutes after local checkout expiry for a retry.
    maxAgeHours < 1 ||
    olderThanMinutes >= maxAgeHours * 60
  )
    throw new PaymentError('Invalid CorvusPay sweep parameters')

  // Isolate concurrent invocations, including jobs sharing one caller request.
  const req = await createLocalReq({}, payload)
  const collection = config.slugs.transactions
  const { docs } = await payload.find({
    collection,
    req,
    depth: 0,
    sort: ['corvuspay.reconcileAt', 'id'],
    limit,
    where: {
      and: [
        { createdAt: { less_than: cutoff.toISOString() } },
        { status: { equals: 'pending' } },
        { paymentMethod: { equals: 'corvuspay' } },
        { 'corvuspay.storeId': { equals: config.storeId } },
        { 'corvuspay.test': { equals: config.testMode } },
        { 'corvuspay.mock': { equals: false } },
      ],
    },
  })
  const results: Array<{
    orderNumber: string
    status: Awaited<ReturnType<typeof settle>>['status'] | 'unavailable' | 'expired'
  }> = []
  for (const row of docs) {
    const { orderNumber, cartId } = row.corvuspay
    try {
      // Re-read under the same lock as callbacks. Release before network I/O.
      const expired = await withPaymentLock(payload, req, 'payment:cart:' + cartId, async () => {
        const tx = await lookup(config, req, orderNumber)
        if (tx.id !== row.id || tx.corvuspay.cartId !== cartId)
          throw new PaymentError('Payment changed')
        if (tx.status !== 'pending' || tx.order) return tx.status === 'expired'
        // A paid verdict saved after rollback still needs its order.
        const expire =
          !savedCharge(tx.corvuspay) &&
          Date.parse(tx.createdAt) <= Date.now() - maxAgeHours * 3_600_000
        await payload.update({
          collection,
          req,
          id: tx.id,
          data: expire
            ? { status: 'expired' }
            : { corvuspay: { reconcileAt: new Date().toISOString() } },
        })
        return expire
      })
      if (expired) {
        results.push({ orderNumber, status: 'expired' })
        continue
      }
    } catch (error) {
      payload.logger.warn(
        { orderNumber, code: error instanceof PaymentError ? error.code : 'SWEEP_ERROR' },
        'Could not prepare CorvusPay status check',
      )
      results.push({ orderNumber, status: 'unavailable' })
      continue
    }
    try {
      const { status } = await settle(config, req, { kind: 'reconcile', orderNumber })
      results.push({ orderNumber, status })
    } catch {
      results.push({ orderNumber, status: 'unavailable' })
    }
  }
  return { results }
}
