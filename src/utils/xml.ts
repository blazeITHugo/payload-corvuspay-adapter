import { XMLParser, XMLValidator } from 'fast-xml-parser'

const parser = new XMLParser({
  ignoreAttributes: true,
  parseTagValue: false,
  processEntities: false,
  trimValues: true,
})

export type Fields = Record<string, unknown>

/** Only a single, well-formed envelope can establish a gateway verdict. */
export function envelope(xml: string) {
  if (/<!DOCTYPE/i.test(xml) || XMLValidator.validate(xml) !== true) throw new Error('Invalid XML')
  const parsed = parser.parse(xml) as Fields
  const keys = Object.keys(parsed).filter((key) => key !== '?xml')
  const name = keys[0]
  const fields = parsed[name]
  if (keys.length !== 1 || !fields || typeof fields !== 'object' || Array.isArray(fields))
    throw new Error('Invalid envelope')
  return { name, fields: fields as Fields }
}

export function readString(fields: Fields, key: string) {
  const value = fields[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

export function readNumber(fields: Fields, key: string) {
  const value = readString(fields, key)
  if (value && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value)
  return undefined
}
