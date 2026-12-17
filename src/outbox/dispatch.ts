import type { Context } from '../core/context.ts'
import type { EventEnvelope } from '../core/events.ts'
import { newId, parseId } from '../core/ids.ts'
import type { Merchant } from '../core/merchant.ts'
import { processPayment } from '../core/process-payment.ts'

const MERCHANT_EVENTS = ['payment.requires_action', 'payment.succeeded', 'payment.failed']
const CLAIM_MS = 30_000

async function handle(ctx: Context, merchantId: string, outboxId: string, event: EventEnvelope) {
  if (event.event_type === 'payment.processing_requested') {
    const [merchant] = await ctx.db.query<Merchant>(`select * from merchants where id = $1`, [merchantId])
    await processPayment(ctx, {
      merchant: merchant!, paymentId: parseId('pay', event.payment_id!)!, request: {},
      correlationId: event.correlation_id,
    })
  }
  if (MERCHANT_EVENTS.includes(event.event_type)) {
    await ctx.db.query(
      `insert into merchant_webhook_deliveries (id, outbox_event_id, merchant_id, url, next_attempt_at, created_at)
       select $1, $2, id, webhook_url, $4, $4 from merchants where id = $3 and webhook_url is not null
       on conflict (outbox_event_id) do nothing`,
      [newId(), outboxId, merchantId, ctx.now()],
    )
  }
}

/** Publishes committed events, at least once. Returns how many were published. */
export async function dispatchOutbox(ctx: Context, limit = 100): Promise<number> {
  const now = ctx.now()
  const claimed = await ctx.db.query(
    `update outbox_events set next_publish_at = $2, publish_count = publish_count + 1
     where id in (select id from outbox_events where published_at is null and next_publish_at <= $1
                  order by seq limit $3 for update skip locked)
     returning id, seq, merchant_id, payload, publish_count`,
    [now, new Date(now.getTime() + CLAIM_MS), limit],
  )
  claimed.sort((a, b) => Number(a.seq) - Number(b.seq))
  let published = 0
  for (const row of claimed) {
    try {
      await ctx.publish(row.payload)
      await handle(ctx, row.merchant_id, row.id, row.payload)
      await ctx.db.query(`update outbox_events set published_at = $2 where id = $1`, [row.id, ctx.now()])
      published++
    } catch (error) {
      const delay = Math.min(2 ** row.publish_count * 1000, 3_600_000)
      console.error('outbox publish failed', row.payload.event_type, row.payload.correlation_id, String(error))
      await ctx.db.query(`update outbox_events set next_publish_at = $2 where id = $1`,
        [row.id, new Date(ctx.now().getTime() + delay)])
    }
  }
  return published
}
