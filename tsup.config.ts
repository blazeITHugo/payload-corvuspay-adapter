import { defineConfig, type Options } from 'tsup'

const common: Options = {
  format: ['cjs', 'esm'],
  dts: true,
  sourcemap: false,
  splitting: false,
  treeshake: true,
  external: [
    'payload',
    '@payloadcms/plugin-ecommerce',
    'payload-payment-shared',
    'react',
    'react/jsx-runtime',
  ],
}
export default defineConfig([
  { ...common, entry: { index: 'src/index.ts', refund: 'src/refund.ts' } },
  {
    ...common,
    treeshake: false,
    entry: { client: 'src/client.ts' },
    banner: { js: "'use client';" },
  },
])
