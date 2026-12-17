import type { Queryable } from '../db/db.ts'
import type { Context } from './context.ts'
import { newId, publicId } from './ids.ts'

export interface EventEnvelope {
  event_id: string
  event_type: string
  occurred_at: string
  merchant_id: string
  payment_id?: string
  payment_attempt_id?: string
  routing_decision_id?: string
  correlation_id: string
  causation_id: string
  trace_id: string
  schema_version: '1.0'
  data?: Record<string, unknown>
}

export interface EventScope {
  merchantId: string
  paymentId: string
  correlationId: string
  /** The command or PSP event that caused the change. */
  causationId: string
  attemptId?: string
  decisionId?: string
}

/** Must be called inside the transaction that makes the state change (BR-PP-015). */
export async function emit(ctx: Context, q: Queryable, type: string, scope: EventScope, data?: Record<string, unknown>) {
  const id = newId()
  const at = ctx.now()
  const envelope: EventEnvelope = {
    event_id: publicId('evt', id),
    event_type: type,
    occurred_at: at.toISOString(),
    merchant_id: scope.merchantId,
    payment_id: publicId('pay', scope.paymentId),
    ...(scope.attemptId && { payment_attempt_id: publicId('pa', scope.attemptId) }),
    ...(scope.decisionId && { routing_decision_id: publicId('rd', scope.decisionId) }),
    correlation_id: scope.correlationId,
    causation_id: scope.causationId,
    trace_id: scope.correlationId,
    schema_version: '1.0',
    ...(data && { data }),
  }
  await q.query(
    `insert into outbox_events (id, merchant_id, payment_id, event_type, payload, created_at, next_publish_at)
     values ($1, $2, $3, $4, $5, $6, $6)`,
    [id, scope.merchantId, scope.paymentId, type, JSON.stringify(envelope), at],
  )
}
