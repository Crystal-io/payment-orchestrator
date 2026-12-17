import { neonConfig, Pool } from '@neondatabase/serverless'
import { poolDb } from './db/db.ts'
import { createRuntime } from './runtime.ts'

interface Env {
  DATABASE_URL: string
  SIMULATOR_WEBHOOK_SECRET: string
  /** Both optional: the Stripe adapter is off when absent (tests, and dev without a Stripe account). */
  STRIPE_SECRET_KEY?: string
  STRIPE_WEBHOOK_SECRET?: string
}

neonConfig.webSocketConstructor = WebSocket

type Runtime = ReturnType<typeof createRuntime>

/** A pool lives for one request only: Workers do not share sockets between requests. */
async function withRuntime<T>(env: Env, ctx: ExecutionContext, work: (runtime: Runtime) => Promise<T>) {
  const pool = new Pool({ connectionString: env.DATABASE_URL })
  const background: Promise<unknown>[] = []
  const runtime: Runtime = createRuntime({
    db: poolDb(pool),
    simulatorSecret: env.SIMULATOR_WEBHOOK_SECRET,
    stripe: env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET
      ? { secretKey: env.STRIPE_SECRET_KEY, webhookSecret: env.STRIPE_WEBHOOK_SECRET } : undefined,
    afterRequest: (request) => {
      const url = new URL(request.url)
      // The webhook route is also called by the tick itself, which already dispatches.
      if (!url.pathname.startsWith('/webhooks/')) {
        background.push(Promise.resolve().then(() => runtime.tick(url.origin)))
      }
    },
  })
  try {
    return await work(runtime)
  } finally {
    ctx.waitUntil(Promise.allSettled(background).then(() => pool.end()))
  }
}

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) =>
    withRuntime(env, ctx, async (runtime) => runtime.app.fetch(request)),
  scheduled: (_event: ScheduledController, env: Env, ctx: ExecutionContext) =>
    withRuntime(env, ctx, (runtime) => runtime.tick('https://internal')),
}
