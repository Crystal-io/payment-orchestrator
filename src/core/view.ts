import type { Queryable } from '../db/db.ts'
import { publicId } from './ids.ts'

/** The `Payment` object of docs/07_contracts/api/openapi.yaml. */
export async function paymentView(q: Queryable, paymentId: string) {
  const [p] = await q.query(`select * from payments where id = $1`, [paymentId])
  const [a] = await q.query(
    `select id, psp, routing_decision_id from payment_attempts
     where payment_id = $1 order by attempt_number desc limit 1`,
    [paymentId],
  )
  // A final transaction wins over the pending one.
  const [t] = a
    ? await q.query(
        `select id, authentication_flow, authentication_result from transactions
         where payment_attempt_id = $1 order by (status = 'PENDING'), created_at desc limit 1`,
        [a.id],
      )
    : []
  return {
    payment_id: publicId('pay', p.id),
    status: p.status as string,
    amount: Number(p.amount),
    currency: p.currency as string,
    payment_method: p.payment_method as string,
    processing_mode: p.processing_mode as string,
    order_id: p.order_id as string,
    ...(p.customer_id && { customer_id: p.customer_id as string }),
    ...(p.description && { description: p.description as string }),
    metadata: p.metadata,
    next_action: p.next_action ?? null,
    ...(p.pending_reason && { pending_reason: p.pending_reason as string }),
    ...(p.failure_code && {
      failure: { code: p.failure_code, category: p.failure_category, retryable: p.failure_retryable },
    }),
    ...(a && { payment_attempt_id: publicId('pa', a.id), routing_decision_id: publicId('rd', a.routing_decision_id), psp: a.psp }),
    ...(t && { transaction_id: publicId('txn', t.id) }),
    ...(t && (t.authentication_flow || t.authentication_result) && {
      authentication: {
        required: true,
        ...(t.authentication_flow && { flow: t.authentication_flow as string }),
        ...(t.authentication_result && { result: t.authentication_result as string }),
      },
    }),
    requires_review: p.requires_review as boolean,
    correlation_id: p.correlation_id as string,
    created_at: new Date(p.created_at).toISOString(),
    updated_at: new Date(p.updated_at).toISOString(),
  }
}
