import { pgCode } from '../db/db.ts'
import type { Context } from './context.ts'
import { canonicalJson, sha256 } from './crypto.ts'
import { ApiError } from './errors.ts'
import { emit } from './events.ts'
import { checkRecord, expiry, findRecord } from './idempotency.ts'
import { newId } from './ids.ts'
import { checkReturnUrl, type Merchant } from './merchant.ts'
import type { CreateRequest } from './requests.ts'
import { paymentView } from './view.ts'

export interface CreateResult {
  status: 200 | 201
  body: any
  replayed?: boolean
}

function validate(merchant: Merchant, request: CreateRequest) {
  if (!merchant.supported_currencies.includes(request.currency)) {
    throw new ApiError(422, 'UNSUPPORTED_CURRENCY', 'Currency is not enabled for this merchant')
  }
  if (!merchant.supported_payment_methods.includes(request.payment_method)) {
    throw new ApiError(422, 'UNSUPPORTED_PAYMENT_METHOD', 'Payment method is not enabled for this merchant')
  }
  if (request.amount < Number(merchant.min_amount) || request.amount > Number(merchant.max_amount)) {
    throw new ApiError(422, 'INVALID_AMOUNT', 'Amount is outside the limits of this merchant')
  }
  checkReturnUrl(merchant, request.return_url)
}

/** UC-001. */
export async function createPayment(
  ctx: Context,
  merchant: Merchant,
  request: CreateRequest,
  key: string,
  correlationId: string,
): Promise<CreateResult> {
  const hash = await sha256(canonicalJson(request))
  const replay = async (): Promise<CreateResult | undefined> => {
    const record = await findRecord(ctx.db, merchant.id, 'PAYMENT_CREATION', null, key)
    if (!record) return
    checkRecord(ctx, record, hash)
    return { status: 200, body: record.response_body, replayed: true }
  }
  const existing = await replay()
  if (existing) return existing
  validate(merchant, request)

  const id = newId()
  const mode = request.processing_mode ?? merchant.default_processing_mode
  // Nobody can supply it later: processing starts on its own.
  if (mode === 'AUTO_PROCESS' && !request.payment_method_details) {
    throw new ApiError(422, 'PAYMENT_METHOD_REQUIRED', 'payment_method_details.token is required for AUTO_PROCESS')
  }
  try {
    const body = await ctx.db.tx(async (q) => {
      const at = ctx.now()
      await q.query(
        `insert into payments (id, merchant_id, amount, currency, payment_method, payment_method_token, processing_mode,
           order_id, customer_id, description, return_url, browser_info, customer_ip, metadata, config_snapshot,
           correlation_id, created_at, updated_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$17)`,
        [id, merchant.id, request.amount, request.currency, request.payment_method,
          request.payment_method_details?.token ?? null, mode, request.order_id, request.customer_id ?? null,
          request.description ?? null, request.return_url ?? null,
          request.browser_info ? JSON.stringify(request.browser_info) : null, request.customer_ip ?? null,
          JSON.stringify(request.metadata ?? {}), JSON.stringify({ config_version: merchant.config_version }),
          correlationId, at],
      )
      const view = await paymentView(q, id)
      await q.query(
        `insert into idempotency_records (id, merchant_id, operation_type, idempotency_key, request_hash, status,
           response_status, response_body, payment_id, created_at, expires_at)
         values ($1,$2,'PAYMENT_CREATION',$3,$4,'COMPLETED',201,$5,$6,$7,$8)`,
        [newId(), merchant.id, key, hash, JSON.stringify(view), id, at, expiry(ctx)],
      )
      const scope = { merchantId: merchant.id, paymentId: id, correlationId, causationId: correlationId }
      await emit(ctx, q, 'payment.created', scope, {
        amount: request.amount, currency: request.currency, payment_method: request.payment_method,
        processing_mode: mode, idempotency_key: key,
      })
      if (mode === 'AUTO_PROCESS') await emit(ctx, q, 'payment.processing_requested', scope)
      return view
    })
    return { status: 201, body }
  } catch (error) {
    // A concurrent request with the same key committed first.
    if (pgCode(error) === '23505') {
      const winner = await replay()
      if (winner) return winner
    }
    throw error
  }
}
