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
  xml = xml.trimStart()
  // Some replies contain unescaped ampersands in display text. Validate the
  // structure with those escaped, then read the original bytes without expansion.
  if (/<!DOCTYPE/i.test(xml) || XMLValidator.validate(xml.replaceAll('&', '&amp;')) !== true)
    throw new Error('Invalid XML')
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
  if (value && /^\d+(?:\.0+)?$/.test(value) && Number.isSafeInteger(Number(value)))
    return Number(value)
  return undefined
}

// A verdict must be a single direct scalar. Reject shadow fields even in
// unrelated subtrees, including the alternate underscore spelling.
export function assertVerdictFields(fields: Fields, keys: string[]) {
  const stack = [fields]
  while (stack.length) {
    const current = stack.pop()!
    for (const [key, value] of Object.entries(current)) {
      if (
        keys.includes(key.replaceAll('_', '-')) &&
        (current !== fields || !keys.includes(key) || typeof value !== 'string')
      )
        throw new Error('Ambiguous verdict')
      if (value && typeof value === 'object') stack.push(value as Fields)
    }
  }
}
