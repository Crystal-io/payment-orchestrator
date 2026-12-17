import { applyOutcome } from '../core/apply-outcome.ts'
import type { Context } from '../core/context.ts'
import { completeForAttempt } from '../core/process-payment.ts'
import { paymentView } from '../core/view.ts'

const RESCHEDULE_MS = 60_000
/** No point asking forever: beyond this, only an incoming webhook can still resolve it. */
const GIVE_UP_AFTER_MS = 24 * 60 * 60_000

/**
 * NFR-PP-014 / NFR-3DS-017 / BR-3DS-016: asks the PSP directly when a webhook has not settled an
 * attempt, instead of only waiting. Also closes the gap left by a crash around the PSP call,
 * where there is no reference yet to ask about.
 */
export async function syncAttempts(ctx: Context): Promise<number> {
  const due = await ctx.db.query(
    `select * from payment_attempts where is_active and next_sync_at <= $1`, [ctx.now()])
  let resolved = 0
  for (const attempt of due) {
    const adapter = ctx.psps.find((p) => p.code === attempt.psp)
    const check = attempt.psp_reference && adapter?.checkStatus ? await adapter.checkStatus(attempt.psp_reference) : { final: false as const }

    if (check.final) {
      resolved += await ctx.db.tx(async (q) => {
        const applied = await applyOutcome(ctx, q, attempt.id, check.outcome, 'STATUS_SYNC', 'status_sync')
        if (applied) await completeForAttempt(q, attempt.id, await paymentView(q, attempt.payment_id))
        return applied ? 1 : 0
      })
      continue
    }

    const age = ctx.now().getTime() - new Date(attempt.created_at).getTime()
    if (!attempt.psp_reference && ['CREATED', 'PROCESSING'].includes(attempt.status) && age > RESCHEDULE_MS) {
      // No reference was ever assigned: the platform crashed before, or just after, calling the PSP.
      const kind = attempt.status === 'CREATED' ? 'unavailable' : 'unknown'
      resolved += await ctx.db.tx(async (q) => {
        await applyOutcome(ctx, q, attempt.id, { kind }, 'PLATFORM', 'status_sync')
        await completeForAttempt(q, attempt.id, await paymentView(q, attempt.payment_id))
        return 1
      })
      continue
    }

    if (age > GIVE_UP_AFTER_MS) {
      await ctx.db.query(`update payments set requires_review = true where id = $1`, [attempt.payment_id])
      await ctx.db.query(`update payment_attempts set next_sync_at = null where id = $1`, [attempt.id])
      continue
    }
    await ctx.db.query(`update payment_attempts set next_sync_at = $2 where id = $1`,
      [attempt.id, new Date(ctx.now().getTime() + RESCHEDULE_MS)])
  }
  return resolved
}

/** BR-3DS-016: an abandoned 3DS challenge is failed only after asking the PSP for a final answer. */
export async function expireAuthenticationSessions(ctx: Context): Promise<number> {
  const expired = await ctx.db.query(
    `select s.*, a.psp, a.psp_reference from authentication_sessions s
     join payment_attempts a on a.id = s.payment_attempt_id
     where s.status = 'ACTIVE' and s.expires_at <= $1`,
    [ctx.now()],
  )
  let count = 0
  for (const session of expired) {
    const adapter = ctx.psps.find((p) => p.code === session.psp)
    const check = session.psp_reference && adapter?.checkStatus ? await adapter.checkStatus(session.psp_reference) : { final: false as const }
    const outcome = check.final ? check.outcome : { kind: 'declined' as const, reference: session.psp_reference, declineCode: 'authentication_expired' }
    count += await ctx.db.tx(async (q) => {
      const applied = await applyOutcome(ctx, q, session.payment_attempt_id, outcome, check.final ? 'STATUS_SYNC' : 'PLATFORM', 'authentication_expiry')
      if (applied) await completeForAttempt(q, session.payment_attempt_id, await paymentView(q, session.payment_id))
      return applied ? 1 : 0
    })
  }
  return count
}
