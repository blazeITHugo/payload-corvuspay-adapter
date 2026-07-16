import type { PaymentAdapter } from '@payloadcms/plugin-ecommerce/types'
import type { Field, GroupField, JsonObject } from 'payload'
import type { CorvusPayAdapterArgs } from './types'
import type { Agent } from 'undici'
import {
  PaymentError,
  asTransactionDoc,
  isMockMode,
  isMockSignature,
  createCorvusPayDispatcher,
  createMockCheckoutRedirect,
  createMockStatusResponse,
  getCheckoutUrl,
  getPaymentStatus,
  getNumericCurrencyCode,
  formatAmount,
  buildCartDescription,
  buildCheckoutParams,
  buildPostRedirectUrl,
  verifySignature,
} from './utils'
import {
  resolveCustomerId,
  withPaymentLock,
  resolveOrderItemPrice,
  calcSubscriptionDiscountCents,
  type PricingContext,
} from 'payload-payment-shared'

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
    certificateBase64,
    certificatePassword,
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

  // Management API calls (§2.1) require mTLS. Build the undici dispatcher
  // once at factory time and reuse across requests.
  //
  // Fail-closed policy (P1 from audit): if a certificate IS configured
  // but building the dispatcher fails, throw at factory time. Previously
  // we logged a `console.warn` and silently continued, which meant the
  // success_url handler would skip the status call and confirm the order
  // using only URL params — bypassing the very integrity check the
  // certificate was supposed to provide.
  //
  // If no certificate is configured (mock-mode / dev), statusDispatcher
  // stays undefined and the status API call is explicitly skipped.
  let statusDispatcher: Agent | undefined
  if (certificateBase64 && certificatePassword) {
    try {
      statusDispatcher = createCorvusPayDispatcher(certificateBase64, certificatePassword)
    } catch (err) {
      throw new PaymentError(
        'CorvusPay certificate is configured but the mTLS dispatcher could not be built. Fix the PFX bundle and restart — refusing to boot with a broken cert to avoid silently confirming orders without the status check.',
        {
          code: 'CORVUSPAY_CERT_INVALID',
          cause: err,
        },
      )
    }
  }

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
    const cart = data.cart as
      | {
          id: string | number
          subtotal: number
          pricingContext?: PricingContext
          items: Array<{
            product: { title?: string; name?: string } | string | number
            quantity: number
          }>
        }
      | undefined
    const customerEmail =
      data.customerEmail || (req.user?.collection === 'users' ? req.user.email : undefined)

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

    const customerId = await resolveCustomerId(req, customerEmail)

    if (!cart || typeof cart.subtotal !== 'number') {
      throw new PaymentError('Valid cart with subtotal is required.')
    }

    // Resolve the cart's pricing tier so it can be stamped on the transaction
    // (and copied to the order at confirmOrder). Prefer the value the plugin
    // passed on the cart; fall back to a direct read when it's absent.
    let pricingContext: PricingContext = cart.pricingContext ?? 'b2c'
    // Subscribe & Save discount (cents), recomputed server-side from the cart's
    // `subscriptionAssignments[]` snapshot so the charged amount reflects it.
    let subscriptionDiscountCents = 0
    if (typeof cart.id === 'number') {
      try {
        const cartDoc = await payload.findByID({
          collection: 'carts',
          id: cart.id,
          depth: 0,
          overrideAccess: true,
          req,
        })
        if (
          cart.pricingContext == null &&
          (cartDoc as { pricingContext?: PricingContext })?.pricingContext === 'b2b'
        ) {
          pricingContext = 'b2b'
        }
        subscriptionDiscountCents = calcSubscriptionDiscountCents(
          (cartDoc as { subscriptionAssignments?: unknown }).subscriptionAssignments,
        )
      } catch {
        // Cart not found — keep the default b2c context and no subscription discount.
      }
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
    const promoDiscountCents = discount?.calculatedAmount || 0 // CENTS (promo code)
    // Total monetary discount = promo + Subscribe & Save (recomputed server-side).
    const discountCents = promoDiscountCents + subscriptionDiscountCents
    const shippingCents = Math.round((shippingMethod?.cost || 0) * 100) // RSD → CENTS

    const cartTotalCents = Math.max(0, subtotalCents - discountCents) + shippingCents
    const cartTotalRSD = cartTotalCents / 100 // For CorvusPay API (RSD)

    // Server-side recalculation — never trust client-supplied grandTotal
    const pricingData = additionalData.pricing as { grandTotal?: number; [key: string]: unknown } | undefined
    if (pricingData?.grandTotal != null && Math.abs(pricingData.grandTotal - cartTotalRSD) > 1) {
      payload.logger.warn({
        msg: '[CorvusPay] Client-supplied grandTotal differs from server calculation',
        clientGrandTotal: pricingData.grandTotal,
        calculatedGrandTotal: cartTotalRSD,
        difference: Math.abs(pricingData.grandTotal - cartTotalRSD),
      })
    }

    let transaction: { id: string | number } | undefined

    try {
      // Create transaction record — pass req so assignTenantFromCurrency hook
      // can read x-tenant-id header from the request
      transaction = await payload.create({
        collection: transactionsSlug as 'transactions',
        req,
        data: {
          paymentMethod: 'corvuspay' as const,
          status: 'pending' as const,
          amount: cartTotalRSD, // Store in RSD
          currency: 'RSD' as const,
          cart: typeof cart.id === 'number' ? cart.id : undefined,
          ...(customerId != null ? { customer: customerId } : {}),
          customerEmail, // Save for order creation
          pricingContext,
          // Store additional data for order creation
          ...(additionalData.discount ? { discount: additionalData.discount } : {}),
          ...(additionalData.shippingMethod
            ? { shippingMethod: additionalData.shippingMethod }
            : {}),
          ...(additionalData.shippingAddress
            ? { shippingAddress: additionalData.shippingAddress }
            : {}),
          ...(additionalData.billingAddress
            ? { billingAddress: additionalData.billingAddress }
            : {}),
          ...(additionalData.invoiceType ? { invoiceType: additionalData.invoiceType } : {}),
          ...(additionalData.taxNumber ? { taxNumber: additionalData.taxNumber } : {}),
          ...(discountCents > 0 ? { subtotalBeforeDiscount: subtotalCents / 100 } : {}),
          // Pricing breakdown (flat fields matching Transaction schema)
          ...(additionalData.pricing
            ? (() => {
                const p = additionalData.pricing as Record<string, unknown>
                return {
                  ...(p.subtotal != null ? { subtotal: p.subtotal } : {}),
                  ...(p.discountAmount != null ? { discountAmount: p.discountAmount } : {}),
                  ...(p.shippingCost != null ? { shippingCost: p.shippingCost } : {}),
                  ...(p.grandTotal != null ? { grandTotal: cartTotalRSD } : {}),
                  ...(p.freeShipping != null ? { freeShipping: p.freeShipping } : {}),
                  ...(p.paymentSurcharge != null ? { paymentSurcharge: p.paymentSurcharge } : {}),
                }
              })()
            : {}),
        },
      })

      // Prefix with compact timestamp to avoid CorvusPay "already processed" errors
      // after local DB resets (CorvusPay test env remembers order numbers permanently)
      const epoch = Math.floor(Date.now() / 1000) - 1750000000 // compact offset from ~2025
      const orderNumber = `${epoch}-${transaction.id}`

      // Build cart description. Compose the line name at request time from
      // `products.title[locale]` + each `variantOptions.label[locale]` rather
      // than reading the cached `variants.title`. `variants.title` depends on
      // a 3-step seed pipeline (localize migration → option-label translation
      // → title backfill); any step lagging on a given DB leaves the rs row
      // holding SK content, which then leaks straight into the CorvusPay
      // payment page. `products.title` and `variantOptions.label` are always
      // written per-locale on every seed run, so this composition stays
      // correct regardless of whether the variant-title migration/backfill
      // has run on the target DB.
      const cartItems: Array<{ name: string; quantity: number }> = []
      if (typeof cart.id === 'number' || typeof cart.id === 'string') {
        try {
          const localizedCart = await payload.findByID({
            collection: 'carts',
            id: cart.id,
            locale,
            depth: 2,
            overrideAccess: true,
            req,
          })
          const items = (localizedCart?.items as Array<{
            product?: { title?: string; name?: string } | number | string | null
            variant?:
              | {
                  options?: Array<
                    { id?: number | string; label?: string } | number | string | null
                  >
                }
              | number
              | string
              | null
            quantity?: number
          }>) || []
          for (const it of items) {
            const productTitle =
              typeof it.product === 'object' && it.product !== null
                ? it.product.title || it.product.name
                : undefined

            const optionLabels: string[] = []
            if (typeof it.variant === 'object' && it.variant !== null) {
              for (const opt of it.variant.options || []) {
                if (typeof opt === 'object' && opt !== null && opt.label) {
                  optionLabels.push(opt.label)
                  continue
                }
                // depth=2 should populate the option, but if the cart-options
                // join exceeded the depth budget, fall back to a per-option
                // fetch so the rs label still ends up in the description.
                const optId = typeof opt === 'object' && opt !== null ? opt.id : opt
                if (optId == null) continue
                try {
                  const fetched = await payload.findByID({
                    collection: 'variantOptions',
                    id: optId,
                    locale,
                    overrideAccess: true,
                    req,
                  })
                  if (fetched?.label) optionLabels.push(fetched.label as string)
                } catch {
                  // skip unresolved options
                }
              }
            }

            const name = [productTitle, ...optionLabels].filter(Boolean).join(' — ') || 'Item'
            cartItems.push({ name, quantity: it.quantity ?? 1 })
          }
        } catch {
          // Fall back to client-supplied cart if the re-fetch fails.
        }
      }
      if (cartItems.length === 0) {
        for (const item of cart.items || []) {
          const productName =
            typeof item.product === 'object' && item.product !== null
              ? (item.product as { title?: string; name?: string }).title ||
                (item.product as { name?: string }).name ||
                'Item'
              : 'Item'
          cartItems.push({ name: productName, quantity: item.quantity })
        }
      }

      const cartDescription = buildCartDescription(cartItems)

      let redirect: string

      if (mockMode) {
        payload.logger.info('🧪 MOCK MODE: Simulating CorvusPay payment creation')
        redirect = createMockCheckoutRedirect(orderNumber, getServerUrl())
        payload.logger.info({ msg: '🧪 MOCK: Payment redirect created', redirect })

        // Store mock transId — pass req to keep the update in the same
        // Payload transaction as the `payload.create` above.
        await payload.update({
          id: transaction.id,
          collection: transactionsSlug as 'transactions',
          req,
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
            // cardholder_country_code is MANDATORY for API validation (ISO 3166-1 alpha-2)
            additionalParams.cardholder_country_code = String(shippingAddress.country)
            // cardholder_country prefills the country field on CorvusPay's checkout form
            additionalParams.cardholder_country = String(shippingAddress.country)
          }
          if (shippingAddress.phone) {
            additionalParams.cardholder_phone = String(shippingAddress.phone)
          }
        }

        // cardholder_country_code is MANDATORY — fallback based on currency
        if (!additionalParams.cardholder_country_code) {
          const countryCodeMap: Record<string, string> = { RSD: 'RS', EUR: 'HR', BAM: 'BA' }
          const fallbackCountry = countryCodeMap[currency.toUpperCase()] || 'RS'
          additionalParams.cardholder_country_code = fallbackCountry
          additionalParams.cardholder_country = fallbackCountry
        }

        // Add success_url and cancel_url (API v1.6)
        // Build dynamically from server URL + lang if not explicitly configured
        const effectiveSuccessUrl =
          successUrl || `${getServerUrl()}/${locale}/checkout/confirm-order`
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
          additionalParams,
        )

        const checkoutUrl = getCheckoutUrl(testMode)

        // CorvusPay requires POST, not GET. Use intermediate route that renders auto-submit form.
        redirect = buildPostRedirectUrl(getServerUrl(), checkoutUrl, checkoutParams)

        // Update transaction with order number — thread `req` for
        // Payload transaction atomicity (see Payload skill: "threading
        // req through operations").
        await payload.update({
          id: transaction.id,
          collection: transactionsSlug as 'transactions',
          req,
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

      // Mark transaction as failed. We intentionally set
      // `overrideAccess: true` so a partially-initialised transaction
      // (tenant hook may or may not have run) can still be marked
      // failed from any request context. Without it, a retry from a
      // different tenant session fails access control and leaves the
      // row stuck in `pending`.
      if (transaction?.id) {
        await payload
          .update({
            collection: transactionsSlug as 'transactions',
            id: transaction.id,
            req,
            overrideAccess: true,
            data: { status: 'failed' as const },
          })
          .catch((e) => payload.logger.error(e, 'Failed to update transaction status'))
      }

      if (error instanceof PaymentError) {
        throw error
      }

      throw new PaymentError(
        error instanceof Error ? error.message : 'Unknown error initiating payment',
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
      interface CorvuspayTransaction {
        id: string | number
        amount: number
        currency?: string
        customerEmail?: string
        pricingContext?: PricingContext
        cart?: {
          id: string | number
          items: Array<{ product: unknown; variant?: unknown; quantity: number }>
        }
        corvuspay?: Record<string, unknown>
        subtotal?: number
        discountAmount?: number
        shippingCost?: number
        grandTotal?: number
        freeShipping?: boolean
        paymentSurcharge?: number
        billingAddress?: Record<string, unknown>
        invoiceType?: string
        taxNumber?: string
        [key: string]: unknown
      }

      // First read (outside the lock) — short-circuit if the order is
      // already linked. Saves a round-trip for the common
      // success_url-after-webhook case.
      // overrideAccess: webhook runs without user/tenant session
      const initialResults = await payload.find({
        collection: transactionsSlug as 'transactions',
        overrideAccess: true,
        where: {
          'corvuspay.orderNumber': { equals: orderNumber },
        },
        depth: 0,
        limit: 1,
      })

      if (initialResults.docs.length === 0) {
        throw new PaymentError('Transaction not found')
      }

      const initialTx = asTransactionDoc<CorvuspayTransaction>(initialResults.docs[0])
      if (initialTx.order) {
        const existingOrderId =
          typeof initialTx.order === 'object' && initialTx.order !== null
            ? (initialTx.order as { id: number }).id
            : (initialTx.order as number)
        return {
          message: 'Order already confirmed',
          orderID: existingOrderId,
          transactionID: initialTx.id as number,
          customerEmail: initialTx.customerEmail,
        }
      }

      // Resolve tenant scope for the lock key from the initial fetch.
      const initialTenantRaw = (initialTx as { tenant?: unknown }).tenant
      const initialTenantId =
        typeof initialTenantRaw === 'object' && initialTenantRaw !== null
          ? (initialTenantRaw as { id: number | string }).id
          : (initialTenantRaw as number | string | undefined)
      const lockKey = `${orderNumber}:corvuspay:${initialTenantId ?? 'no-tenant'}`

      return await withPaymentLock(payload, req, lockKey, async (req) => {
        // Re-fetch INSIDE the lock with full depth — the initial read
        // is a stale snapshot from before lock acquisition. Server-to-
        // server notification + success_url redirect can both land here
        // within milliseconds.
        const transactionsResults = await payload.find({
          collection: transactionsSlug as 'transactions',
          overrideAccess: true,
          req,
          where: {
            'corvuspay.orderNumber': { equals: orderNumber },
          },
          depth: 2,
          limit: 1,
        })

        if (transactionsResults.docs.length === 0) {
          throw new PaymentError('Transaction not found')
        }

        const transaction = asTransactionDoc<CorvuspayTransaction>(transactionsResults.docs[0])

        // Serialised idempotent short-circuit — if the other lock-waiter
        // already wrote the order, return it now. Replaces the previous
        // `corvuspay.confirming = true` flag-then-recheck pattern, which
        // was racy under truly simultaneous arrival (both calls would
        // write the same `confirming: true` value with no failure).
        if (transaction.order) {
          const existingOrderId =
            typeof transaction.order === 'object' && transaction.order !== null
              ? (transaction.order as { id: number }).id
              : (transaction.order as number)
          return {
            message: 'Order already confirmed',
            orderID: existingOrderId,
            transactionID: transaction.id as number,
            customerEmail: transaction.customerEmail,
          }
        }

        // Verify payment
        let paymentStatus: string
        let approvalCode: string | undefined
        let maskedPan: string | undefined
        let cardBrand: string | undefined
        let transId: string | undefined
        let responseCode: string | undefined

        if (mockMode && isMockSignature(signature)) {
          payload.logger.info('🧪 MOCK MODE: Simulating successful payment verification')
          const mockStatus = createMockStatusResponse(
            orderNumber,
            transaction.amount,
            transaction.currency,
          )
          paymentStatus = mockStatus.status
          approvalCode = mockStatus.approvalCode
          maskedPan = mockStatus.cardDetails
          cardBrand = mockStatus.ccType
          transId = mockStatus.referenceNumber
          responseCode =
            mockStatus.responseCode !== undefined ? String(mockStatus.responseCode) : undefined
        } else {
          // Verify success_url signature (manual §3.4.1.1). Signature is
          // calculated from ONLY: approval_code, language, order_number.
          // Delegate to the shared `verifySignature` helper (constant-
          // time compare with length guard), rather than rolling an
          // inline XOR loop.
          if (!approvalCodeParam) {
            throw new PaymentError('Missing approval_code - payment may not have been approved', {
              code: 'APPROVAL_CODE_MISSING',
            })
          }

          const successParams: Record<string, string> = {
            approval_code: approvalCodeParam,
            ...(languageParam ? { language: languageParam } : {}),
            order_number: orderNumber,
          }
          if (!verifySignature(successParams, signature, secretKey)) {
            throw new PaymentError('Invalid signature - payment verification failed', {
              code: 'SIGNATURE_INVALID',
              details: { orderNumber },
            })
          }

          // CorvusPay only redirects to success_url for approved transactions.
          // The success_url signature only binds (approval_code, language,
          // order_number) per §3.4.1.1 — it does NOT cover the amount/currency,
          // so a tampered or partially-settled transaction is not caught by the
          // signature alone. Default to 'approved' here, then reconcile against
          // the authoritative /status response below when the cert is present.
          paymentStatus = 'approved'
          approvalCode = approvalCodeParam

          // Fetch full payment details from CorvusPay status API (§4.1.10).
          // Requires mTLS — skip if the cert wasn't configured so the order
          // still completes with whatever we have from the URL (dev-only gap;
          // prod RS has the cert and fails closed at boot, see lines 82-94).
          if (!statusDispatcher) {
            payload.logger.info({
              msg: '[CorvusPay] Skipping status API call — client certificate not configured',
              orderNumber,
            })
          } else {
            // Authoritative reconciliation — mirror the Comgate integrity
            // check (status + amount + currency). These assertions MUST hard-
            // fail: a verification mismatch (or an unverifiable status read)
            // throws PaymentError and aborts the confirm, rather than being
            // swallowed and silently confirming an unsettled/partial charge.
            // Only the display-field reads stay best-effort.
            const statusResponse = await getPaymentStatus(
              storeId,
              secretKey,
              orderNumber,
              transaction.currency || 'RSD',
              testMode,
              statusDispatcher,
            )

            // (1) Approval marker — §5 response codes: 0 = approved, anything
            // else = declined. The free-text `status` string varies
            // ('completed'/'authorized'/'partially_completed'/…), so gate on
            // the numeric response code, which is unambiguous.
            if (statusResponse.responseCode !== 0) {
              throw new PaymentError(
                `Payment not approved. responseCode=${statusResponse.responseCode}, status=${statusResponse.status}`,
                { code: 'PAYMENT_NOT_APPROVED', details: { orderNumber } },
              )
            }

            // (2) Amount — transactionAmount is already integer minor units.
            const confirmedAmount = statusResponse.transactionAmount
            const expectedAmount = Math.round(transaction.amount * 100)
            if (confirmedAmount !== expectedAmount) {
              throw new PaymentError('Payment amount mismatch', {
                code: 'AMOUNT_MISMATCH',
                details: { orderNumber, expectedAmount, confirmedAmount },
              })
            }

            // (3) Currency — /status returns the numeric ISO 4217 code.
            const expectedCurrencyCode = getNumericCurrencyCode(transaction.currency || 'RSD')
            if (statusResponse.currencyCode !== expectedCurrencyCode) {
              throw new PaymentError('Payment currency mismatch', {
                code: 'CURRENCY_MISMATCH',
                details: {
                  orderNumber,
                  expectedCurrencyCode,
                  confirmedCurrencyCode: statusResponse.currencyCode,
                },
              })
            }

            // Persist the gateway-reported status (not the hardcoded
            // 'approved') now that it is reconciled.
            paymentStatus = statusResponse.status || paymentStatus
            maskedPan = statusResponse.cardDetails
            cardBrand = statusResponse.ccType
            transId = statusResponse.referenceNumber
            responseCode =
              statusResponse.responseCode !== undefined
                ? String(statusResponse.responseCode)
                : undefined
          }
        }

        // Extract order items from cart — unit price re-derived via the shared
        // resolver so b2c (retail, honours salePrice) and b2b (wholesale tier)
        // stay consistent across every adapter.
        const orderPricingContext: PricingContext = transaction.pricingContext || 'b2c'

        const orderItems =
          transaction.cart?.items?.map((item) => {
            const product =
              typeof item.product === 'object' && item.product !== null
                ? (item.product as Record<string, unknown>)
                : null
            const variant =
              item.variant && typeof item.variant === 'object'
                ? (item.variant as Record<string, unknown>)
                : null
            const source = variant || product
            const price = resolveOrderItemPrice(
              source,
              transaction.currency || 'EUR',
              orderPricingContext,
            )

            return {
              product: product ? (product.id as number) : item.product,
              variant: variant ? (variant.id as number) : item.variant,
              quantity: item.quantity,
              priceAtPurchase: price / 100, // cents → decimal
              name: (product?.title as string) || undefined,
            }
          }) || []

        // Create order — always use the customer stored on the transaction
        // (set during initiatePayment). DO NOT fall back to `req.user?.id`:
        // the shopper returning to success_url may not be the same session
        // (shared computer, stale cookie, email click from a different
        // browser). Guest checkouts are fine with a null customer; the
        // order still carries `customerEmail` for dashboard + invoicing.
        const storedCustomerId =
          typeof transaction.customer === 'object' && transaction.customer !== null
            ? (transaction.customer as { id: number }).id
            : typeof transaction.customer === 'number'
              ? transaction.customer
              : undefined
        const orderData = {
          customer: storedCustomerId || undefined,
          customerEmail: transaction.customerEmail,
          items: orderItems,
          amount: transaction.amount,
          currency: transaction.currency,
          status: 'processing',
          paymentMethod: 'corvuspay',
          pricingContext: orderPricingContext,
          // Copy additional data from transaction
          ...(transaction.discount ? { discount: transaction.discount } : {}),
          ...(transaction.shippingMethod ? { shippingMethod: transaction.shippingMethod } : {}),
          ...(transaction.subtotalBeforeDiscount
            ? { subtotalBeforeDiscount: transaction.subtotalBeforeDiscount }
            : {}),
          ...(transaction.shippingAddress ? { shippingAddress: transaction.shippingAddress } : {}),
          // Pricing fields
          ...(transaction.subtotal != null ? { subtotal: transaction.subtotal } : {}),
          ...(transaction.discountAmount != null
            ? { discountAmount: transaction.discountAmount }
            : {}),
          ...(transaction.shippingCost != null ? { shippingCost: transaction.shippingCost } : {}),
          ...(transaction.grandTotal != null ? { grandTotal: transaction.grandTotal } : {}),
          ...(transaction.freeShipping != null ? { freeShipping: transaction.freeShipping } : {}),
          ...(transaction.paymentSurcharge != null
            ? { paymentSurcharge: transaction.paymentSurcharge }
            : {}),
          // Billing + invoice
          ...(transaction.billingAddress ? { billingAddress: transaction.billingAddress } : {}),
          ...(transaction.invoiceType ? { invoiceType: transaction.invoiceType } : {}),
          ...(transaction.taxNumber ? { taxNumber: transaction.taxNumber } : {}),
          // OSS VAT pass-through (P1 audit parity with Comgate + COD) —
          // if a Serbian tenant ever sells into the EU via CorvusPay
          // (cross-tenant routing for voxberg.org/rs), the invoicing
          // pipeline needs the delivery country + computed OSS VAT.
          ...(() => {
            const oss = (transaction as Record<string, unknown>).ossData as
              | { deliveryCountry?: string; vatRate?: number; vatAmount?: number; isOss?: boolean }
              | undefined
            if (!oss?.deliveryCountry) return {}
            return {
              ossDeliveryCountry: oss.deliveryCountry,
              ossVatRate: oss.vatRate,
              ossVatAmount: oss.vatAmount,
              isOssSale: oss.isOss ?? false,
            }
          })(),
        }

        const order = await payload.create({
          collection: ordersSlug as 'orders',
          overrideAccess: true,
          req,
          // The adapter is slug-agnostic — see the matching note in
          // payload-comgate-adapter for the full rationale. `JsonObject`
          // replaces the `as any` escape hatch without losing call-site
          // type checking for everything else inside `payload.create`.
          data: orderData as JsonObject,
        })

        // Mark cart as purchased AND detach it from the customer in the SAME
        // update — thread `req` for transaction atomicity. Detaching (customer:
        // null) is what makes repeat purchases work: the `users.cart` join only
        // returns active carts, so the ecommerce provider's mount effect stops
        // re-adopting this dead cart on the next page load. One update, no extra
        // hook, transaction-safe.
        if (transaction.cart?.id) {
          await payload.update({
            id: transaction.cart.id,
            collection: cartsSlug as 'carts',
            overrideAccess: true,
            req,
            data: { purchasedAt: new Date().toISOString(), customer: null },
          })
        }

        // Update transaction — pin `tenant` so the multi-tenant plugin's
        // injected `filterOptions` on the `order` relationship scopes by the
        // transaction's own tenant, not the `payload-tenant` admin cookie /
        // `req.user` carried by the success_url browser redirect.
        // `overrideAccess: true` skips collection access but does NOT propagate
        // into a relationship field's `filterOptions` resolver — that resolver
        // always re-runs `find` with `req`. Without `data.tenant`, the plugin
        // falls back to cookie → user tenants and cross-tenant orders are
        // rejected as "invalid select" (Payload `validation:invalidSelections`).
        //
        // Note: the previous `corvuspay.confirming = true` flag-then-recheck
        // pattern is removed here — `withPaymentLock` provides true
        // serialisation, so the flag is no longer load-bearing.
        const transactionTenantRaw = (transaction as { tenant?: unknown }).tenant
        const transactionTenantId =
          typeof transactionTenantRaw === 'object' && transactionTenantRaw !== null
            ? (transactionTenantRaw as { id: number | string }).id
            : (transactionTenantRaw as number | string | undefined)
        await payload.update({
          id: transaction.id,
          collection: transactionsSlug as 'transactions',
          overrideAccess: true,
          req,
          data: {
            ...(transactionTenantId !== undefined ? { tenant: transactionTenantId } : {}),
            order: order.id,
            status: 'succeeded' as const,
            corvuspay: {
              ...transaction.corvuspay,
              status: paymentStatus,
              approvalCode,
              maskedPan,
              cardBrand,
              transId,
              responseCode,
            },
          },
        })

        return {
          message: 'Order confirmed successfully',
          orderID: order.id as number,
          transactionID: transaction.id as number,
          customerEmail: transaction.customerEmail,
        }
      })
    } catch (error) {
      payload.logger.error(error, 'Error confirming order with CorvusPay')

      if (error instanceof PaymentError) {
        throw error
      }

      throw new PaymentError(
        error instanceof Error ? error.message : 'Unknown error confirming order',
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
