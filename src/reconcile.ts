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

/** Checks without a usable result before a row is left for manual review. */
export const MAX_RECONCILE_FAILURES = 12

// 30 minutes, doubling to one day. Twelve failed checks take about a week.
const backoff = (failures: number) => Math.min(24 * 60, 30 * 2 ** Math.min(failures, 6)) * 60_000

/** Rotate the oldest due checks. Nothing is closed without a gateway answer. */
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
        { 'corvuspay.manualReview': { exists: false } },
        {
          or: [
            { 'corvuspay.reconcileAt': { less_than_equal: new Date().toISOString() } },
            { 'corvuspay.reconcileAt': { exists: false } },
          ],
        },
      ],
    },
  })
  // Sweep bookkeeping skips collection hooks and validation, so a row that a
  // host hook or the adapter's own check refuses can still be moved on.
  const write = (id: number | string, corvuspay: Record<string, unknown>, locked = true) =>
    payload.db.updateOne({ collection, id, data: { corvuspay }, req: locked ? req : undefined })
  const results: Array<{
    orderNumber: string
    status: Awaited<ReturnType<typeof settle>>['status'] | 'unavailable' | 'manual-review'
  }> = []
  for (const row of docs) {
    const { orderNumber, cartId } = row.corvuspay
    const lock = 'payment:cart:' + cartId
    let overdue = false
    let failures = 0
    try {
      // Re-read under the same lock as callbacks. Release before network I/O.
      const closed = await withPaymentLock(payload, req, lock, async () => {
        const tx = await lookup(config, req, orderNumber)
        if (tx.id !== row.id || tx.corvuspay.cartId !== cartId)
          throw new PaymentError('Payment changed')
        if (tx.status !== 'pending' || tx.order) return tx.status === 'expired'
        overdue = Date.parse(tx.createdAt) <= Date.now() - maxAgeHours * 3_600_000
        // Past the age limit every check counts until one gives a final answer.
        failures = overdue ? (tx.corvuspay.reconcileFailures ?? 0) + 1 : 0
        const wait = overdue ? backoff(failures - 1) : 0
        await write(tx.id, {
          reconcileAt: new Date(Date.now() + wait).toISOString(),
          reconcileFailures: failures,
        })
        return false
      })
      if (closed) {
        results.push({ orderNumber, status: 'expired' })
        continue
      }
    } catch (error) {
      // The lock's transaction is gone. Move the row on with a direct write so
      // that it cannot take a slot in every run.
      failures = (Number(row.corvuspay.reconcileFailures) || 0) + 1
      // Only a row the adapter itself refuses is beyond automatic recovery.
      const review = error instanceof PaymentError && failures >= MAX_RECONCILE_FAILURES
      const code = error instanceof PaymentError ? error.code : 'SWEEP_ERROR'
      try {
        await write(
          row.id,
          {
            reconcileAt: new Date(Date.now() + backoff(failures - 1)).toISOString(),
            reconcileFailures: failures,
            ...(review ? { manualReview: 'unreadable' } : {}),
          },
          false,
        )
      } catch {
        payload.logger.warn({ orderNumber, code }, 'Could not defer CorvusPay status check')
      }
      if (review)
        payload.logger.error(
          { orderNumber, code, failures, manualReview: 'unreadable' },
          'CorvusPay payment needs manual review',
        )
      else
        payload.logger.warn({ orderNumber, code, failures }, 'Could not prepare CorvusPay status check')
      results.push({ orderNumber, status: review ? 'manual-review' : 'unavailable' })
      continue
    }
    let status: (typeof results)[number]['status']
    try {
      // At the age limit a readable answer that is not a payment expires the row.
      ;({ status } = await settle(config, req, { kind: 'reconcile', orderNumber, final: overdue }))
    } catch {
      status = 'unavailable'
    }
    if (status === 'expired')
      payload.logger.info({ orderNumber }, 'CorvusPay payment expired after a final status check')
    // Past the limit "pending" means a saved paid verdict and a gateway that
    // no longer reports a payment. Polling cannot resolve that.
    if (overdue && (status === 'unavailable' || status === 'pending')) {
      let manualReview: string | undefined
      if (status === 'pending' || failures >= MAX_RECONCILE_FAILURES) {
        try {
          manualReview = await withPaymentLock(payload, req, lock, async () => {
            const tx = await lookup(config, req, orderNumber)
            if (tx.status !== 'pending' || tx.order) return undefined
            const reason = savedCharge(tx.corvuspay) ? 'paid-without-order' : 'status-unavailable'
            await write(tx.id, { manualReview: reason })
            return reason
          })
        } catch {
          // Still due. The next run repeats the check and this write.
        }
      }
      if (manualReview) {
        status = 'manual-review'
        payload.logger.error(
          { orderNumber, failures, manualReview },
          'CorvusPay payment needs manual review',
        )
      } else
        payload.logger.warn(
          { orderNumber, failures },
          'CorvusPay payment past the age limit is unverified and stays pending',
        )
    }
    results.push({ orderNumber, status })
  }
  return { results }
}
