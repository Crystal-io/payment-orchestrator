import type { Queryable } from '../db/db.ts'
import type { AuthenticationResult, PspOutcome } from '../psp/types.ts'
import type { Context } from './context.ts'
import { emit, type EventScope } from './events.ts'
import { newId, publicId } from './ids.ts'
import { paymentView } from './view.ts'

export type Source = 'PSP_RESPONSE' | 'PSP_WEBHOOK' | 'STATUS_SYNC' | 'PLATFORM'

type AttemptStatus = 'CREATED' | 'PROCESSING' | 'PENDING' | 'REQUIRES_ACTION' | 'PENDING_UNKNOWN' | 'SUCCEEDED' | 'FAILED'

const TARGET: Record<PspOutcome['kind'], AttemptStatus> = {
  succeeded: 'SUCCEEDED', declined: 'FAILED', unavailable: 'FAILED', config_error: 'FAILED',
  pending: 'PENDING', unknown: 'PENDING_UNKNOWN', requires_action: 'REQUIRES_ACTION',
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

// docs/08_integrations/psp_status_mapping.md §4, plus the two 3DS-specific reasons of §1.
const DECLINE_MAP: Record<string, { code: string; category: string }> = {
  insufficient_funds: { code: 'INSUFFICIENT_FUNDS', category: 'CUSTOMER_PAYMENT_METHOD' },
  expired_card: { code: 'EXPIRED_CARD', category: 'CUSTOMER_PAYMENT_METHOD' },
  stolen_card: { code: 'STOLEN_CARD', category: 'CUSTOMER_PAYMENT_METHOD' },
  lost_card: { code: 'STOLEN_CARD', category: 'CUSTOMER_PAYMENT_METHOD' },
  do_not_honor: { code: 'DO_NOT_HONOR', category: 'CUSTOMER_PAYMENT_METHOD' },
  authentication_failed: { code: 'AUTHENTICATION_FAILED', category: 'CUSTOMER_AUTHENTICATION' },
  // Stripe's own code for a failed 3DS challenge (verified against the live API, December 2026).
  payment_intent_authentication_failure: { code: 'AUTHENTICATION_FAILED', category: 'CUSTOMER_AUTHENTICATION' },
  authentication_expired: { code: 'AUTHENTICATION_EXPIRED', category: 'CUSTOMER_AUTHENTICATION' },
}
const DEFAULT_DECLINE = { code: 'CARD_DECLINED', category: 'CUSTOMER_PAYMENT_METHOD' }

function failureOf(outcome: PspOutcome) {
  if (outcome.kind === 'declined') return { ...(DECLINE_MAP[outcome.declineCode] ?? DEFAULT_DECLINE), retryable: false }
  if (outcome.kind === 'unavailable') return { code: 'PSP_UNAVAILABLE', category: 'TECHNICAL', retryable: true }
  if (outcome.kind === 'config_error') return { code: 'PSP_CONFIGURATION_ERROR', category: 'CONFIGURATION', retryable: true }
  return null
}

export const SYNC_DELAY_MS = 60_000
/** BR-3DS-015 / NFR-3DS-015. */
export const AUTHENTICATION_TTL_MS = 15 * 60_000

/**
 * The only place where a PSP result changes state: used by the synchronous response, the webhook,
 * and status sync. The caller holds the transaction. Returns false when the result is stale or
 * changes nothing (a duplicate or out-of-order event, BR-3DS-014).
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
  const leavingChallenge = attempt.status === 'REQUIRES_ACTION' && target !== 'REQUIRES_ACTION'
  if (!ALLOWED[attempt.status as AttemptStatus].includes(target)) return false

  const failure = failureOf(outcome)
  const final = target === 'SUCCEEDED' || target === 'FAILED'
  const txType = target === 'REQUIRES_ACTION' ? 'AUTHENTICATION' : 'SALE'
  const txStatus = target === 'SUCCEEDED' ? 'SUCCESS' : target === 'FAILED' ? 'FAILED' : 'PENDING'
  const reason = failure?.code ?? (outcome.kind === 'unknown' ? 'PSP_RESPONSE_TIMEOUT' : null)
  const nextSync = final ? null : new Date(at.getTime() + SYNC_DELAY_MS)
  const scope: EventScope = {
    merchantId: payment.merchant_id, paymentId: payment.id, correlationId: payment.correlation_id,
    causationId, attemptId, decisionId: attempt.routing_decision_id,
  }

  // When a challenge finishes, the completing transaction carries the flow it belongs to,
  // read back from the pending AUTHENTICATION transaction recorded when the challenge started.
  let authFlow = outcome.kind === 'requires_action' ? outcome.authenticationFlow
    : outcome.kind === 'succeeded' || outcome.kind === 'declined' ? outcome.authenticationFlow : undefined
  let authResult: AuthenticationResult | undefined =
    outcome.kind === 'succeeded' || outcome.kind === 'declined' ? outcome.authenticationResult : undefined
  let session: { id: string } | undefined
  if (leavingChallenge) {
    ;[session] = await q.query(`select id from authentication_sessions where payment_attempt_id = $1`, [attemptId])
    if (authFlow === undefined) {
      const [opened] = await q.query(
        `select authentication_flow from transactions where payment_attempt_id = $1 and type = 'AUTHENTICATION'
         order by created_at desc limit 1`,
        [attemptId],
      )
      authFlow = opened?.authentication_flow ?? 'CHALLENGE'
    }
    authResult ??= target === 'SUCCEEDED' ? 'AUTHENTICATED' : failure?.code === 'AUTHENTICATION_FAILED' ? 'AUTHENTICATION_FAILED' : undefined
  }

  // One transaction per attempt and type/status, whichever source reports it first (BR-3DS-014).
  const created = await q.query(
    `insert into transactions (id, payment_id, payment_attempt_id, type, status, source, amount, currency, psp,
       psp_reference, reason, authentication_flow, authentication_result, dedupe_key, created_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) on conflict (dedupe_key) do nothing returning id`,
    [newId(), payment.id, attemptId, txType, txStatus, source, attempt.amount, attempt.currency, attempt.psp,
      outcome.reference ?? attempt.psp_reference, reason, authFlow ?? null, authResult ?? null,
      `${attemptId}:${txType}:${txStatus}`, at],
  )
  await q.query(
    `update payment_attempts set status = $2, failure_code = $3, next_sync_at = $4, updated_at = $5 where id = $1`,
    [attemptId, target, failure?.code ?? null, nextSync, at],
  )

  const nextAction = target === 'REQUIRES_ACTION' && outcome.kind === 'requires_action'
    ? { type: outcome.nextAction.type, ...(outcome.nextAction.url && { url: outcome.nextAction.url }),
        ...(outcome.nextAction.method && { method: outcome.nextAction.method }),
        ...(outcome.nextAction.sdkPayload && { sdk_payload: outcome.nextAction.sdkPayload }),
        expires_at: new Date(at.getTime() + AUTHENTICATION_TTL_MS).toISOString() }
    : null
  const paymentStatus = final ? target : target === 'REQUIRES_ACTION' ? 'REQUIRES_ACTION' : 'PROCESSING'
  const pendingReason = !final && target !== 'REQUIRES_ACTION'
    ? outcome.kind === 'unknown' ? 'PSP_RESPONSE_TIMEOUT'
      : leavingChallenge ? 'AWAITING_PSP_AUTHENTICATION_RESULT' : 'PSP_ASYNC_PROCESSING'
    : null
  await q.query(
    `update payments set status = $2, pending_reason = $3, failure_code = $4, failure_category = $5,
       failure_retryable = $6, next_action = $7, updated_at = $8 where id = $1`,
    [payment.id, paymentStatus, pendingReason, failure?.code ?? null, failure?.category ?? null,
      failure?.retryable ?? null, nextAction ? JSON.stringify(nextAction) : null, at],
  )

  if (target === 'REQUIRES_ACTION' && outcome.kind === 'requires_action') {
    await q.query(
      `insert into authentication_sessions (id, payment_id, payment_attempt_id, status, psp_reference, next_action,
         return_url, expires_at, created_at, updated_at)
       values ($1,$2,$3,'ACTIVE',$4,$5,$6,$7,$8,$8)
       on conflict (payment_attempt_id) do update set next_action = excluded.next_action, updated_at = excluded.updated_at`,
      [newId(), payment.id, attemptId, outcome.reference, JSON.stringify(nextAction), payment.return_url ?? '',
        new Date(at.getTime() + AUTHENTICATION_TTL_MS), at],
    )
  } else if (leavingChallenge && session) {
    const sessionStatus = failure?.code === 'AUTHENTICATION_EXPIRED' ? 'EXPIRED' : failure?.code === 'AUTHENTICATION_FAILED' ? 'FAILED' : 'COMPLETED'
    await q.query(`update authentication_sessions set status = $2, updated_at = $3 where id = $1`, [session.id, sessionStatus, at])
  }

  if (created.length) await emit(ctx, q, 'transaction.created', scope)
  if (target === 'PENDING') await emit(ctx, q, 'payment_attempt.pending', scope)
  if (target === 'PENDING_UNKNOWN') await emit(ctx, q, 'payment.processing_unknown', scope)
  if (target === 'REQUIRES_ACTION' && outcome.kind === 'requires_action') {
    await emit(ctx, q, 'authentication_session.created', scope)
    await emit(ctx, q, 'payment_attempt.requires_action', scope)
    await emit(ctx, q, 'payment.requires_action', scope, { payment: await paymentView(q, payment.id) })
  }
  if (leavingChallenge && session) {
    const verb = failure?.code === 'AUTHENTICATION_EXPIRED' ? 'expired' : failure?.code === 'AUTHENTICATION_FAILED' ? 'failed' : 'completed'
    await emit(ctx, q, `authentication_session.${verb}`, scope)
  }
  if (final) {
    const verb = target === 'SUCCEEDED' ? 'succeeded' : 'failed'
    await emit(ctx, q, `payment_attempt.${verb}`, scope)
    await emit(ctx, q, `payment.${verb}`, scope, { payment: await paymentView(q, payment.id) })
  }
  return true
}
