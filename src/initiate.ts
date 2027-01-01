import { prefillKeys, shippingAddress } from './address'
import { randomBytes } from 'node:crypto'
import type { PaymentAdapter } from '@payloadcms/plugin-ecommerce/types'
import {
  PaymentError,
  assertClaimedTotalMatches,
  assertValidCustomerEmail,
  requireNumericId,
  resolveCustomerId,
  snapshotTransactionItems,
  withPaymentLock,
  extractRelationId,
} from 'payload-payment-shared'
import { requireVerification, routeBase, type Settings } from './settings'
import type { CheckoutContext } from './types'
import { buildCartDescription } from './utils/api'
import { calculateSignature, checkFormValue, checkoutKey } from './utils/signature'

function cents(value: number, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 0 || value > max)
    throw new PaymentError('Invalid payment amount', { code: 'INVALID_AMOUNT' })
  return value
}

export const initiate =
  (config: Settings): PaymentAdapter['initiatePayment'] =>
  async ({ req, data, customersSlug, transactionsSlug }) => {
    requireVerification(config)
    const { payload } = req
    const base = routeBase(config, req)
    if (transactionsSlug !== config.slugs.transactions)
      throw new PaymentError('Configure matching transaction slugs')
    const customerEmail = data.customerEmail?.trim().toLowerCase()
    assertValidCustomerEmail(customerEmail)
    const cartId = requireNumericId(data.cart?.id)
    const options = req.data?.corvuspay ?? {}
    const expected = options.expectedCurrency ?? req.data?.expectedCurrency
    if (data.currency !== 'RSD' || (expected != null && expected !== 'RSD'))
      throw new PaymentError('Invalid or stale currency')
    const address = await shippingAddress(req, config.slugs.orders, data.shippingAddress)
    if (!config.mock) {
      checkFormValue('customerEmail', customerEmail)
      const sources: Record<string, unknown> = {
        shippingAddress: address,
        billingAddress: data.billingAddress,
      }
      for (const [name, source] of Object.entries(sources)) {
        if (!source || typeof source !== 'object') continue
        for (const key of prefillKeys) {
          const value = (source as Record<string, unknown>)[key]
          if (typeof value === 'string') checkFormValue(name + '.' + key, value.trim())
        }
      }
    }
    const customerId = await resolveCustomerId(req, customerEmail, {
      customersSlug: config.slugMap?.customers ?? customersSlug,
    })
    const orderNumber = randomBytes(16).toString('hex')
    const transactionID = await withPaymentLock(
      payload,
      req,
      'payment:cart:' + cartId,
      async () => {
        const cart = (await payload.findByID({
          collection: config.slugs.carts,
          id: cartId,
          depth: 2,
          req,
          overrideAccess: false,
        })) as CheckoutContext['cart']
        if (
          cart.id !== cartId ||
          cart.purchasedAt ||
          cart.currency !== 'RSD' ||
          cart.subtotal !== data.cart.subtotal ||
          (cart.customer != null && extractRelationId(cart.customer) !== customerId)
        )
          throw new PaymentError('Cart is unavailable or has changed')

        const stock = new Map<string, number>()
        const lines = snapshotTransactionItems({
          items: cart.items,
          subtotalMinor: cents(cart.subtotal),
          resolveItemPricing: ({ item, source }) => {
            const key =
              item.variant == null
                ? 'product:' + extractRelationId(item.product)
                : 'variant:' + extractRelationId(item.variant)
            const units = (stock.get(key) ?? 0) + item.quantity
            stock.set(key, units)
            if (
              !source ||
              typeof source.priceInRSD !== 'number' ||
              source.priceInRSDEnabled === false ||
              (item.variant != null &&
                extractRelationId(source.product) !== extractRelationId(item.product)) ||
              (item.variant == null && source.enableVariants === true) ||
              (typeof source.inventory === 'number' && source.inventory < units)
            )
              throw new PaymentError('Cart item is unavailable')
            return { price: source.priceInRSD, originalPrice: null }
          },
        })
        const ctx: CheckoutContext = {
          req,
          cart,
          customerId,
          currency: 'RSD',
          subtotalCents: lines.subtotalMinor,
          billingAddress: data.billingAddress,
          shippingAddress: address,
        }
        await config.validateCart?.(ctx)
        const discount = config.resolveDiscountCents
          ? cents(await config.resolveDiscountCents(ctx), lines.subtotalMinor)
          : 0
        const goodsTotalCents = lines.subtotalMinor - discount
        const shipping = config.resolveShippingCents
          ? cents(await config.resolveShippingCents({ ...ctx, goodsTotalCents }))
          : 0
        const amount = cents(goodsTotalCents + shipping)
        if (!amount) throw new PaymentError('A positive total is required')
        assertClaimedTotalMatches({
          claimed: options.totalCents,
          computed: amount,
          currency: 'RSD',
        })
        assertClaimedTotalMatches({
          claimed: req.data?.pricing?.grandTotal,
          computed: amount / 100,
          currency: 'RSD',
        })
        const description = buildCartDescription(
          cart.items.map(({ product, variant, quantity }) => {
            const title =
              typeof product === 'object' && product ? product.title || product.name : ''
            const options = typeof variant === 'object' && variant ? variant.options : undefined
            const labels = Array.isArray(options) ? options.map((option) => option?.label) : []
            const name = [title, ...labels]
              .filter((part) => typeof part === 'string' && part)
              .join(' — ')
            return { name: name || 'Item', quantity }
          }),
        )
        const tx = await payload.create({
          collection: transactionsSlug,
          req,
          data: {
            amount,
            currency: 'RSD',
            cart: cartId,
            customer: customerId,
            customerEmail,
            billingAddress: data.billingAddress,
            status: 'pending',
            paymentMethod: 'corvuspay',
            items: lines.items.map(({ product, variant, quantity }) => ({
              product,
              variant,
              quantity,
            })),
            corvuspay: {
              orderNumber,
              cartId,
              storeId: config.storeId,
              test: config.testMode,
              mock: config.mock,
              reconcileAt: new Date().toISOString(),
              snapshot: { ...lines, description, discount, shipping, shippingAddress: address },
            },
          },
        })
        return requireNumericId(tx.id)
      },
    )
    let redirect
    if (config.mock) {
      const fields = {
        approval_code: 'MOCK',
        language: config.lang ?? 'sr',
        order_number: orderNumber,
      }
      redirect =
        base +
        '/return?' +
        new URLSearchParams({
          ...fields,
          signature: calculateSignature(fields, config.secretKey),
          locale: config.locale ?? 'rs',
        })
    } else {
      const token = calculateSignature({ checkout: orderNumber }, checkoutKey(config.secretKey))
      redirect = base + '/redirect?' + new URLSearchParams({ order_number: orderNumber, token })
    }
    return { message: 'Payment created', transactionID, redirect, orderNumber }
  }
