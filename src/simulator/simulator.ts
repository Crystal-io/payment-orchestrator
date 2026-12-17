import { hmac } from '../core/crypto.ts'
import { newId } from '../core/ids.ts'
import type { Db } from '../db/db.ts'
import type { AuthenticationFlow, AuthenticationResult, AuthorizeRequest, PspAdapter, PspOutcome, StatusCheck } from '../psp/types.ts'

interface WebhookPlan {
  type: 'payment.processing' | 'payment.succeeded' | 'payment.failed'
  delayMs: number
  repeat?: number
}

interface Behaviour {
  status: 'succeeded' | 'failed' | 'processing' | 'requires_action'
  declineCode?: string
  authenticationFlow?: AuthenticationFlow
  authenticationResult?: AuthenticationResult
  nextActionType?: 'REDIRECT' | 'SDK_CHALLENGE'
  /** The charge happens, the caller gets no answer (simulates a lost response). */
  timeout?: boolean
  webhooks: WebhookPlan[]
}

const paid: Behaviour = { status: 'succeeded', webhooks: [{ type: 'payment.succeeded', delayMs: 0 }] }
const declined = (declineCode: string): Behaviour => ({
  status: 'failed', declineCode, webhooks: [{ type: 'payment.failed', delayMs: 0 }],
})
/** A 3DS challenge that the simulator "resolves" after a short delay, like a customer completing it. */
const challenge = (outcome: 'succeeded' | 'failed', extra: Partial<Behaviour> = {}): Behaviour => ({
  status: 'requires_action', authenticationFlow: 'CHALLENGE', nextActionType: 'REDIRECT',
  webhooks: [{ type: outcome === 'succeeded' ? 'payment.succeeded' : 'payment.failed', delayMs: 0 }],
  ...extra,
})

/** docs/08_integrations/psp_status_mapping.md. */
export const BEHAVIOURS: Record<string, Behaviour> = {
  pm_test_success: paid,
  pm_test_decline: declined('generic_decline'),
  pm_test_insufficient_funds: declined('insufficient_funds'),
  pm_test_expired_card: declined('expired_card'),
  pm_test_pending: { status: 'processing', webhooks: [{ type: 'payment.succeeded', delayMs: 2000 }] },
  pm_test_timeout: { status: 'succeeded', timeout: true, webhooks: [{ type: 'payment.succeeded', delayMs: 5000 }] },
  pm_test_webhook_duplicate: { status: 'processing', webhooks: [{ type: 'payment.succeeded', delayMs: 0, repeat: 2 }] },
  pm_test_webhook_out_of_order: {
    status: 'processing',
    webhooks: [{ type: 'payment.succeeded', delayMs: 0 }, { type: 'payment.processing', delayMs: 1000 }],
  },
  pm_test_webhook_missing: { status: 'processing', webhooks: [] },
  // 3DS (UC-003).
  pm_test_3ds_frictionless: { status: 'succeeded', authenticationFlow: 'FRICTIONLESS', authenticationResult: 'FRICTIONLESS_AUTHENTICATED', webhooks: [{ type: 'payment.succeeded', delayMs: 0 }] },
  pm_test_exemption_accepted: { status: 'succeeded', authenticationFlow: 'FRICTIONLESS', authenticationResult: 'EXEMPTION_ACCEPTED', webhooks: [{ type: 'payment.succeeded', delayMs: 0 }] },
  pm_test_3ds_required: challenge('succeeded'),
  pm_test_3ds_auth_failed: challenge('failed', { declineCode: 'authentication_failed' }),
  pm_test_3ds_webhook_duplicate: { ...challenge('succeeded'), webhooks: [{ type: 'payment.succeeded', delayMs: 0, repeat: 2 }] },
  // The customer never returns; only status sync (which finds nothing final) can resolve this.
  pm_test_3ds_abandoned: { status: 'requires_action', authenticationFlow: 'CHALLENGE', nextActionType: 'REDIRECT', webhooks: [] },
}

export class Simulator {
  constructor(
    private db: Db,
    private secret: string,
    private now: () => Date,
  ) {}

  async setDown(down: boolean) {
    await this.db.query(`update simulator_settings set down = $1`, [down])
  }

  readonly adapter: PspAdapter = {
    code: 'simulator',
    supports: (token) => Object.hasOwn(BEHAVIOURS, token),
    authorize: (request) => this.authorize(request),
    checkStatus: (reference) => this.checkStatus(reference),
  }

  private async authorize(request: AuthorizeRequest): Promise<PspOutcome> {
    const behaviour = BEHAVIOURS[request.token]!
    const result = await this.db.tx(async (q): Promise<PspOutcome> => {
      const [{ down }] = await q.query(`select down from simulator_settings`)
      if (down) return { kind: 'unavailable' }

      const reference = `sim_ch_${newId().replaceAll('-', '')}`
      const at = this.now()
      const created = await q.query(
        `insert into simulator_charges (reference, idempotency_key, payment_attempt_id, token, amount, currency,
           status, decline_code, created_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict (idempotency_key) do nothing returning reference`,
        [reference, request.idempotencyKey, request.attemptId, request.token, request.amount, request.currency,
          behaviour.status, behaviour.declineCode ?? null, at],
      )
      if (!created.length) {
        const [charge] = await q.query(`select * from simulator_charges where idempotency_key = $1`, [request.idempotencyKey])
        return outcomeOf(behaviour, charge.status, charge.reference, charge.decline_code)
      }
      for (const hook of behaviour.webhooks) {
        const eventId = `simevt_${newId().replaceAll('-', '')}`
        const body = JSON.stringify({
          id: eventId,
          type: hook.type,
          created: Math.floor(at.getTime() / 1000),
          data: {
            psp_reference: reference, payment_attempt_id: request.attemptId, amount: request.amount,
            currency: request.currency, decline_code: behaviour.declineCode ?? null,
          },
        })
        for (let i = 0; i < (hook.repeat ?? 1); i++) {
          await q.query(`insert into simulator_webhooks (event_id, body, due_at) values ($1,$2,$3)`,
            [eventId, body, new Date(at.getTime() + hook.delayMs)])
        }
      }
      return outcomeOf(behaviour, behaviour.status, reference, behaviour.declineCode)
    })
    // Thrown after commit: the simulator did charge, the platform does not know.
    if (behaviour.timeout && result.kind !== 'unavailable') throw new Error('simulated timeout')
    return result
  }

  private async checkStatus(reference: string): Promise<StatusCheck> {
    const [charge] = await this.db.query(`select * from simulator_charges where reference = $1`, [reference])
    if (!charge || charge.status === 'processing' || charge.status === 'requires_action') return { final: false }
    return { final: true, outcome: outcomeOf(BEHAVIOURS[charge.token], charge.status, charge.reference, charge.decline_code) }
  }

  /** Sends due webhooks to the platform, retrying like a real PSP. */
  async deliverWebhooks(url: string, send: (request: Request) => Promise<Response>) {
    const due = await this.db.query(
      `select * from simulator_webhooks where not delivered and tries < 10 and due_at <= $1 order by due_at, id`,
      [this.now()],
    )
    for (const hook of due) {
      const t = Math.floor(this.now().getTime() / 1000)
      const signature = `t=${t},v1=${await hmac(this.secret, `${t}.${hook.body}`)}`
      const response = await send(new Request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Simulator-Signature': signature },
        body: hook.body,
      }))
      await this.db.query(`update simulator_webhooks set delivered = $2, tries = tries + 1, due_at = $3 where id = $1`,
        [hook.id, response.ok, new Date(this.now().getTime() + 30_000)])
    }
    return due.length
  }
}

function outcomeOf(behaviour: Behaviour | undefined, status: string, reference: string, declineCode?: string | null): PspOutcome {
  if (status === 'succeeded') {
    return { kind: 'succeeded', reference, authenticationFlow: behaviour?.authenticationFlow, authenticationResult: behaviour?.authenticationResult }
  }
  if (status === 'failed') return { kind: 'declined', reference, declineCode: declineCode ?? 'generic_decline' }
  if (status === 'requires_action') {
    return {
      kind: 'requires_action', reference, authenticationFlow: behaviour?.authenticationFlow === 'REDIRECT' ? 'REDIRECT' : 'CHALLENGE',
      nextAction: { type: behaviour?.nextActionType ?? 'REDIRECT', url: `https://simulator.test/3ds/${reference}` },
    }
  }
  return { kind: 'pending', reference }
}
