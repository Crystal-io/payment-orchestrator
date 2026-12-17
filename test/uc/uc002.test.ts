import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { createHarness, type Harness } from '../support/harness.ts'

let h: Harness
beforeEach(async () => {
  h = await createHarness()
})
afterEach(() => h.close())

const charges = () => h.rows('simulator_charges')

describe('UC-002 Payment Processing', () => {
  test('UC002-AC-001 successful processing', async () => {
    const id = await h.newPayment()
    const response = await h.process(id)

    expect(response.status).toBe(200)
    expect(response.body.status).toBe('SUCCEEDED')
    expect(response.body.routing_decision_id).toMatch(/^rd_/)
    expect(response.body.transaction_id).toMatch(/^txn_/)
    expect((await h.attempts(id)).map((a) => a.status)).toEqual(['SUCCEEDED'])
    expect((await h.transactions(id)).map((t) => [t.type, t.status])).toEqual([['SALE', 'SUCCESS']])
    expect(await h.rows('routing_decisions')).toHaveLength(1)
    expect(await charges()).toHaveLength(1)
  })

  test('UC002-AC-002 duplicate processing request', async () => {
    const id = await h.newPayment()
    const first = await h.process(id, { key: 'p1' })
    const second = await h.process(id, { key: 'p1' })

    expect(second.headers.get('Idempotent-Replayed')).toBe('true')
    expect(second.body).toEqual(first.body)
    expect(await h.attempts(id)).toHaveLength(1)
    expect(await charges()).toHaveLength(1)
  })

  test('UC002-AC-003 PSP pending response', async () => {
    const id = await h.newPayment('pm_test_pending')
    const { body } = await h.process(id)

    expect([body.status, body.pending_reason]).toEqual(['PROCESSING', 'PSP_ASYNC_PROCESSING'])
    expect((await h.attempts(id))[0].status).toBe('PENDING')
    expect((await h.transactions(id)).map((t) => t.status)).toEqual(['PENDING'])
  })

  test('UC002-AC-004 hard decline without failover', async () => {
    const id = await h.newPayment('pm_test_insufficient_funds')
    const { body } = await h.process(id)

    expect(body.status).toBe('FAILED')
    expect(body.failure).toEqual({ code: 'INSUFFICIENT_FUNDS', category: 'CUSTOMER_PAYMENT_METHOD', retryable: false })
    expect((await h.attempts(id)).map((a) => a.status)).toEqual(['FAILED'])
    expect((await h.transactions(id)).map((t) => t.status)).toEqual(['FAILED'])
  })

  test('UC002-AC-005 PSP timeout with an unknown result', async () => {
    const id = await h.newPayment('pm_test_timeout')
    const { body } = await h.process(id)

    expect([body.status, body.pending_reason]).toEqual(['PROCESSING', 'PSP_RESPONSE_TIMEOUT'])
    const attempts = await h.attempts(id)
    expect(attempts.map((a) => a.status)).toEqual(['PENDING_UNKNOWN'])
    expect(attempts[0].next_sync_at).not.toBeNull()

    // The PSP did charge; its webhook settles the payment without a second attempt.
    h.advance(5000)
    await h.tick()
    expect((await h.get(id)).status).toBe('SUCCEEDED')
    expect(await h.attempts(id)).toHaveLength(1)
    expect(await charges()).toHaveLength(1)
  })

  test('UC002-AC-006 no route available', async () => {
    const id = await h.newPayment()
    await h.db.query(`update merchants set enabled_psps = '{stripe}'`)
    const response = await h.process(id)

    expect([response.status, response.body.error_code]).toEqual([422, 'NO_ROUTE_AVAILABLE'])
    expect(await h.attempts(id)).toHaveLength(0)
    expect(await charges()).toHaveLength(0)
    expect((await h.get(id)).status).toBe('CREATED')
  })

  test('UC002-AC-007 active attempt exists', async () => {
    const id = await h.newPayment('pm_test_pending')
    await h.process(id)
    const second = await h.process(id)

    expect(second.status).toBe(200)
    expect(second.body.status).toBe('PROCESSING')
    expect(await h.attempts(id)).toHaveLength(1)
    expect(await charges()).toHaveLength(1)
  })
})

describe('UC-002 alternative flows', () => {
  test('a succeeded payment is returned without calling the PSP again', async () => {
    const id = await h.newPayment()
    await h.process(id)
    const again = await h.process(id)

    expect(again.body.status).toBe('SUCCEEDED')
    expect(await charges()).toHaveLength(1)
  })

  test('same processing key with a different payload', async () => {
    const id = await h.newPayment()
    await h.process(id, { key: 'p1' })
    const second = await h.process(id, { key: 'p1', body: { metadata: { a: 'b' } } })

    expect([second.status, second.body.error_code]).toEqual([409, 'IDEMPOTENCY_PAYLOAD_MISMATCH'])
  })

  test('automatic processing without a route ends in FAILED and notifies the merchant', async () => {
    await h.db.query(`update merchants set enabled_psps = '{stripe}'`)
    const { body } = await h.call('POST', '/v1/payments', { body: h.paymentBody({ processing_mode: 'AUTO_PROCESS' }) })
    await h.tick()

    const payment = await h.get(body.payment_id)
    expect([payment.status, payment.failure.code]).toEqual(['FAILED', 'NO_ROUTE_AVAILABLE'])
    expect(h.notifications.map((n) => n.body.type)).toEqual(['payment.failed'])
  })

  test('provider down: the request was not executed, the payment fails as retryable', async () => {
    await h.runtime.simulator.setDown(true)
    const id = await h.newPayment()
    const { body } = await h.process(id)

    expect(body.failure).toEqual({ code: 'PSP_UNAVAILABLE', category: 'TECHNICAL', retryable: true })
    expect(await charges()).toHaveLength(0)
  })

  test('MANUAL_CONFIRM payment is processed by /confirm', async () => {
    const { body } = await h.call('POST', '/v1/payments', { body: h.paymentBody({ processing_mode: 'MANUAL_CONFIRM' }) })
    await h.tick()
    expect((await h.get(body.payment_id)).status).toBe('CREATED')

    const confirmed = await h.call('POST', `/v1/payments/${body.payment_id}/confirm`)
    expect(confirmed.body.status).toBe('SUCCEEDED')
  })

  test('the event journal tells the story of the payment', async () => {
    const id = await h.newPayment()
    await h.process(id)
    const { body } = await h.call('GET', `/v1/payments/${id}/events`)

    expect(body.data.map((e: any) => e.event_type)).toEqual([
      'payment.created',
      'payment.processing_started',
      'routing_decision.created',
      'payment_attempt.created',
      'payment_attempt.processing_started',
      'transaction.created',
      'payment_attempt.succeeded',
      'payment.succeeded',
    ])
  })
})
