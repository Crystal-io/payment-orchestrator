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

// Verified against the live Stripe API (December 2026): docs.stripe.com/webhooks/signatures.
const STRIPE_EVENTS = ['payment_intent.succeeded', 'payment_intent.payment_failed', 'payment_intent.processing',
  'payment_intent.requires_action', 'payment_intent.canceled'] as const
const stripeEvent = z.object({
  id: z.string().min(1),
  type: z.enum(STRIPE_EVENTS),
  livemode: z.boolean(),
  data: z.object({
    object: z.object({
      id: z.string(), status: z.string(), amount: z.int(), currency: z.string(),
      metadata: z.record(z.string(), z.string()).optional(),
      last_payment_error: z.object({ code: z.string().optional(), decline_code: z.string().optional() }).nullish(),
    }),
  }),
})

interface ParsedEvent {
  eventId: string
  attemptRef: { byId: string | null; byReference: string }
  amount: number
  currency: string
  outcome: PspOutcome
}

/** `event`: acted on. `ignore`: a real, well-formed event that carries no new information (still
 * deduplicated and acknowledged, never reaches applyOutcome). `invalid`: not well-formed. */
type ParseResult = { kind: 'event'; event: ParsedEvent } | { kind: 'ignore'; eventId: string } | { kind: 'invalid' }

/**
 * Stripe's and the simulator's headers are both `t=<unix seconds>,v<n>=<hex>[,...]`: extract `t`
 * and `v1` regardless of other fields or their order (Stripe also sends a legacy `v0`).
 */
export async function verifySignature(ctx: Context, secret: string, header: string | undefined, raw: string) {
  const fields = Object.fromEntries((header ?? '').split(',').map((part) => part.split('=', 2) as [string, string]))
  const t = fields.t
  const signature = fields.v1
  if (!t || !/^\d+$/.test(t) || !signature || !/^[0-9a-f]{64}$/.test(signature)) return false
  if (Math.abs(ctx.now().getTime() / 1000 - Number(t)) > TOLERANCE_SECONDS) return false
  return safeEqual(signature, await hmac(secret, `${t}.${raw}`))
}

function parseSimulator(raw: string): ParseResult {
  const parsed = simulatorEvent.safeParse(JSON.parse(raw))
  if (!parsed.success) return { kind: 'invalid' }
  const { type, data } = parsed.data
  const outcome: PspOutcome =
    type === 'payment.succeeded' ? { kind: 'succeeded', reference: data.psp_reference }
    : type === 'payment.failed' ? { kind: 'declined', reference: data.psp_reference, declineCode: data.decline_code ?? 'generic_decline' }
    : { kind: 'pending', reference: data.psp_reference }
  return {
    kind: 'event',
    event: {
      eventId: parsed.data.id ?? `${data.psp_reference}:${type}`,
      attemptRef: { byId: data.payment_attempt_id ? parseId('pa', data.payment_attempt_id) : null, byReference: data.psp_reference },
      amount: data.amount, currency: data.currency.toUpperCase(), outcome,
    },
  }
}

function parseStripe(raw: string): ParseResult {
  const parsed = stripeEvent.safeParse(JSON.parse(raw))
  if (!parsed.success || parsed.data.livemode) return { kind: 'invalid' }
  const pi = parsed.data.data.object
  // Real Stripe also sends payment_intent.requires_action as a genuine webhook, even though the
  // same information already arrived synchronously in the /process response. It carries nothing
  // new: ignore it rather than guess an outcome, so it cannot disturb an already-open challenge.
  if (pi.status === 'requires_action' || pi.status === 'processing' || pi.status === 'requires_confirmation') {
    return { kind: 'ignore', eventId: parsed.data.id }
  }
  const outcome: PspOutcome =
    pi.status === 'succeeded' ? { kind: 'succeeded', reference: pi.id }
    : { kind: 'declined', reference: pi.id, declineCode: pi.last_payment_error?.decline_code ?? pi.last_payment_error?.code ?? 'generic_decline' }
  return {
    kind: 'event',
    event: {
      eventId: parsed.data.id,
      attemptRef: { byId: pi.metadata?.payment_attempt_id ? parseId('pa', pi.metadata.payment_attempt_id) : null, byReference: pi.id },
      amount: pi.amount, currency: pi.currency.toUpperCase(), outcome,
    },
  }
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
  if ((pspCode !== 'simulator' && pspCode !== 'stripe') || !secret) return { status: 404, outcome: 'UNKNOWN_PSP' }
  if (!(await verifySignature(ctx, secret, signature, raw))) return { status: 400, outcome: 'INVALID_SIGNATURE' }

  let parsed: ParseResult
  try {
    parsed = pspCode === 'simulator' ? parseSimulator(raw) : parseStripe(raw)
  } catch {
    parsed = { kind: 'invalid' }
  }
  if (parsed.kind === 'invalid') return { status: 400, outcome: 'INVALID_PAYLOAD' }

  if (parsed.kind === 'ignore') {
    const [inserted] = await ctx.db.query(
      `insert into psp_webhook_events (id, psp, psp_event_id, event_type, outcome, payload, received_at)
       values ($1,$2,$3,'ignored','IGNORED',$4,$5) on conflict (psp, psp_event_id) do nothing returning id`,
      [newId(), pspCode, parsed.eventId, raw, ctx.now()],
    )
    return { status: 200, outcome: inserted ? 'IGNORED' : 'DUPLICATE' }
  }

  const { eventId, attemptRef, amount, currency, outcome } = parsed.event

  try {
    return await ctx.db.tx(async (q): Promise<WebhookResult> => {
      const [inserted] = await q.query(
        `insert into psp_webhook_events (id, psp, psp_event_id, event_type, outcome, payload, received_at)
         values ($1,$2,$3,$4,'UNMATCHED',$5,$6) on conflict (psp, psp_event_id) do nothing returning id`,
        [newId(), pspCode, eventId, outcome.kind, raw, ctx.now()],
      )
      if (!inserted) return { status: 200, outcome: 'DUPLICATE' }

      const [attempt] = await q.query(
        `select * from payment_attempts where psp = $1 and (id = $2 or psp_reference = $3)
         order by (id = $2) desc nulls last limit 1`,
        [pspCode, attemptRef.byId, attemptRef.byReference],
      )
      if (!attempt) return { status: 200, outcome: 'UNMATCHED' }

      const finish = async (result: 'APPLIED' | 'IGNORED' | 'REJECTED'): Promise<WebhookResult> => {
        await q.query(`update psp_webhook_events set outcome = $2, payment_attempt_id = $3 where id = $1`,
          [inserted.id, result, attempt.id])
        return { status: 200, outcome: result }
      }
      if (Number(attempt.amount) !== amount || attempt.currency !== currency) {
        await q.query(`update payments set requires_review = true where id = $1`, [attempt.payment_id])
        return finish('REJECTED')
      }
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
