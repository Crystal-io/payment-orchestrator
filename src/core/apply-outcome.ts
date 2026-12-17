import type { Queryable } from '../db/db.ts'
import type { PspOutcome } from '../psp/types.ts'
import type { Context } from './context.ts'
import { emit, type EventScope } from './events.ts'
import { newId } from './ids.ts'
import { paymentView } from './view.ts'

export type Source = 'PSP_RESPONSE' | 'PSP_WEBHOOK' | 'STATUS_SYNC' | 'PLATFORM'

type AttemptStatus = 'CREATED' | 'PROCESSING' | 'PENDING' | 'REQUIRES_ACTION' | 'PENDING_UNKNOWN' | 'SUCCEEDED' | 'FAILED'

const TARGET: Record<PspOutcome['kind'], AttemptStatus> = {
  succeeded: 'SUCCEEDED', declined: 'FAILED', unavailable: 'FAILED', config_error: 'FAILED',
  pending: 'PENDING', unknown: 'PENDING_UNKNOWN',
}

// docs/03_core_domain/status_model.md, section 2
const ALLOWED: Record<AttemptStatus, AttemptStatus[]> = {
  CREATED: ['PROCESSING', 'FAILED'],
  PROCESSING: ['PENDING', 'REQUIRES_ACTION', 'PENDING_UNKNOWN', 'SUCCEEDED', 'FAILED'],
  PENDING: ['REQUIRES_ACTION', 'PENDING_UNKNOWN', 'SUCCEEDED', 'FAILED'],
  REQUIRES_ACTION: ['PENDING', 'PENDING_UNKNOWN', 'SUCCEEDED', 'FAILED'],
  PENDING_UNKNOWN: ['PENDING', 'REQUIRES_ACTION', 'SUCCEEDED', 'FAILED'],
  SUCCEEDED: [],
  FAILED: [],
}

const DECLINES: Record<string, string> = {
  insufficient_funds: 'INSUFFICIENT_FUNDS', expired_card: 'EXPIRED_CARD', stolen_card: 'STOLEN_CARD',
  lost_card: 'STOLEN_CARD', do_not_honor: 'DO_NOT_HONOR',
}

function failureOf(outcome: PspOutcome) {
  if (outcome.kind === 'declined') {
    return { code: DECLINES[outcome.declineCode] ?? 'CARD_DECLINED', category: 'CUSTOMER_PAYMENT_METHOD', retryable: false }
  }
  if (outcome.kind === 'unavailable') return { code: 'PSP_UNAVAILABLE', category: 'TECHNICAL', retryable: true }
  if (outcome.kind === 'config_error') return { code: 'PSP_CONFIGURATION_ERROR', category: 'CONFIGURATION', retryable: true }
  return null
}

export const SYNC_DELAY_MS = 60_000

/**
 * The only place where a PSP result changes state: used by the synchronous response,
 * the webhook and the stuck-attempt sweep. The caller holds the transaction.
 * Returns false when the result is stale or changes nothing.
 */
export async function applyOutcome(
  ctx: Context,
  q: Queryable,
  attemptId: string,
  outcome: PspOutcome,
  source: Source,
  causationId: string,
): Promise<boolean> {
  const [{ payment_id }] = await q.query(`select payment_id from payment_attempts where id = $1`, [attemptId])
  // Always payment first, then attempt: the same lock order everywhere.
  const [payment] = await q.query(`select * from payments where id = $1 for update`, [payment_id])
  const [attempt] = await q.query(`select * from payment_attempts where id = $1 for update`, [attemptId])
  const at = ctx.now()

  if (outcome.reference && !attempt.psp_reference) {
    await q.query(`update payment_attempts set psp_reference = $2 where id = $1`, [attemptId, outcome.reference])
  }
  const target = TARGET[outcome.kind]
  if (!ALLOWED[attempt.status as AttemptStatus].includes(target)) return false

  const failure = failureOf(outcome)
  const final = target === 'SUCCEEDED' || target === 'FAILED'
  const txStatus = target === 'SUCCEEDED' ? 'SUCCESS' : target === 'FAILED' ? 'FAILED' : 'PENDING'
  const reason = failure?.code ?? (outcome.kind === 'unknown' ? 'PSP_RESPONSE_TIMEOUT' : null)
  const nextSync = final ? null : new Date(at.getTime() + SYNC_DELAY_MS)
  const scope: EventScope = {
    merchantId: payment.merchant_id, paymentId: payment.id, correlationId: payment.correlation_id,
    causationId, attemptId, decisionId: attempt.routing_decision_id,
  }

  // One transaction per attempt and status, whichever source reports it first (BR-3DS-014).
  const created = await q.query(
    `insert into transactions (id, payment_id, payment_attempt_id, type, status, source, amount, currency, psp,
       psp_reference, reason, dedupe_key, created_at)
     values ($1,$2,$3,'SALE',$4,$5,$6,$7,$8,$9,$10,$11,$12) on conflict (dedupe_key) do nothing returning id`,
    [newId(), payment.id, attemptId, txStatus, source, attempt.amount, attempt.currency, attempt.psp,
      outcome.reference ?? attempt.psp_reference, reason, `${attemptId}:SALE:${txStatus}`, at],
  )
  await q.query(
    `update payment_attempts set status = $2, failure_code = $3, next_sync_at = $4, updated_at = $5 where id = $1`,
    [attemptId, target, failure?.code ?? null, nextSync, at],
  )

  const paymentStatus = final ? target : 'PROCESSING'
  const pendingReason = final ? null : outcome.kind === 'unknown' ? 'PSP_RESPONSE_TIMEOUT' : 'PSP_ASYNC_PROCESSING'
  await q.query(
    `update payments set status = $2, pending_reason = $3, failure_code = $4, failure_category = $5,
       failure_retryable = $6, next_action = null, updated_at = $7 where id = $1`,
    [payment.id, paymentStatus, pendingReason, failure?.code ?? null, failure?.category ?? null,
      failure?.retryable ?? null, at],
  )

  if (created.length) await emit(ctx, q, 'transaction.created', scope)
  if (target === 'PENDING') await emit(ctx, q, 'payment_attempt.pending', scope)
  if (target === 'PENDING_UNKNOWN') await emit(ctx, q, 'payment.processing_unknown', scope)
  if (final) {
    const verb = target === 'SUCCEEDED' ? 'succeeded' : 'failed'
    await emit(ctx, q, `payment_attempt.${verb}`, scope)
    await emit(ctx, q, `payment.${verb}`, scope, { payment: await paymentView(q, payment.id) })
  }
  return true
}
