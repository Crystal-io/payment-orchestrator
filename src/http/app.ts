import { Hono } from 'hono'
import type { Context } from '../core/context.ts'
import { createPayment } from '../core/create-payment.ts'
import { ApiError } from '../core/errors.ts'
import { newId, parseId } from '../core/ids.ts'
import { authenticate, rateLimit, requireActive, type Merchant } from '../core/merchant.ts'
import { processPayment } from '../core/process-payment.ts'
import { receivePspWebhook } from '../core/psp-webhook.ts'
import { createRequest, parseBody, processRequest, requireKey } from '../core/requests.ts'
import { paymentView } from '../core/view.ts'

type Env = { Variables: { correlationId: string; merchant: Merchant } }

/** `afterRequest` lets the host run background work once the response is ready. */
export function createApp(ctx: Context, afterRequest: (request: Request) => void = () => {}) {
  const app = new Hono<Env>()

  app.use('*', async (c, next) => {
    const given = c.req.header('Correlation-Id')
    const correlationId = given && given.length <= 128 ? given : `corr_${newId()}`
    c.set('correlationId', correlationId)
    await next()
    c.res.headers.set('Correlation-Id', correlationId)
  })

  app.onError((error, c) => {
    const correlationId = c.get('correlationId')
    if (error instanceof ApiError) return c.json(error.body(correlationId), error.status, error.headers)
    console.error('request failed', correlationId, String(error))
    return c.json(new ApiError(500, 'INTERNAL_ERROR', 'Internal error').body(correlationId), 500)
  })

  app.use('/v1/*', async (c, next) => {
    if ((c.req.header('API-Version') ?? '1') !== '1') {
      throw new ApiError(400, 'UNSUPPORTED_API_VERSION', 'Only API version 1 is supported')
    }
    const merchant = await authenticate(ctx, c.req.header('Authorization'))
    if (c.req.method === 'POST') requireActive(merchant)
    await rateLimit(ctx, merchant)
    c.set('merchant', merchant)
    await next()
  })

  const ownPayment = async (merchant: Merchant, publicPaymentId: string) => {
    const id = parseId('pay', publicPaymentId)
    const [row] = id
      ? await ctx.db.query(`select id from payments where id = $1 and merchant_id = $2`, [id, merchant.id])
      : []
    if (!row) throw new ApiError(404, 'PAYMENT_NOT_FOUND', 'Payment not found')
    return row.id as string
  }

  app.post('/v1/payments', async (c) => {
    const request = parseBody(createRequest, await c.req.text())
    const key = requireKey(c.req.header('Idempotency-Key'))
    const result = await createPayment(ctx, c.get('merchant'), request, key, c.get('correlationId'))
    if (result.replayed) c.header('Idempotent-Replayed', 'true')
    afterRequest(c.req.raw)
    return c.json(result.body, result.status)
  })

  app.get('/v1/payments/:id', async (c) => {
    const id = await ownPayment(c.get('merchant'), c.req.param('id'))
    const view = await ctx.db.tx((q) => paymentView(q, id))
    // Someone is waiting for this payment: move due work along.
    if (view.status === 'PROCESSING') afterRequest(c.req.raw)
    return c.json(view)
  })

  app.get('/v1/payments/:id/events', async (c) => {
    const id = await ownPayment(c.get('merchant'), c.req.param('id'))
    const rows = await ctx.db.query(`select payload from outbox_events where payment_id = $1 order by seq`, [id])
    return c.json({ data: rows.map((r) => r.payload) })
  })

  for (const path of ['/v1/payments/:id/process', '/v1/payments/:id/confirm'] as const) {
    app.post(path, async (c) => {
      const request = parseBody(processRequest, await c.req.text(), true)
      const key = requireKey(c.req.header('Idempotency-Key'))
      const paymentId = await ownPayment(c.get('merchant'), c.req.param('id'))
      const result = await processPayment(ctx, {
        merchant: c.get('merchant'), paymentId, request, key, correlationId: c.get('correlationId'),
      })
      if (result.replayed) c.header('Idempotent-Replayed', 'true')
      afterRequest(c.req.raw)
      return c.json(result.body, result.status as 200)
    })
  }

  app.post('/webhooks/psp/:code', async (c) => {
    const code = c.req.param('code')
    const signature = c.req.header(code === 'stripe' ? 'Stripe-Signature' : 'Simulator-Signature')
    const result = await receivePspWebhook(ctx, code, signature, await c.req.text())
    afterRequest(c.req.raw)
    return c.json({ result: result.outcome }, result.status)
  })

  return app
}
