import type { PaymentAdapter } from '@payloadcms/plugin-ecommerce/types'
import type { Field, GroupField } from 'payload'
import type { CorvusPayAdapterArgs } from './types'
import {
  PaymentError,
  isMockMode,
  isMockSignature,
  createMockCheckoutRedirect,
  createMockStatusResponse,
  getCheckoutUrl,
  formatAmount,
  buildCartDescription,
  buildCheckoutParams,
  buildPostRedirectUrl,
  calculateSignature,
} from './utils'

/**
 * CorvusPay payment adapter for PayloadCMS ecommerce plugin
 *
 * @example
 * ```typescript
 * import { corvuspayAdapter } from 'payload-corvuspay-adapter'
 *
 * ecommercePlugin({
 *   payments: {
 *     paymentMethods: [
 *       corvuspayAdapter({
 *         storeId: process.env.CORVUSPAY_STORE_ID!,
 *         secretKey: process.env.CORVUSPAY_SECRET_KEY!,
 *         testMode: true,
 *         lang: 'sr',
 *       }),
 *     ],
 *   },
 * })
 * ```
 */
export const corvuspayAdapter = (config: CorvusPayAdapterArgs): PaymentAdapter => {
  const {
    storeId,
    secretKey,
    testMode = false,
    lang = 'sr',
    requireComplete = false,
    label = 'CorvusPay',
    serverUrl,
    successUrl,
    cancelUrl,
    locale = 'rs',
    groupOverrides,
  } = config

  const mockMode = isMockMode(storeId, secretKey)

  const getServerUrl = (): string => {
    return serverUrl || process.env.NEXT_PUBLIC_SERVER_URL || 'http://localhost:3000'
  }

  /**
   * Initiate a payment with CorvusPay
   */
  const initiatePayment: PaymentAdapter['initiatePayment'] = async ({
    data,
    req,
    transactionsSlug,
  }) => {
    const payload = req.payload

    // Validate required data
    const currency = data.currency
    const cart = data.cart as {
      id: string | number
      subtotal: number
      items: Array<{
        product: { title?: string; name?: string } | string | number
        quantity: number
      }>
    } | undefined
    const customerEmail = data.customerEmail || (req.user?.collection === 'users' ? req.user.email : undefined)

    if (!currency) {
      throw new PaymentError('Currency is required.')
    }

    // Validate RSD currency for Serbia
    if (currency.toUpperCase() !== 'RSD') {
      throw new PaymentError('CorvusPay adapter only supports RSD currency.')
    }

    if (!customerEmail) {
      throw new PaymentError('Customer email is required.')
    }

    if (!cart || typeof cart.subtotal !== 'number') {
      throw new PaymentError('Valid cart with subtotal is required.')
    }

    // Calculate total
    // IMPORTANT: cart.subtotal is in CENTS (smallest unit) from ecommerce plugin
    // discount.calculatedAmount is in CENTS
    // shippingMethod.cost is in EUR/RSD (full units)
    const additionalData = data as Record<string, unknown>
    const discount = additionalData.discount as { calculatedAmount?: number } | undefined
    const shippingMethod = additionalData.shippingMethod as { cost?: number } | undefined
    const shippingAddress = additionalData.shippingAddress as Record<string, unknown> | undefined

    const subtotalCents = cart.subtotal // CENTS from ecommerce plugin
    const discountCents = discount?.calculatedAmount || 0 // CENTS
    const shippingCents = Math.round((shippingMethod?.cost || 0) * 100) // RSD → CENTS

    const cartTotalCents = Math.max(0, subtotalCents - discountCents) + shippingCents
    const cartTotalRSD = cartTotalCents / 100 // For CorvusPay API (RSD)

    let transaction: { id: string | number } | undefined

    try {
      // Create transaction record
      transaction = await payload.create({
        collection: transactionsSlug as 'transactions',
        data: {
          paymentMethod: 'corvuspay' as const,
          status: 'pending' as const,
          amount: cartTotalRSD, // Store in RSD
          currency: 'RSD' as const,
          cart: typeof cart.id === 'number' ? cart.id : undefined,
          customerEmail, // Save for order creation
          // Store additional data for order creation
          ...(additionalData.discount ? { discount: additionalData.discount } : {}),
          ...(additionalData.shippingMethod ? { shippingMethod: additionalData.shippingMethod } : {}),
          ...(additionalData.shippingAddress ? { shippingAddress: additionalData.shippingAddress } : {}),
          ...(discountCents > 0 ? { subtotalBeforeDiscount: subtotalCents / 100 } : {}),
        },
      })

      const orderNumber = String(transaction.id)

      // Build cart description
      const cartItems = cart.items?.map((item) => {
        const productName = typeof item.product === 'object' && item.product !== null
          ? ((item.product as { title?: string; name?: string }).title || (item.product as { name?: string }).name || 'Item')
          : 'Item'
        return { name: productName, quantity: item.quantity }
      }) || []

      const cartDescription = buildCartDescription(cartItems)

      let redirect: string

      if (mockMode) {
        payload.logger.info('🧪 MOCK MODE: Simulating CorvusPay payment creation')
        redirect = createMockCheckoutRedirect(orderNumber, getServerUrl())
        payload.logger.info({ msg: '🧪 MOCK: Payment redirect created', redirect })

        // Store mock transId
        await payload.update({
          id: transaction.id,
          collection: transactionsSlug as 'transactions',
          data: {
            corvuspay: { orderNumber, transId: `MOCK-${orderNumber}-${Date.now()}` },
          },
        })
      } else {
        // Build checkout parameters with signature
        const additionalParams: Record<string, string> = {}

        if (customerEmail) {
          additionalParams.cardholder_email = customerEmail
        }

        // Extract customer info from shipping address if available
        if (shippingAddress) {
          if (shippingAddress.firstName) {
            additionalParams.cardholder_name = String(shippingAddress.firstName)
          }
          if (shippingAddress.lastName) {
            additionalParams.cardholder_surname = String(shippingAddress.lastName)
          }
          if (shippingAddress.addressLine1) {
            additionalParams.cardholder_address = String(shippingAddress.addressLine1)
          }
          if (shippingAddress.city) {
            additionalParams.cardholder_city = String(shippingAddress.city)
          }
          if (shippingAddress.postalCode) {
            additionalParams.cardholder_zip_code = String(shippingAddress.postalCode)
          }
          if (shippingAddress.country) {
            // cardholder_country_code is MANDATORY (ISO 3166-1 alpha-2)
            additionalParams.cardholder_country_code = String(shippingAddress.country)
          }
          if (shippingAddress.phone) {
            additionalParams.cardholder_phone = String(shippingAddress.phone)
          }
        }

        // cardholder_country_code is MANDATORY — fallback based on currency
        if (!additionalParams.cardholder_country_code) {
          const countryCodeMap: Record<string, string> = { RSD: 'RS', EUR: 'HR', BAM: 'BA' }
          additionalParams.cardholder_country_code = countryCodeMap[currency.toUpperCase()] || 'RS'
        }

        // Add success_url and cancel_url (API v1.6)
        // Build dynamically from server URL + lang if not explicitly configured
        const effectiveSuccessUrl = successUrl || `${getServerUrl()}/${locale}/checkout/confirm-order`
        const effectiveCancelUrl = cancelUrl || `${getServerUrl()}/${locale}/checkout/cancel`
        additionalParams.success_url = effectiveSuccessUrl
        additionalParams.cancel_url = effectiveCancelUrl

        const checkoutParams = buildCheckoutParams(
          storeId,
          orderNumber,
          formatAmount(cartTotalRSD),
          'RSD',
          cartDescription,
          lang,
          requireComplete,
          secretKey,
          additionalParams
        )

        const checkoutUrl = getCheckoutUrl(testMode)

        // CorvusPay requires POST, not GET. Use intermediate route that renders auto-submit form.
        redirect = buildPostRedirectUrl(getServerUrl(), checkoutUrl, checkoutParams)

        // Update transaction with order number
        await payload.update({
          id: transaction.id,
          collection: transactionsSlug as 'transactions',
          data: {
            corvuspay: { orderNumber },
          },
        })
      }

      return {
        message: 'Payment initiated successfully',
        redirect,
        transactionID: transaction.id,
      }
    } catch (error) {
      payload.logger.error(error, 'Error initiating payment with CorvusPay')

      // Mark transaction as failed
      if (transaction?.id) {
        await payload.update({
          collection: transactionsSlug as 'transactions',
          id: transaction.id,
          data: { status: 'failed' as const },
        }).catch(e => payload.logger.error(e, 'Failed to update transaction status'))
      }

      if (error instanceof PaymentError) {
        throw error
      }

      throw new PaymentError(
        error instanceof Error ? error.message : 'Unknown error initiating payment'
      )
    }
  }

  /**
   * Confirm order after successful CorvusPay payment
   */
  const confirmOrder: PaymentAdapter['confirmOrder'] = async ({
    data,
    ordersSlug = 'orders',
    req,
    transactionsSlug = 'transactions',
    cartsSlug = 'carts',
  }) => {
    const payload = req.payload

    // CorvusPay success_url redirect params (per manual §3.4.1.1):
    // order_number, signature, language, approval_code
    const orderNumber = data.order_number as string
    const approvalCodeParam = data.approval_code as string | undefined
    const languageParam = data.language as string | undefined
    const signature = data.signature as string

    if (!orderNumber) {
      throw new PaymentError('Order number is required')
    }

    try {
      // Find existing transaction with populated cart
      const transactionsResults = await payload.find({
        collection: transactionsSlug as 'transactions',
        where: {
          'corvuspay.orderNumber': { equals: orderNumber },
        },
        depth: 2, // Populate cart and its items/products
      })

      if (transactionsResults.docs.length === 0) {
        throw new PaymentError('Transaction not found')
      }

      const transaction = transactionsResults.docs[0] as unknown as Record<string, unknown> & {
        id: string | number
        amount: number
        currency?: string
        customerEmail?: string
        cart?: { id: string | number; items: Array<{ product: unknown; variant?: unknown; quantity: number }> }
        corvuspay?: Record<string, unknown>
      }

      // Verify payment
      let paymentStatus: string
      let approvalCode: string | undefined
      let maskedPan: string | undefined
      let cardBrand: string | undefined

      if (isMockSignature(signature)) {
        payload.logger.info('🧪 MOCK MODE: Simulating successful payment verification')
        const mockStatus = createMockStatusResponse(orderNumber, transaction.amount, transaction.currency)
        paymentStatus = mockStatus.status
        approvalCode = mockStatus.approval_code
        maskedPan = mockStatus.masked_pan
        cardBrand = mockStatus.card_brand
      } else {
        // Verify success_url signature (manual §3.4.1.1):
        // Signature is calculated from ONLY: approval_code, language, order_number
        if (!approvalCodeParam) {
          throw new PaymentError('Missing approval_code - payment may not have been approved')
        }

        const successParams: Record<string, string> = {
          approval_code: approvalCodeParam,
          ...(languageParam ? { language: languageParam } : {}),
          order_number: orderNumber,
        }
        const expectedSignature = calculateSignature(successParams, secretKey)

        // Constant-time comparison
        if (expectedSignature.length !== signature.length) {
          throw new PaymentError('Invalid signature - payment verification failed')
        }
        let sigMatch = 0
        for (let i = 0; i < expectedSignature.length; i++) {
          sigMatch |= expectedSignature.charCodeAt(i) ^ signature.charCodeAt(i)
        }
        if (sigMatch !== 0) {
          throw new PaymentError('Invalid signature - payment verification failed')
        }

        // CorvusPay only redirects to success_url for approved transactions
        paymentStatus = 'approved'
        approvalCode = approvalCodeParam
      }

      // Extract order items from cart
      const orderItems = (transaction.cart?.items?.map((item) => ({
        product: typeof item.product === 'object' && item.product !== null
          ? (item.product as { id: string | number }).id
          : item.product,
        variant: item.variant
          ? (typeof item.variant === 'object' && item.variant !== null
              ? (item.variant as { id: string | number }).id
              : item.variant)
          : undefined,
        quantity: item.quantity,
      })) || []) as Array<{ product?: number | null; variant?: number | null; quantity: number }>

      // Create order
      const orderData = {
        customer: req.user?.id || undefined,
        customerEmail: transaction.customerEmail,
        items: orderItems,
        amount: transaction.amount,
        currency: transaction.currency,
        status: 'processing',
        // Copy additional data from transaction
        ...(transaction.discount ? { discount: transaction.discount } : {}),
        ...(transaction.shippingMethod ? { shippingMethod: transaction.shippingMethod } : {}),
        ...(transaction.subtotalBeforeDiscount ? { subtotalBeforeDiscount: transaction.subtotalBeforeDiscount } : {}),
        ...(transaction.shippingAddress ? { shippingAddress: transaction.shippingAddress } : {}),
      }

      const order = await payload.create({
        collection: ordersSlug as 'orders',
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        data: orderData as any,
      })

      // Mark cart as purchased
      if (transaction.cart?.id) {
        await payload.update({
          id: transaction.cart.id,
          collection: cartsSlug as 'carts',
          data: { purchasedAt: new Date().toISOString() },
        })
      }

      // Update transaction
      await payload.update({
        id: transaction.id,
        collection: transactionsSlug as 'transactions',
        data: {
          order: order.id,
          status: 'succeeded' as const,
          corvuspay: {
            ...transaction.corvuspay,
            status: paymentStatus,
            approvalCode,
            maskedPan,
            cardBrand,
          },
        },
      })

      return {
        message: 'Order confirmed successfully',
        orderID: order.id as number,
        transactionID: transaction.id as number,
        customerEmail: transaction.customerEmail,
      }
    } catch (error) {
      payload.logger.error(error, 'Error confirming order with CorvusPay')

      if (error instanceof PaymentError) {
        throw error
      }

      throw new PaymentError(
        error instanceof Error ? error.message : 'Unknown error confirming order'
      )
    }
  }

  // Define CorvusPay group field for transaction data
  const baseFields: Field[] = [
    {
      name: 'orderNumber',
      type: 'text',
      label: 'Order Number',
      admin: { readOnly: true },
    },
    {
      name: 'transId',
      type: 'text',
      label: 'CorvusPay Transaction ID',
      admin: { readOnly: true },
    },
    {
      name: 'status',
      type: 'text',
      label: 'Payment Status',
      admin: { readOnly: true },
    },
    {
      name: 'approvalCode',
      type: 'text',
      label: 'Approval Code',
      admin: { readOnly: true },
    },
    {
      name: 'responseCode',
      type: 'text',
      label: 'Response Code',
      admin: { readOnly: true },
    },
    {
      name: 'maskedPan',
      type: 'text',
      label: 'Card (masked)',
      admin: { readOnly: true },
    },
    {
      name: 'cardBrand',
      type: 'text',
      label: 'Card Brand',
      admin: { readOnly: true },
    },
  ]

  let finalFields: Field[] = baseFields

  if (groupOverrides?.fields) {
    if (typeof groupOverrides.fields === 'function') {
      finalFields = groupOverrides.fields({ defaultFields: baseFields })
    } else {
      finalFields = groupOverrides.fields as Field[]
    }
  }

  const groupField: GroupField = {
    name: 'corvuspay',
    type: 'group',
    admin: {
      condition: (data) => data?.paymentMethod === 'corvuspay',
      ...(groupOverrides?.admin || {}),
    },
    fields: finalFields,
  }

  return {
    name: 'corvuspay',
    label,
    initiatePayment,
    confirmOrder,
    group: groupField,
  }
}
