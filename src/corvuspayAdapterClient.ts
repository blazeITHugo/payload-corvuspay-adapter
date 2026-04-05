import type { PaymentAdapterClient } from '@payloadcms/plugin-ecommerce/types'
import type { CorvusPayAdapterClientArgs } from './types'

/**
 * Client-side CorvusPay adapter for PayloadCMS ecommerce plugin
 *
 * @example
 * ```typescript
 * import { corvuspayAdapterClient } from 'payload-corvuspay-adapter/client'
 *
 * <EcommerceProvider
 *   paymentMethods={[
 *     corvuspayAdapterClient({ label: 'Karticom' }),
 *   ]}
 * >
 * ```
 */
export const corvuspayAdapterClient = (
  config?: CorvusPayAdapterClientArgs,
): PaymentAdapterClient => {
  const { label = 'CorvusPay' } = config || {}

  return {
    name: 'corvuspay',
    label,
    initiatePayment: true,
    confirmOrder: true,
  }
}
