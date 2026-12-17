import { z } from 'zod'
import { pgCode } from '../db/db.ts'
import type { PspOutcome } from '../psp/types.ts'
import { applyOutcome } from './apply-outcome.ts'
import type { Context } from './context.ts'
import { hmac, safeEqual } from './crypto.ts'
import { newId, parseId } from './ids.ts'
import { completeForAttempt } from './process-payment.ts'
import { paymentView } from './view.ts'

const TOLERANCE_SECONDS = 300

const simulatorEvent = z.object({
  id: z.string().min(1).optional(),
  type: z.enum(['payment.processing', 'payment.succeeded', 'payment.failed']),
  data: z.object({
    psp_reference: z.string(),
    payment_attempt_id: z.string().optional(),
    amount: z.int(),
    currency: z.string(),
    decline_code: z.string().nullish(),
  }),
})

export async function verifySignature(ctx: Context, secret: string, header: string | undefined, raw: string) {
  const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header ?? '')
  if (!match) return false
  const [, t, signature] = match
  if (Math.abs(ctx.now().getTime() / 1000 - Number(t)) > TOLERANCE_SECONDS) return false
  return safeEqual(signature!, await hmac(secret, `${t}.${raw}`))
}

export type WebhookResult =
  | { status: 200; outcome: 'APPLIED' | 'IGNORED' | 'UNMATCHED' | 'REJECTED' | 'DUPLICATE' }
  | { status: 400 | 404 | 503; outcome: string }

/** docs/07_contracts/webhooks/psp_webhook_contract.md */
export async function receivePspWebhook(
  ctx: Context,
  pspCode: string,
  signature: string | undefined,
  raw: string,
): Promise<WebhookResult> {
  const secret = ctx.webhookSecrets[pspCode]
  if (pspCode !== 'simulator' || !secret) return { status: 404, outcome: 'UNKNOWN_PSP' }
  if (!(await verifySignature(ctx, secret, signature, raw))) return { status: 400, outcome: 'INVALID_SIGNATURE' }
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return { status: 400, outcome: 'INVALID_PAYLOAD' }
  }
  const parsed = simulatorEvent.safeParse(json)
  if (!parsed.success) return { status: 400, outcome: 'INVALID_PAYLOAD' }
  const { type, data } = parsed.data
  const eventId = parsed.data.id ?? `${data.psp_reference}:${type}`

  try {
    return await ctx.db.tx(async (q): Promise<WebhookResult> => {
      const [inserted] = await q.query(
        `insert into psp_webhook_events (id, psp, psp_event_id, event_type, outcome, payload, received_at)
         values ($1,$2,$3,$4,'UNMATCHED',$5,$6) on conflict (psp, psp_event_id) do nothing returning id`,
        [newId(), pspCode, eventId, type, raw, ctx.now()],
      )
      if (!inserted) return { status: 200, outcome: 'DUPLICATE' }

      const byId = data.payment_attempt_id ? parseId('pa', data.payment_attempt_id) : null
      const [attempt] = await q.query(
        `select * from payment_attempts where psp = $1 and (id = $2 or psp_reference = $3)
         order by (id = $2) desc nulls last limit 1`,
        [pspCode, byId, data.psp_reference],
      )
      if (!attempt) return { status: 200, outcome: 'UNMATCHED' }

      const finish = async (outcome: 'APPLIED' | 'IGNORED' | 'REJECTED'): Promise<WebhookResult> => {
        await q.query(`update psp_webhook_events set outcome = $2, payment_attempt_id = $3 where id = $1`,
          [inserted.id, outcome, attempt.id])
        return { status: 200, outcome }
      }
      if (Number(attempt.amount) !== data.amount || attempt.currency !== data.currency) {
        await q.query(`update payments set requires_review = true where id = $1`, [attempt.payment_id])
        return finish('REJECTED')
      }
      const reference = data.psp_reference
      const outcome: PspOutcome =
        type === 'payment.succeeded' ? { kind: 'succeeded', reference }
        : type === 'payment.failed' ? { kind: 'declined', reference, declineCode: data.decline_code ?? 'generic_decline' }
        : { kind: 'pending', reference }
      if (!(await applyOutcome(ctx, q, attempt.id, outcome, 'PSP_WEBHOOK', eventId))) return finish('IGNORED')
      await q.query(`update payment_attempts set webhook_payload = $2 where id = $1`, [attempt.id, raw])
      await completeForAttempt(q, attempt.id, await paymentView(q, attempt.payment_id))
      return finish('APPLIED')
    })
  } catch (error) {
    if (pgCode(error) === '55P03') return { status: 503, outcome: 'PAYMENT_LOCKED' }
    throw error
  }
}
