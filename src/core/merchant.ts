import type { Context } from './context.ts'
import { sha256 } from './crypto.ts'
import { ApiError } from './errors.ts'

export type ProcessingMode = 'AUTO_PROCESS' | 'CREATE_ONLY' | 'MANUAL_CONFIRM'

export interface Merchant {
  id: string
  status: string
  enabled_psps: string[]
  supported_currencies: string[]
  supported_payment_methods: string[]
  min_amount: string | number
  max_amount: string | number
  default_processing_mode: ProcessingMode
  allowed_return_url_hosts: string[]
  rate_limit_per_second: number
  config_version: number
}

export async function authenticate(ctx: Context, authorization: string | undefined): Promise<Merchant> {
  const key = /^Bearer (.+)$/.exec(authorization ?? '')?.[1]
  const [merchant] = key
    ? await ctx.db.query<Merchant>(`select * from merchants where api_key_hash = $1`, [await sha256(key)])
    : []
  if (!merchant) throw new ApiError(401, 'UNAUTHORIZED', 'Invalid API key')
  return merchant
}

export function requireActive(merchant: Merchant) {
  if (merchant.status !== 'ACTIVE') throw new ApiError(403, 'MERCHANT_NOT_ACTIVE', 'Merchant is not active')
}

export async function rateLimit(ctx: Context, merchant: Merchant) {
  const second = Math.floor(ctx.now().getTime() / 1000)
  const [row] = await ctx.db.query(
    `insert into rate_limit_windows (merchant_id, window_second) values ($1, $2)
     on conflict (merchant_id, window_second) do update set request_count = rate_limit_windows.request_count + 1
     returning request_count`,
    [merchant.id, second],
  )
  if (row.request_count > merchant.rate_limit_per_second) {
    throw new ApiError(429, 'RATE_LIMITED', 'Too many requests', undefined, { 'Retry-After': '1' })
  }
}

export function checkReturnUrl(merchant: Merchant, returnUrl: string | undefined) {
  if (returnUrl === undefined) return
  const url = new URL(returnUrl)
  const allowed = ['http:', 'https:'].includes(url.protocol) && merchant.allowed_return_url_hosts.includes(url.hostname)
  if (!allowed) throw new ApiError(422, 'INVALID_RETURN_URL', 'Return URL host is not allowed for this merchant')
}
