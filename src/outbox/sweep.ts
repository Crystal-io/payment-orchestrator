import { applyOutcome } from '../core/apply-outcome.ts'
import type { Context } from '../core/context.ts'
import { completeForAttempt } from '../core/process-payment.ts'
import { paymentView } from '../core/view.ts'

/**
 * Closes the gap left by a crash around the PSP call. An attempt still CREATED was never sent,
 * one still PROCESSING may have been: its result is unknown.
 */
export async function sweepStuckAttempts(ctx: Context): Promise<number> {
  const before = new Date(ctx.now().getTime() - 60_000)
  const stuck = await ctx.db.query(
    `select id, status, payment_id from payment_attempts where status in ('CREATED','PROCESSING') and updated_at < $1`,
    [before],
  )
  for (const attempt of stuck) {
    await ctx.db.tx(async (q) => {
      const kind = attempt.status === 'CREATED' ? 'unavailable' : 'unknown'
      await applyOutcome(ctx, q, attempt.id, { kind }, 'PLATFORM', 'sweep')
      await completeForAttempt(q, attempt.id, await paymentView(q, attempt.payment_id))
    })
  }
  return stuck.length
}
