import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { hmac } from '../src/core/crypto.ts'
import { RETRY_DELAYS_MS } from '../src/outbox/merchant-delivery.ts'
import type { PspOutcome } from '../src/psp/types.ts'
import { createHarness, SIMULATOR_SECRET, WEBHOOK_SECRET, type Harness } from './support/harness.ts'

let h: Harness
beforeEach(async () => {
  h = await createHarness()
})
afterEach(() => h.close())

const outcomes = async () => (await h.rows('psp_webhook_events')).map((e) => e.outcome).sort()

async function webhook(event: unknown, { secret = SIMULATOR_SECRET, ageSeconds = 0 } = {}) {
  const raw = JSON.stringify(event)
  const t = Math.floor(h.runtime.ctx.now().getTime() / 1000) - ageSeconds
  return h.runtime.app.request('/webhooks/psp/simulator', {
    method: 'POST',
    headers: { 'Simulator-Signature': `t=${t},v1=${await hmac(secret, `${t}.${raw}`)}` },
    body: raw,
  })
}

/** A pending payment and a success event for it, as the PSP would send. */
async function pendingPayment() {
  const id = await h.newPayment('pm_test_webhook_missing')
  await h.process(id)
  const [attempt] = await h.attempts(id)
  const event = {
    id: 'evt-1',
    type: 'payment.succeeded',
    data: { psp_reference: attempt.psp_reference, amount: 10000, currency: 'EUR' },
  }
  return { id, event }
}

describe('PSP webhooks', () => {
  test('a signed event settles a pending payment', async () => {
    const { id, event } = await pendingPayment()

    expect((await webhook(event)).status).toBe(200)
    expect((await h.get(id)).status).toBe('SUCCEEDED')
  })

  test('wrong or old signature changes nothing', async () => {
    const { id, event } = await pendingPayment()

    expect((await webhook(event, { secret: 'guess' })).status).toBe(400)
    expect((await webhook(event, { ageSeconds: 3600 })).status).toBe(400)
    expect((await h.get(id)).status).toBe('PROCESSING')
    expect(await h.rows('psp_webhook_events')).toHaveLength(0)
  })

  test('a duplicate is acknowledged and applied once, with one merchant notification', async () => {
    const id = await h.newPayment('pm_test_webhook_duplicate')
    await h.process(id)
    await h.tick()

    expect((await h.get(id)).status).toBe('SUCCEEDED')
    expect(await outcomes()).toEqual(['APPLIED'])
    expect((await h.transactions(id)).map((t) => t.status)).toEqual(['PENDING', 'SUCCESS'])
    expect(h.notifications).toHaveLength(1)
  })

  test('out of order: a late "processing" does not move a finished payment back', async () => {
    const id = await h.newPayment('pm_test_webhook_out_of_order')
    await h.process(id)
    await h.tick()
    h.advance(1000)
    await h.tick()

    expect((await h.get(id)).status).toBe('SUCCEEDED')
    expect(await outcomes()).toEqual(['APPLIED', 'IGNORED'])
  })

  test('a failure after a success is ignored', async () => {
    const { id, event } = await pendingPayment()
    await webhook(event)
    await webhook({ ...event, id: 'evt-2', type: 'payment.failed' })

    expect((await h.get(id)).status).toBe('SUCCEEDED')
    expect(await outcomes()).toEqual(['APPLIED', 'IGNORED'])
  })

  test('an event for an unknown charge is kept for investigation', async () => {
    const { event } = await pendingPayment()
    await webhook({ ...event, data: { ...event.data, psp_reference: 'sim_ch_nobody' } })

    expect(await outcomes()).toEqual(['UNMATCHED'])
  })

  test('a different amount is rejected and the payment flagged', async () => {
    const { id, event } = await pendingPayment()
    await webhook({ ...event, data: { ...event.data, amount: 1 } })

    const payment = await h.get(id)
    expect([payment.status, payment.requires_review]).toEqual(['PROCESSING', true])
  })

  test('the webhook may arrive before the PSP call returns', async () => {
    const adapter = h.runtime.ctx.psps[0]!
    const original = adapter.authorize
    adapter.authorize = async (request) => {
      const outcome = await original(request)
      await h.tick() // delivers the success webhook while the request is still open
      return outcome
    }
    const id = await h.newPayment()
    const { body } = await h.process(id)

    expect(body.status).toBe('SUCCEEDED')
    expect((await h.transactions(id)).map((t) => [t.status, t.source])).toEqual([['SUCCESS', 'PSP_WEBHOOK']])
    expect(await outcomes()).toEqual(['APPLIED'])
  })
})

describe('merchant notifications', () => {
  async function pay() {
    const id = await h.newPayment()
    await h.process(id)
    await h.tick()
    return id
  }
  const delivery = async () => (await h.rows('merchant_webhook_deliveries'))[0]

  test('are signed and carry the payment', async () => {
    const id = await pay()

    const [sent] = h.notifications
    const timestamp = sent!.headers.get('Webhook-Timestamp')
    expect(sent!.headers.get('Webhook-Signature')).toBe(`v1=${await hmac(WEBHOOK_SECRET, `${timestamp}.${sent!.raw}`)}`)
    expect(sent!.headers.get('Webhook-Id')).toBe(sent!.body.id)
    expect(sent!.body.data.payment).toMatchObject({ payment_id: id, status: 'SUCCEEDED', amount: 10000 })
    expect((await delivery()).status).toBe('DELIVERED')
  })

  test('are retried on schedule and then given up', async () => {
    h.state.merchantStatus = 500
    await pay()
    for (const wait of RETRY_DELAYS_MS) {
      h.advance(wait - 1)
      const before = h.notifications.length
      await h.tick()
      expect(h.notifications.length).toBe(before)
      h.advance(1)
      await h.tick()
      expect(h.notifications.length).toBe(before + 1)
    }

    expect((await delivery()).status).toBe('EXHAUSTED')
    expect(new Set(h.notifications.map((n) => n.headers.get('Webhook-Id'))).size).toBe(1)
  })

  test('are not sent over plain http to a remote host', async () => {
    await h.db.query(`update merchants set webhook_url = 'http://shop.test/webhooks'`)
    await pay()

    expect(h.notifications).toHaveLength(0)
    expect((await delivery()).last_error).toContain('https')
  })
})

describe('concurrency and recovery', () => {
  test('parallel creations with one key make one payment', async () => {
    const responses = await Promise.all(
      [1, 2, 3].map(() => h.call('POST', '/v1/payments', { body: h.paymentBody(), key: 'same' })),
    )

    expect(responses.map((r) => r.status).sort()).toEqual([200, 200, 201])
    expect(new Set(responses.map((r) => r.body.payment_id)).size).toBe(1)
    expect(await h.rows('payments')).toHaveLength(1)
  })

  test('parallel processing with different keys charges once', async () => {
    const id = await h.newPayment()
    const responses = await Promise.all([h.process(id), h.process(id), h.process(id)])

    expect(responses.every((r) => r.status === 200)).toBe(true)
    expect(await h.attempts(id)).toHaveLength(1)
    expect(await h.rows('simulator_charges')).toHaveLength(1)
  })

  test('a repeat while the PSP call is open is told to wait, and a lost call becomes unknown', async () => {
    const adapter = h.runtime.ctx.psps[0]!
    let answer!: (outcome: PspOutcome) => void
    let called!: () => void
    const reached = new Promise<void>((resolve) => (called = resolve))
    adapter.authorize = () => {
      called()
      return new Promise<PspOutcome>((resolve) => (answer = resolve))
    }
    const id = await h.newPayment()
    const first = h.process(id, { key: 'p1' })
    await reached

    const second = await h.process(id, { key: 'p1' })
    expect([second.status, second.body.error_code]).toEqual([409, 'PROCESSING_IN_PROGRESS'])

    h.advance(61_000)
    await h.tick()
    expect((await h.get(id)).pending_reason).toBe('PSP_RESPONSE_TIMEOUT')
    expect((await h.process(id, { key: 'p1' })).body.status).toBe('PROCESSING')

    // The answer that finally arrives is still applied.
    answer({ kind: 'succeeded', reference: 'late' })
    expect((await first).body.status).toBe('SUCCEEDED')
  })
})
