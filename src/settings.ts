import type { PayloadRequest } from 'payload'
import { PaymentError, resolvePaymentMode } from 'payload-payment-shared'
import type { CorvusPayAdapterArgs } from './types'
import { createCorvusPayDispatcher } from './utils/tls'

export type Settings = CorvusPayAdapterArgs & {
  storeId: string
  secretKey: string
  testMode: boolean
  mock: boolean
  dispatcher?: ReturnType<typeof createCorvusPayDispatcher>
  slugs: Record<'carts' | 'orders' | 'products' | 'variants' | 'transactions', string>
}

export function settings(options: CorvusPayAdapterArgs): Settings {
  const { storeId, secretKey, certificateBase64, certificatePassword, testMode = false } = options
  if (typeof testMode !== 'boolean' || (!testMode && (!storeId?.trim() || !secretKey?.trim())))
    throw new PaymentError('CorvusPay credentials and a boolean payment mode are required')
  if ('requireComplete' in options && options.requireComplete)
    throw new PaymentError('Separate authorization and capture are unsupported')
  if (options.mode != null && !['mock', 'live'].includes(options.mode))
    throw new PaymentError('Invalid CorvusPay mode')
  if (options.skipSandboxStatus && process.env.NODE_ENV === 'production')
    throw new PaymentError('skipSandboxStatus is forbidden when NODE_ENV=production')
  const mock = resolvePaymentMode({ mode: options.mode ?? 'live' }) === 'mock'
  if ((mock || options.skipSandboxStatus) && !testMode)
    throw new PaymentError('Simulation requires explicit test mode')
  if ((mock || options.skipSandboxStatus) && certificateBase64)
    throw new PaymentError('Remove simulation flags when using a certificate')
  let dispatcher
  if (certificateBase64 || certificatePassword) {
    try {
      if (!certificateBase64 || !certificatePassword) throw new Error()
      dispatcher = createCorvusPayDispatcher(certificateBase64, certificatePassword)
    } catch {
      throw new PaymentError('Invalid CorvusPay certificate', { code: 'CORVUSPAY_CERT_INVALID' })
    }
  }
  const slugs = {
    carts: 'carts',
    transactions: 'transactions',
    orders: 'orders',
    products: 'products',
    variants: 'variants',
    ...options.slugMap,
  }
  return {
    ...options,
    storeId: storeId ?? '',
    secretKey: secretKey ?? '',
    testMode,
    mock,
    dispatcher,
    slugs,
  }
}

export function routeBase(config: Settings, req: PayloadRequest) {
  const url = new URL(
    config.serverUrl || req.payload.config.serverURL || process.env.NEXT_PUBLIC_SERVER_URL || '',
  )
  if (url.protocol !== 'https:' && !(config.testMode && url.protocol === 'http:'))
    throw new PaymentError('A public HTTPS serverURL is required')
  return url.origin + req.payload.config.routes.api + '/payments/corvuspay'
}

export function requireCredentials(config: Settings) {
  if (!config.storeId?.trim() || !config.secretKey?.trim())
    throw new PaymentError('CorvusPay credentials required: configure storeId and secretKey')
}

export function requireVerification(config: Settings) {
  requireCredentials(config)
  if (
    !config.dispatcher &&
    !(config.testMode && (config.mock || config.skipSandboxStatus === true))
  )
    throw new PaymentError('CorvusPay certificate required', { code: 'STATUS_UNVERIFIABLE' })
}
