import { randomBytes } from 'node:crypto'
import type { Endpoint, PayloadRequest } from 'payload'
import { PaymentError, requireNumericId } from 'payload-payment-shared'
import { initiate } from './initiate'
import { lookup, settle } from './settlement'
import { requireVerification, routeBase, type Settings } from './settings'
import { authenticate, validReference } from './verification'
import { buildCheckoutParams, verifySignature } from './utils/signature'
import {
  getCheckoutUrl,
  formatAmount,
  CORVUSPAY_CHECKOUT_URL,
  CORVUSPAY_CHECKOUT_URL_TEST,
} from './utils/api'

const headers = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
}
const failure = (status: number) => Response.json({ status: 'unavailable' }, { status, headers })
const escape = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll("'", '&#39;')

async function redirect(config: Settings, req: PayloadRequest) {
  const { order_number, token, t, target } = req.query
  if (
    t != null ||
    target != null ||
    !validReference(order_number) ||
    !verifySignature({ checkout: order_number }, token, config.secretKey)
  )
    return failure(400)
  requireVerification(config)
  const tx = await lookup(config, req, order_number)
  if (config.mock || tx.status !== 'pending' || tx.order) return failure(409)
  // Never take a URL or form fields from the caller.
  const action = getCheckoutUrl(config.testMode)
  if (action !== CORVUSPAY_CHECKOUT_URL && action !== CORVUSPAY_CHECKOUT_URL_TEST)
    return failure(400)
  const base = routeBase(config, req)
  const country = tx.corvuspay.snapshot.shippingAddress?.country
  const fields = buildCheckoutParams(
    config.storeId,
    order_number,
    formatAmount(tx.amount / 100),
    'RSD',
    'Order ' + tx.id,
    config.lang ?? 'sr',
    false,
    config.secretKey,
    {
      cardholder_email: tx.customerEmail,
      cardholder_country_code:
        typeof country === 'string' && /^[A-Z]{2}$/.test(country) ? country : 'RS',
      success_url: config.successUrl ?? base + '/return',
      cancel_url: config.cancelUrl ?? base + '/cancel',
    },
  )
  const inputs = Object.entries(fields)
    .map(([name, value]) => `<input type="hidden" name="${escape(name)}" value="${escape(value)}">`)
    .join('\n')
  const nonce = randomBytes(16).toString('base64')
  const html = `<!doctype html><meta charset="utf-8"><title>CorvusPay</title>
<form method="post" action="${action}">${inputs}<button>Continue to payment</button></form>
<script nonce="${nonce}">document.forms[0].submit()</script>`
  return new Response(html, {
    headers: {
      ...headers,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'; form-action ${action}`,
    },
  })
}

async function body(req: PayloadRequest): Promise<NonNullable<PayloadRequest['data']> | null> {
  if (req.method === 'GET') return req.query
  if (req.headers.get('content-type')?.includes('application/x-www-form-urlencoded')) {
    const form = new URLSearchParams(await req.text!())
    if (new Set(form.keys()).size !== form.size) return null
    return Object.fromEntries(form)
  }
  const data = await req.json?.().catch(() => null)
  return data && typeof data === 'object' && !Array.isArray(data)
    ? (data as NonNullable<PayloadRequest['data']>)
    : null
}

// Stock 3.97's initiate route reads 'carts' even with a custom slugMap.
async function start(config: Settings, req: PayloadRequest) {
  const data = await body(req)
  if (!data || typeof data !== 'object') return failure(400)
  req.data = data
  if (typeof data.secret === 'string') req.query.secret = data.secret
  const cart = await req.payload.findByID({
    collection: config.slugs.carts,
    id: requireNumericId(data.cartID),
    req,
    depth: 0,
    overrideAccess: false,
  })
  const result = await initiate(config)({
    req,
    customersSlug: config.slugMap?.customers,
    transactionsSlug: config.slugs.transactions,
    data: {
      cart: { id: cart.id, items: cart.items, subtotal: cart.subtotal },
      currency: cart.currency,
      customerEmail: req.user?.email ?? data.customerEmail,
      billingAddress: data.billingAddress,
      shippingAddress: data.shippingAddress,
    },
  })
  return Response.json(result, { headers })
}

export function endpoints(config: Settings): Endpoint[] {
  const route = (method: 'get' | 'post', path: string): Endpoint => ({
    method,
    path,
    async handler(req) {
      let reference: unknown
      try {
        if (path === '/start') return await start(config, req)
        if (path === '/redirect') return await redirect(config, req)
        if (path === '/cancel') return new Response('Checkout cancelled.', { headers })
        const data = await body(req)
        if (!data || typeof data !== 'object') return failure(400)
        reference = data.order_number
        const webhook = path === '/webhook'
        const proof = authenticate(config, data, webhook ? 'webhook' : 'return')
        const { status } = await settle(config, req, proof)
        if (webhook) return Response.json({ status: 'OK' }, { headers })
        if (method === 'post') return Response.json({ status }, { headers })
        return new Response(
          status === 'paid' ? 'Payment confirmed.' : 'Duplicate payment. Contact the store.',
          {
            headers: { ...headers, 'Content-Type': 'text/plain; charset=utf-8' },
          },
        )
      } catch (error) {
        if (error instanceof PaymentError && error.status === 403) {
          req.payload.logger.warn(
            { path, orderNumber: validReference(reference) ? reference : undefined },
            'Invalid CorvusPay signature',
          )
          return failure(403)
        }
        if (path === '/redirect' || path === '/start')
          req.payload.logger.error(
            {
              path,
              orderNumber: validReference(req.query.order_number)
                ? req.query.order_number
                : undefined,
            },
            'CorvusPay checkout unavailable',
          )
        return failure(503)
      }
    },
  })
  const routes = [
    route('get', '/redirect'),
    route('get', '/return'),
    route('post', '/return'),
    route('post', '/webhook'),
    route('get', '/cancel'),
  ]
  if (config.slugs.carts !== 'carts') routes.push(route('post', '/start'))
  return routes
}
