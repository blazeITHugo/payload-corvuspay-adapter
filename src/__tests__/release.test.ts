import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { expect, it } from 'vitest'
import { corvuspayAdapter, getCheckoutUrl, getApiUrl } from '../index'

const read = (file: string) => readFileSync(file, 'utf8')
const metadata = JSON.parse(read('package.json'))
const readme = read('README.md')

it('documents RSD, both configured gateway hosts and the registered routes', () => {
  const payment = corvuspayAdapter({ storeId: 'fixture', secretKey: 'secret' })
  expect(readme).toContain('RSD only')
  for (const test of [true, false]) {
    expect(readme).toContain(getCheckoutUrl(test))
    expect(readme).toContain(getApiUrl(test))
  }
  for (const endpoint of payment.endpoints!) expect(readme).toContain(endpoint.path)
  expect(readme).toContain('Not verified against the live gateway')
})

it('keeps gateway support and fixture identities out of public material', () => {
  const examples = [
    readme,
    read('docs/payload.config.ts'),
    ...readdirSync('src/__tests__').map((file) => read('src/__tests__/' + file)),
  ].join('\n')
  for (const [, domain] of examples.matchAll(/[\w.+-]+@([\w.-]+\.[a-z]{2,})/gi))
    expect(domain).toBe('example.com')
  for (const [, value] of examples.matchAll(/<cardholder-(?:sur)?name>([^<]+)</g))
    expect(['Test', 'Buyer']).toContain(value)
  expect(readme).not.toMatch(/(?:send|contact) [A-Z][a-z]+ (?:a |at )/)
})

it('pins supported peers and a registry lockfile and guards the npm tarball', () => {
  expect(metadata.peerDependencies['payload-payment-shared']).toBe('^0.3.0')
  expect(metadata.peerDependencies['@payloadcms/plugin-ecommerce']).toBe('^3.90.0')
  expect(metadata.dependencies['fast-xml-parser']).toMatch(/^\^5\./)
  const lock = read('pnpm-lock.yaml')
  if (!read('pnpm-workspace.yaml').includes('overrides:')) {
    expect(lock.includes('payload-payment-shared@0.3.0:')).toBe(true)
    expect(/(?:specifier: |tarball: |@)file:/.test(lock)).toBe(false)
  }
  expect(read('pnpm-workspace.yaml')).toContain('esbuild: true')
  expect(metadata.files).toContain('dist')
  expect(metadata.scripts.prepublishOnly).toContain('pnpm build')
  expect(existsSync('.npmignore')).toBe(false)
  expect(read('CHANGELOG.md')).toContain('Migration from 0.4.0')
  for (const workflow of ['ci', 'release'])
    expect(read('.github/workflows/' + workflow + '.yml')).toContain('pnpm test:e2e')
})

it('runs both Node majors on the pinned Payload stack and documents the registry prerequisite', () => {
  const workflow = read('.github/workflows/ci.yml')
  expect(workflow).toContain('node: [22, 24]')
  expect(workflow).toContain('node-version: ${{ matrix.node }}')
  for (const name of ['payload', '@payloadcms/db-postgres', '@payloadcms/plugin-ecommerce'])
    expect(metadata.devDependencies[name]).toBe('3.97.0')
  expect(readme).toContain('CI covers Payload 3.97.0')
  expect(readme).toContain('Publish `payload-payment-shared@0.3.0` first')
})
