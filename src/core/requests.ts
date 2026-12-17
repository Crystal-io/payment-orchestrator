import { z } from 'zod'
import { ApiError } from './errors.ts'

const browserInfo = z.strictObject({
  accept_header: z.string(),
  color_depth: z.int(),
  java_enabled: z.boolean(),
  javascript_enabled: z.boolean(),
  language: z.string(),
  screen_height: z.int(),
  screen_width: z.int(),
  time_zone_offset: z.int(),
  user_agent: z.string(),
})
const metadata = z.record(z.string(), z.string().max(500)).refine((m) => Object.keys(m).length <= 20, 'at most 20 keys')
const details = z.strictObject({ token: z.string().regex(/^pm_test_[a-z0-9_]+$/) })
const context = {
  payment_method_details: details.optional(),
  return_url: z.url().optional(),
  browser_info: browserInfo.optional(),
  customer_ip: z.union([z.ipv4(), z.ipv6()]).optional(),
  metadata: metadata.optional(),
}

export const createRequest = z.strictObject({
  amount: z.int(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  payment_method: z.string().min(1),
  order_id: z.string().min(1).max(128),
  customer_id: z.string().max(128).optional(),
  description: z.string().max(500).optional(),
  processing_mode: z.enum(['AUTO_PROCESS', 'CREATE_ONLY', 'MANUAL_CONFIRM']).optional(),
  ...context,
})
export const processRequest = z.strictObject({ ...context, customer_email: z.email().optional() })

export type CreateRequest = z.infer<typeof createRequest>
export type ProcessRequest = z.infer<typeof processRequest>

export function parseBody<T>(schema: z.ZodType<T>, raw: string, emptyAllowed = false): T {
  let json: unknown
  try {
    json = raw.trim() === '' && emptyAllowed ? {} : JSON.parse(raw)
  } catch {
    throw new ApiError(400, 'INVALID_REQUEST', 'Body is not valid JSON')
  }
  const result = schema.safeParse(json)
  if (!result.success) {
    throw new ApiError(400, 'INVALID_REQUEST', 'Request does not match the schema',
      result.error.issues.map((i) => ({ field: i.path.join('.') || '(body)', issue: i.message })))
  }
  return result.data
}

export function requireKey(key: string | undefined): string {
  if (!key) throw new ApiError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required')
  if (key.length > 255) throw new ApiError(400, 'INVALID_REQUEST', 'Idempotency-Key is too long')
  return key
}
