import type { Context } from './core/context.ts'
import type { Db } from './db/db.ts'
import { createApp } from './http/app.ts'
import { dispatchOutbox } from './outbox/dispatch.ts'
import { deliverMerchantWebhooks } from './outbox/merchant-delivery.ts'
import { expireAuthenticationSessions, syncAttempts } from './outbox/status-sync.ts'
import { Simulator } from './simulator/simulator.ts'
import { createStripeAdapter } from './psp/stripe.ts'

export interface Options {
  db: Db
  simulatorSecret: string
  /** Omitted: Stripe is not wired up (tests and local dev without a Stripe account). */
  stripe?: { secretKey: string; webhookSecret: string }
  now?: () => Date
  publish?: Context['publish']
  send?: Context['send']
  afterRequest?: (request: Request) => void
}

export function createRuntime(options: Options) {
  const now = options.now ?? (() => new Date())
  const simulator = new Simulator(options.db, options.simulatorSecret, now)
  const ctx: Context = {
    db: options.db,
    now,
    psps: [simulator.adapter, ...(options.stripe ? [createStripeAdapter(options.stripe.secretKey)] : [])],
    publish: options.publish ?? (async (event) => console.log('event', event.event_type, event.correlation_id)),
    send: options.send ?? ((request) => fetch(request)),
    webhookSecrets: { simulator: options.simulatorSecret, ...(options.stripe && { stripe: options.stripe.webhookSecret }) },
  }
  const app = createApp(ctx, options.afterRequest)

  /** One round of background work. */
  const tick = async (origin: string) => {
    await dispatchOutbox(ctx)
    // Delivered in process: a Worker cannot fetch its own public URL.
    await simulator.deliverWebhooks(`${origin}/webhooks/psp/simulator`, async (request) => app.fetch(request))
    await syncAttempts(ctx)
    await expireAuthenticationSessions(ctx)
    await dispatchOutbox(ctx)
    await deliverMerchantWebhooks(ctx)
    await ctx.db.query(`delete from rate_limit_windows where window_second < $1`, [Math.floor(now().getTime() / 1000) - 60])
  }

  return { ctx, app, simulator, tick }
}
