import type { PayloadRequest, TextField } from 'payload'
import { PaymentError } from 'payload-payment-shared'

const stock = [
  'title',
  'firstName',
  'lastName',
  'company',
  'addressLine1',
  'addressLine2',
  'city',
  'state',
  'postalCode',
  'country',
  'phone',
].map((name): TextField => ({ type: 'text', name }))

/** Address fields copied into the signed gateway form. */
export const prefillKeys = ['firstName', 'lastName', 'addressLine1', 'city', 'postalCode', 'phone']

/** Snapshot only scalar address fields accepted by the configured order schema. */
export async function shippingAddress(
  req: PayloadRequest,
  orders: string,
  input: unknown,
  order = {},
) {
  const invalid = () =>
    new PaymentError('Invalid shipping address', {
      code: 'INVALID_SHIPPING_ADDRESS',
      status: 400,
    })
  if (input != null && (typeof input !== 'object' || Array.isArray(input))) throw invalid()
  const schema = req.payload.collections?.[orders]?.config.flattenedFields
  const group = schema?.find((field) => field.name === 'shippingAddress')
  const fields = group?.type === 'group' ? group.flattenedFields : stock
  const raw = (input ?? {}) as Record<string, unknown>
  const address: Record<string, string> = {}
  for (const field of fields) {
    if (field.type !== 'text' || field.hasMany) continue
    const value = raw[field.name]
    if (value == null) {
      if (field.required) throw invalid()
      continue
    }
    if (typeof value !== 'string' || value.includes('\0')) throw invalid()
    const text = value.trim()
    const max = field.maxLength ?? req.payload.config.defaultMaxTextLength ?? 40000
    if (text.length > max || text.length < (field.minLength ?? 0) || (field.required && !text))
      throw invalid()
    address[field.name] = text
  }
  for (const field of fields) {
    if (field.type !== 'text' || field.hasMany || !field.validate) continue
    const result = await field.validate(address[field.name], {
      ...field,
      req,
      collectionSlug: orders,
      operation: 'create',
      event: 'submit',
      path: ['shippingAddress', field.name],
      data: { ...order, shippingAddress: address },
      siblingData: address,
      preferences: { fields: {} },
      blockData: {},
      overrideAccess: true,
    })
    if (result !== true) throw invalid()
  }
  return input == null ? undefined : address
}
