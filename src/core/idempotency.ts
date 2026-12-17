import type { Queryable } from '../db/db.ts'
import type { Context } from './context.ts'
import { ApiError } from './errors.ts'

export const RETENTION_DAYS = 7

export interface StoredRecord {
  status: 'IN_PROGRESS' | 'COMPLETED' | 'FAILED_RETRYABLE'
  request_hash: string
  response_status: number
  response_body: any
  expires_at: string | Date
}

export async function findRecord(
  q: Queryable,
  merchantId: string,
  operation: 'PAYMENT_CREATION' | 'PAYMENT_PROCESSING',
  paymentId: string | null,
  key: string,
): Promise<StoredRecord | undefined> {
  const [record] = await q.query<StoredRecord>(
    `select * from idempotency_records
     where merchant_id = $1 and operation_type = $2 and scope_payment_id is not distinct from $3 and idempotency_key = $4`,
    [merchantId, operation, paymentId, key],
  )
  return record
}

export function checkRecord(ctx: Context, record: StoredRecord, requestHash: string) {
  if (new Date(record.expires_at) <= ctx.now()) {
    throw new ApiError(409, 'IDEMPOTENCY_KEY_EXPIRED', 'This Idempotency-Key has expired and cannot be reused')
  }
  if (record.request_hash !== requestHash) {
    throw new ApiError(409, 'IDEMPOTENCY_PAYLOAD_MISMATCH', 'This Idempotency-Key was used with a different payload')
  }
}

export const expiry = (ctx: Context) => new Date(ctx.now().getTime() + RETENTION_DAYS * 86_400_000)
