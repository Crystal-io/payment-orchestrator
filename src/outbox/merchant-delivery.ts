import type { Context } from '../core/context.ts'
import { hmac } from '../core/crypto.ts'

/** docs/07_contracts/webhooks/merchant_webhook_contract.md §3 */
export const RETRY_DELAYS_MS = [10_000, 60_000, 300_000, 1_800_000, 7_200_000, 21_600_000, 86_400_000]

const localHosts = ['localhost', '127.0.0.1', '[::1]']

export async function deliverMerchantWebhooks(ctx: Context, limit = 50): Promise<number> {
  const now = ctx.now()
  const claimed = await ctx.db.query(
    `update merchant_webhook_deliveries set next_attempt_at = $2
     where id in (select id from merchant_webhook_deliveries where status = 'PENDING' and next_attempt_at <= $1
                  order by next_attempt_at limit $3 for update skip locked)
     returning *`,
    [now, new Date(now.getTime() + 30_000), limit],
  )
  for (const delivery of claimed) {
    const [row] = await ctx.db.query(
      `select e.payload, m.webhook_secret from outbox_events e join merchants m on m.id = e.merchant_id where e.id = $1`,
      [delivery.outbox_event_id],
    )
    const event = row.payload
    const body = JSON.stringify({
      id: event.event_id, type: event.event_type, schema_version: event.schema_version,
      occurred_at: event.occurred_at, correlation_id: event.correlation_id, data: event.data,
    })
    let status: number | null = null
    let error: string | null = null
    try {
      const url = new URL(delivery.url)
      if (url.protocol !== 'https:' && !localHosts.includes(url.hostname)) throw new Error('webhook_url must be https')
      const timestamp = Math.floor(ctx.now().getTime() / 1000)
      const response = await ctx.send(new Request(url, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
        headers: {
          'content-type': 'application/json',
          'Webhook-Id': event.event_id,
          'Webhook-Timestamp': String(timestamp),
          'Webhook-Signature': `v1=${await hmac(row.webhook_secret, `${timestamp}.${body}`)}`,
        },
        body,
      }))
      status = response.status
      if (!response.ok) error = `HTTP ${response.status}`
    } catch (cause) {
      error = String(cause)
    }
    const delay = RETRY_DELAYS_MS[delivery.attempt_count]
    const next = !error ? 'DELIVERED' : delay === undefined ? 'EXHAUSTED' : 'PENDING'
    if (next === 'EXHAUSTED') console.error('merchant webhook exhausted', event.event_id, error)
    await ctx.db.query(
      `update merchant_webhook_deliveries set status = $2, attempt_count = attempt_count + 1, next_attempt_at = $3,
         last_response_status = $4, last_error = $5, updated_at = $6 where id = $1`,
      [delivery.id, next, new Date(ctx.now().getTime() + (delay ?? 0)), status, error, ctx.now()],
    )
  }
  return claimed.length
}
