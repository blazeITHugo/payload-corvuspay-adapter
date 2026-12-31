import { createHash } from 'node:crypto'

/**
 * Calculate SHA-1 hex digest for CorvusPay Management API endpoints.
 * Per Integration Manual §4.1.10 the `hash` param for /status is:
 *   SHA1(key + order_number + store_id + currency_code + timestamp + version)
 * Other Management API endpoints use a different concatenation — callers
 * build the input string and pass it in.
 */
export function calculateSha1Hash(data: string): string {
  return createHash('sha1').update(data, 'utf8').digest('hex')
}
