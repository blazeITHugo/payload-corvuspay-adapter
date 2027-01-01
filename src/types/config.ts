import type {
  CollectionSlugMap,
  PaymentAdapterArgs,
  PaymentAdapterClientArgs,
} from '@payloadcms/plugin-ecommerce/types'
import type { PayloadRequest } from 'payload'
import type {
  OrderSourceCartItem,
  DuplicatePaymentInfo,
  ShippingRevalidator,
  PaymentMode,
} from 'payload-payment-shared'

export type CorvusPayLanguage = 'sr' | 'en' | 'hr' | 'sl' | 'de' | 'it'
export type CorvusPayCurrency = 'RSD'

export interface CheckoutContext {
  req: PayloadRequest
  cart: { id: number; items: OrderSourceCartItem[]; subtotal: number; [key: string]: unknown }
  customerId: number | null
  currency: 'RSD'
  subtotalCents: number
  billingAddress: unknown
  shippingAddress?: unknown
}

export type CorvusPayAdapterArgs = AdapterOptions &
  (
    | { testMode: true; storeId?: string; secretKey?: string }
    | { testMode?: boolean; storeId: string; secretKey: string }
  )

interface AdapterOptions extends PaymentAdapterArgs {
  /** Required for live payments and reconciliation. */
  certificateBase64?: string
  certificatePassword?: string
  /** Only accepted with testMode: true outside NODE_ENV=production. */
  skipSandboxStatus?: boolean
  mode?: PaymentMode
  lang?: CorvusPayLanguage
  serverUrl?: string
  successUrl?: string
  cancelUrl?: string
  /** Browser destinations after the package handles a callback. */
  storefrontUrls?: Partial<Record<'success' | 'cancel' | 'pending', string>>
  /** Locale on the mock browser return. */
  locale?: string
  slugMap?: Partial<CollectionSlugMap>
  validateCart?: (ctx: CheckoutContext) => void | Promise<void>
  resolveDiscountCents?: (ctx: CheckoutContext) => number | Promise<number>
  resolveShippingCents?: ShippingRevalidator<CheckoutContext>
  onDuplicatePayment?: (
    info:
      | DuplicatePaymentInfo
      | (Omit<DuplicatePaymentInfo, 'sibling'> & {
          reason: 'late'
          sibling: null
          closedStatus: string
        }),
    context: { req: PayloadRequest },
  ) => void | Promise<void>
}

export type CorvusPayAdapterClientArgs = PaymentAdapterClientArgs
