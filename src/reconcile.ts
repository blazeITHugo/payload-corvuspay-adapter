import { createLocalReq, type PayloadRequest } from 'payload'
import { PaymentError } from 'payload-payment-shared'
import { settle } from './settlement'
import { requireVerification, type Settings } from './settings'

export interface SweepOptions {
  olderThanMinutes?: number
  limit?: number
  afterId?: number
}

/** One bounded page. Advance the cursor even when the gateway is unavailable. */
export async function reconcilePending(
  config: Settings,
  { payload }: PayloadRequest,
  { olderThanMinutes = 10, limit = 25, afterId = 0 }: SweepOptions = {},
) {
  requireVerification(config)
  if (!config.dispatcher)
    throw new PaymentError('Certificate required', { code: 'STATUS_UNVERIFIABLE' })
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isSafeInteger(afterId) ||
    afterId < 0 ||
    !Number.isFinite(olderThanMinutes) ||
    olderThanMinutes < 0
  )
    throw new PaymentError('Invalid CorvusPay sweep parameters')

  // Isolate concurrent invocations, including jobs sharing one caller request.
  const req = await createLocalReq({}, payload)
  const { docs } = await payload.find({
    collection: config.slugs.transactions,
    req,
    depth: 0,
    sort: 'id',
    limit,
    where: {
      and: [
        { id: { greater_than: afterId } },
        {
          createdAt: { less_than: new Date(Date.now() - olderThanMinutes * 60_000).toISOString() },
        },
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
    status: Awaited<ReturnType<typeof settle>>['status'] | 'unavailable'
  }> = []
  for (const tx of docs) {
    const orderNumber = tx.corvuspay.orderNumber as string
    try {
      const { status } = await settle(config, req, { kind: 'reconcile', orderNumber })
      results.push({ orderNumber, status })
    } catch {
      results.push({ orderNumber, status: 'unavailable' })
    }
  }
  return { results, nextAfterId: docs.length === limit ? Number(docs[limit - 1].id) : undefined }
}
