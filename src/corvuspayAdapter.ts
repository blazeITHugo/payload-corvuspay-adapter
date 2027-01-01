import type { PaymentAdapter } from '@payloadcms/plugin-ecommerce/types'
import type { Field, PayloadRequest } from 'payload'
import type { CorvusPayAdapterArgs } from './types'
import { settings } from './settings'
import { initiate } from './initiate'
import { endpoints } from './endpoints'
import { reconcilePending, type SweepOptions } from './reconcile'
import { settle } from './settlement'
import { authenticate } from './verification'

export function corvuspayAdapter(options: CorvusPayAdapterArgs) {
  const config = settings(options)
  const { groupOverrides, label = 'CorvusPay' } = config
  const defaultFields: Field[] = [
    { name: 'orderNumber', type: 'text', unique: true },
    { name: 'cartId', type: 'number', index: true },
    { name: 'storeId', type: 'text' },
    { name: 'test', type: 'checkbox' },
    { name: 'mock', type: 'checkbox' },
    { name: 'reconcileAt', type: 'date', index: true },
    { name: 'snapshot', type: 'json' },
    { name: 'closedStatus', type: 'text' },
    { name: 'addressReview', type: 'checkbox' },
    { name: 'duplicateOrder', type: 'number' },
    { name: 'status', type: 'text' },
    { name: 'transId', type: 'text' },
    { name: 'responseCode', type: 'text' },
    { name: 'approvalCode', type: 'text' },
  ]
  const adapter: PaymentAdapter = {
    name: 'corvuspay',
    label,
    group: {
      ...groupOverrides,
      name: 'corvuspay',
      type: 'group',
      admin: {
        readOnly: true,
        condition: (data) => data?.paymentMethod === 'corvuspay',
        ...groupOverrides?.admin,
      },
      fields: groupOverrides?.fields?.({ defaultFields }) ?? defaultFields,
    },
    initiatePayment: initiate(config),
    endpoints: endpoints(config),
    async confirmOrder(plugin) {
      // Stock buyer credentials are transport fields, never part of a gateway signature.
      const fields: Record<string, unknown> = { ...plugin.data }
      for (const key of ['cartID', 'customerEmail', 'secret']) delete fields[key]
      const proof = authenticate(config, fields, 'return')
      const result = await settle(config, plugin.req, proof, plugin)
      if (!('orderID' in result)) throw new Error('Payment not confirmed')
      return {
        ...result,
        message: result.status === 'duplicate' ? 'Duplicate payment received' : 'Payment confirmed',
      }
    },
  }
  return Object.assign(adapter, {
    reconcilePending: (req: PayloadRequest, options?: SweepOptions) =>
      reconcilePending(config, req, options),
    /** Server-only recovery from missed callbacks. */
    reconcile: (req: PayloadRequest, orderNumber: string) =>
      settle(config, req, { kind: 'reconcile', orderNumber }),
    close: async () => {
      await config.dispatcher?.close()
    },
  })
}
