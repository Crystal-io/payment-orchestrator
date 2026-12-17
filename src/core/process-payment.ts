import { pgCode, type Queryable } from '../db/db.ts'
import type { PspAdapter, PspOutcome } from '../psp/types.ts'
import { applyOutcome, SYNC_DELAY_MS } from './apply-outcome.ts'
import type { Context } from './context.ts'
import { canonicalJson, sha256 } from './crypto.ts'
import { ApiError } from './errors.ts'
import { emit, type EventScope } from './events.ts'
import { checkRecord, expiry, findRecord } from './idempotency.ts'
import { newId, publicId } from './ids.ts'
import { checkReturnUrl, type Merchant } from './merchant.ts'
import type { ProcessRequest } from './requests.ts'
import { mayRequire3ds } from './three-ds.ts'
import { paymentView } from './view.ts'

export interface ProcessResult {
  status: number
  body: any
  replayed?: boolean
}

interface Execution {
  psp: PspAdapter
  attemptId: string
  token: string
  amount: number
  currency: string
  returnUrl?: string
  scope: EventScope
}

export interface Command {
  merchant: Merchant
  paymentId: string
  request: ProcessRequest
  correlationId: string
  /** Absent for automatic processing, which is protected by the payment state alone. */
  key?: string
}

/** First transaction (UC-002 §13.1): everything that must exist before the PSP is called. */
async function prepare(ctx: Context, q: Queryable, command: Command, hash: string): Promise<ProcessResult | Execution> {
  const { merchant, paymentId, request, key, correlationId } = command
  const [owned] = await q.query(`select id from payments where id = $1 and merchant_id = $2`, [paymentId, merchant.id])
  if (!owned) throw new ApiError(404, 'PAYMENT_NOT_FOUND', 'Payment not found')

  const stored = async (): Promise<ProcessResult | undefined> => {
    const record = await findRecord(q, merchant.id, 'PAYMENT_PROCESSING', paymentId, key!)
    if (!record) return
    checkRecord(ctx, record, hash)
    if (record.status === 'IN_PROGRESS') {
      throw new ApiError(409, 'PROCESSING_IN_PROGRESS', 'This request is still being processed')
    }
    return { status: record.response_status, body: record.response_body, replayed: true }
  }
  if (key) {
    const previous = await stored()
    if (previous) return previous
  }

  const [payment] = await q.query(`select * from payments where id = $1 for update`, [paymentId])
  const at = ctx.now()
  if (key) {
    const inserted = await q.query(
      `insert into idempotency_records (id, merchant_id, operation_type, scope_payment_id, idempotency_key,
         request_hash, status, payment_id, created_at, expires_at)
       values ($1,$2,'PAYMENT_PROCESSING',$3,$4,$5,'IN_PROGRESS',$3,$6,$7)
       on conflict do nothing returning id`,
      [newId(), merchant.id, paymentId, key, hash, at, expiry(ctx)],
    )
    // Another request with this key committed while we waited for the lock.
    if (!inserted.length) return (await stored())!
  }

  const complete = async (status: number, body: unknown): Promise<ProcessResult> => {
    if (key) {
      await q.query(
        `update idempotency_records set status = 'COMPLETED', response_status = $4, response_body = $5
         where merchant_id = $1 and scope_payment_id = $2 and idempotency_key = $3`,
        [merchant.id, paymentId, key, status, JSON.stringify(body)],
      )
    }
    return { status, body }
  }

  const [active] = await q.query(`select id from payment_attempts where payment_id = $1 and is_active`, [paymentId])
  if (active || payment.status !== 'CREATED') return complete(200, await paymentView(q, paymentId))

  const token: string | null = request.payment_method_details?.token ?? payment.payment_method_token
  if (!token) throw new ApiError(422, 'PAYMENT_METHOD_REQUIRED', 'payment_method_details.token is required')
  checkReturnUrl(merchant, request.return_url)

  // UC-003 AF-008: checked before an Attempt is created, so a rejection here leaves no trace.
  const needsAuthContext = mayRequire3ds(token)
  const returnUrl = request.return_url ?? payment.return_url ?? undefined
  const browserInfo = request.browser_info ?? payment.browser_info
  if (needsAuthContext && (!returnUrl || !browserInfo)) {
    throw new ApiError(422, 'MISSING_AUTHENTICATION_CONTEXT', 'return_url and browser_info are required: this payment method may require 3DS')
  }

  const scope: EventScope = {
    merchantId: merchant.id, paymentId, correlationId: payment.correlation_id, causationId: correlationId,
  }
  // Static priority routing: the merchant's order, filtered by what each PSP can do.
  const candidates = merchant.enabled_psps
    .map((code) => ctx.psps.find((p) => p.code === code))
    .filter((p): p is PspAdapter => !!p && p.supports(token, payment.currency))
  const psp = candidates[0]
  if (!psp) {
    const reason = needsAuthContext ? 'NO_3DS_CAPABLE_ROUTE_AVAILABLE' : 'NO_ROUTE_AVAILABLE'
    await emit(ctx, q, 'payment.processing_failed', scope, { reason })
    // Nobody will retry an automatic payment, so it ends here (UC-002 AF-008).
    if (payment.processing_mode === 'AUTO_PROCESS') {
      await q.query(
        `update payments set status = 'FAILED', failure_code = $2, failure_category = 'CONFIGURATION',
           failure_retryable = false, updated_at = $3 where id = $1`,
        [paymentId, reason, at],
      )
      await emit(ctx, q, 'payment.failed', scope, { payment: await paymentView(q, paymentId) })
    }
    return complete(422, new ApiError(422, reason, 'No PSP can process this payment').body(correlationId))
  }

  const [{ next }] = await q.query(
    `select coalesce(max(attempt_number), 0) + 1 as next from payment_attempts where payment_id = $1`, [paymentId])
  const decisionId = newId()
  const attemptId = newId()
  await q.query(
    `insert into routing_decisions (id, payment_id, attempt_number, selected_psp, candidate_psps, fallback_order,
       strategy_type, decision_reason, input_parameters, created_at)
     values ($1,$2,$3,$4,$5,$6,'PRIORITY',$7,$8,$9)`,
    [decisionId, paymentId, next, psp.code, candidates.map((c) => c.code), candidates.slice(1).map((c) => c.code),
      `${psp.code} is first in the merchant's priority list among eligible PSPs`,
      JSON.stringify({ amount: Number(payment.amount), currency: payment.currency, token }), at],
  )
  await q.query(
    `insert into payment_attempts (id, payment_id, routing_decision_id, attempt_number, psp, amount, currency,
       psp_idempotency_key, created_at, updated_at, next_sync_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10)`,
    [attemptId, paymentId, decisionId, next, psp.code, payment.amount, payment.currency,
      `pop_attempt_${publicId('pa', attemptId)}`, at, new Date(at.getTime() + SYNC_DELAY_MS)],
  )
  await q.query(
    `update payments set status = 'PROCESSING', payment_method_token = $2, return_url = coalesce($3, return_url),
       browser_info = coalesce($4, browser_info), customer_ip = coalesce($5, customer_ip),
       metadata = metadata || $6::jsonb, updated_at = $7 where id = $1`,
    [paymentId, token, request.return_url ?? null,
      request.browser_info ? JSON.stringify(request.browser_info) : null, request.customer_ip ?? null,
      JSON.stringify(request.metadata ?? {}), at],
  )
  if (key) {
    await q.query(
      `update idempotency_records set payment_attempt_id = $4, routing_decision_id = $5
       where merchant_id = $1 and scope_payment_id = $2 and idempotency_key = $3`,
      [merchant.id, paymentId, key, attemptId, decisionId],
    )
  }
  const attemptScope = { ...scope, attemptId, decisionId }
  await emit(ctx, q, 'payment.processing_started', attemptScope)
  await emit(ctx, q, 'routing_decision.created', attemptScope)
  await emit(ctx, q, 'payment_attempt.created', attemptScope)
  return { psp, attemptId, token, amount: Number(payment.amount), currency: payment.currency, returnUrl, scope: attemptScope }
}

/** UC-002. */
export async function processPayment(ctx: Context, command: Command): Promise<ProcessResult> {
  const hash = await sha256(canonicalJson(command.request))
  let prepared: ProcessResult | Execution
  try {
    prepared = await ctx.db.tx((q) => prepare(ctx, q, command, hash))
  } catch (error) {
    if (pgCode(error) === '55P03') throw new ApiError(409, 'PAYMENT_LOCKED', 'Payment is locked by another operation')
    throw error
  }
  if ('status' in prepared) return prepared
  const { psp, attemptId, token, amount, currency, returnUrl, scope } = prepared

  await ctx.db.tx(async (q) => {
    await q.query(`update payment_attempts set status = 'PROCESSING', updated_at = $2 where id = $1`, [attemptId, ctx.now()])
    await emit(ctx, q, 'payment_attempt.processing_started', scope)
  })

  // The PSP call is outside any database transaction.
  let outcome: PspOutcome
  try {
    outcome = await psp.authorize({
      attemptId: publicId('pa', attemptId), idempotencyKey: `pop_attempt_${publicId('pa', attemptId)}`,
      token, amount, currency, returnUrl,
    })
  } catch {
    outcome = { kind: 'unknown' }
  }

  return ctx.db.tx(async (q) => {
    await applyOutcome(ctx, q, attemptId, outcome, 'PSP_RESPONSE', command.correlationId)
    const body = await paymentView(q, command.paymentId)
    await completeForAttempt(q, attemptId, body)
    return { status: 200, body }
  })
}

export async function completeForAttempt(q: Queryable, attemptId: string, body: unknown) {
  await q.query(
    `update idempotency_records set status = 'COMPLETED', response_status = 200, response_body = $2
     where payment_attempt_id = $1 and status = 'IN_PROGRESS'`,
    [attemptId, JSON.stringify(body)],
  )
}
