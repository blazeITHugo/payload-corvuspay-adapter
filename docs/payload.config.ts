import { postgresAdapter } from '@payloadcms/db-postgres'
import { ecommercePlugin } from '@payloadcms/plugin-ecommerce'
import { buildConfig } from 'payload'
import { corvuspayAdapter } from 'payload-corvuspay-adapter'

export const payment = corvuspayAdapter({
  storeId: process.env.CORVUSPAY_STORE_ID!,
  secretKey: process.env.CORVUSPAY_SECRET_KEY!,
  certificateBase64: process.env.CORVUSPAY_CERTIFICATE_BASE64!,
  certificatePassword: process.env.CORVUSPAY_CERTIFICATE_PASSWORD!,
  testMode: true,
})

// Guest checkout. Only trusted staff may have accounts in this example.
export default buildConfig({
  secret: process.env.PAYLOAD_SECRET!,
  serverURL: process.env.NEXT_PUBLIC_SERVER_URL!,
  // Fail a request instead of waiting for ever when the pool is exhausted.
  db: postgresAdapter({
    pool: { connectionString: process.env.DATABASE_URL!, connectionTimeoutMillis: 10_000 },
  }),
  collections: [{ slug: 'users', auth: true, fields: [] }],
  plugins: [
    ecommercePlugin({
      customers: { slug: 'users' },
      products: true,
      carts: { allowGuestCarts: true },
      currencies: {
        defaultCurrency: 'RSD',
        supportedCurrencies: [{ code: 'RSD', decimals: 2, label: 'Serbian dinar', symbol: 'RSD' }],
      },
      access: {
        isAdmin: ({ req }) => req.user?.collection === 'users',
        adminOnlyFieldAccess: ({ req }) => req.user?.collection === 'users',
        adminOrPublishedStatus: ({ req }) =>
          req.user?.collection === 'users' || { _status: { equals: 'published' } },
        isDocumentOwner: () => false,
      },
      payments: { paymentMethods: [payment] },
    }),
  ],
})
