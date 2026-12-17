export const newId = (): string => crypto.randomUUID()

type Prefix = 'pay' | 'pa' | 'rd' | 'txn' | 'evt' | 'auths'

export const publicId = (prefix: Prefix, uuid: string): string => `${prefix}_${uuid.replaceAll('-', '')}`

export function parseId(prefix: Prefix, value: string): string | null {
  const match = new RegExp(`^${prefix}_([0-9a-f]{32})$`).exec(value)
  if (!match) return null
  const h = match[1]!
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}
