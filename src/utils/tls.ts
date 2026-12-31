import { createSecureContext } from 'node:tls'
import { Agent } from 'undici'

/**
 * Build an undici Agent configured with CorvusPay's merchant-issued PFX
 * client certificate. CorvusPay Management API (/status, /complete, /cancel,
 * /refund, etc. — Integration Manual §2.1) requires mTLS: every HTTPS
 * request must present a client cert issued by Corvus Pay d.o.o.
 *
 * The agent is meant to be built ONCE at adapter-factory time and threaded
 * into each `getPaymentStatus()` call via the fetch `dispatcher` option,
 * so TLS sessions can be reused across requests.
 */
export function createCorvusPayDispatcher(
  certificateBase64: string,
  certificatePassword: string,
): Agent {
  const connect = { pfx: Buffer.from(certificateBase64, 'base64'), passphrase: certificatePassword }
  // Agent otherwise defers PFX parsing until the first request.
  createSecureContext(connect)
  return new Agent({ connect })
}
