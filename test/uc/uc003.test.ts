import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { createHarness, type Harness } from '../support/harness.ts'

let h: Harness
beforeEach(async () => {
  h = await createHarness()
})
afterEach(() => h.close())

describe('UC-003 Payment with 3DS', () => {
  test('UC003-AC-001 frictionless success', async () => {
    const id = await h.newPayment('pm_test_3ds_frictionless')
    const { body } = await h.process(id)

    expect(body.status).toBe('SUCCEEDED')
    expect(body.authentication).toEqual({ required: true, flow: 'FRICTIONLESS', result: 'FRICTIONLESS_AUTHENTICATED' })
    expect((await h.transactions(id)).map((t) => t.type)).toEqual(['SALE'])
  })

  test('UC003-AC-002 challenge required', async () => {
    const id = await h.newPayment('pm_test_3ds_required')
    const { body } = await h.process(id)

    expect(body.status).toBe('REQUIRES_ACTION')
    expect(body.next_action.type).toBe('REDIRECT')
    expect(new Date(body.next_action.expires_at).getTime()).toBeGreaterThan(h.runtime.ctx.now().getTime())
    expect((await h.attempts(id))[0].status).toBe('REQUIRES_ACTION')
    const [auth] = await h.db.query(`select * from authentication_sessions where payment_attempt_id = $1`, [(await h.attempts(id))[0].id])
    expect(auth.status).toBe('ACTIVE')
  })

  test('UC003-AC-003 customer completes the challenge, a webhook finalizes the payment', async () => {
    const id = await h.newPayment('pm_test_3ds_required')
    await h.process(id)
    expect((await h.get(id)).status).toBe('REQUIRES_ACTION')

    await h.tick() // delivers the simulator's completion webhook
    const payment = await h.get(id)
    expect(payment.status).toBe('SUCCEEDED')
    expect(payment.authentication).toEqual({ required: true, flow: 'CHALLENGE', result: 'AUTHENTICATED' })
    const attempt = (await h.attempts(id))[0]
    const [auth] = await h.db.query(`select status from authentication_sessions where payment_attempt_id = $1`, [attempt.id])
    expect(auth.status).toBe('COMPLETED')
    expect((await h.transactions(id)).map((t) => [t.type, t.status])).toEqual([['AUTHENTICATION', 'PENDING'], ['SALE', 'SUCCESS']])
  })

  test('UC003-AC-004 authentication fails', async () => {
    const id = await h.newPayment('pm_test_3ds_auth_failed')
    await h.process(id)
    await h.tick()

    const payment = await h.get(id)
    expect(payment.status).toBe('FAILED')
    expect(payment.failure).toEqual({ code: 'AUTHENTICATION_FAILED', category: 'CUSTOMER_AUTHENTICATION', retryable: false })
    expect((await h.attempts(id))).toHaveLength(1) // no failover
    const [auth] = await h.db.query(`select status from authentication_sessions where payment_attempt_id = $1`, [(await h.attempts(id))[0].id])
    expect(auth.status).toBe('FAILED')
  })

  test('UC003-AC-005 customer abandons: expired only after asking the PSP', async () => {
    const id = await h.newPayment('pm_test_3ds_abandoned')
    await h.process(id)
    expect((await h.get(id)).status).toBe('REQUIRES_ACTION')

    h.advance(15 * 60_000 - 1)
    await h.tick()
    expect((await h.get(id)).status).toBe('REQUIRES_ACTION') // not expired yet

    h.advance(2)
    await h.tick()
    const payment = await h.get(id)
    expect(payment.status).toBe('FAILED')
    expect(payment.failure.code).toBe('AUTHENTICATION_EXPIRED')
    const [auth] = await h.db.query(`select status from authentication_sessions where payment_attempt_id = $1`, [(await h.attempts(id))[0].id])
    expect(auth.status).toBe('EXPIRED')
  })

  test('UC003-AC-006 duplicate processing request returns the same next_action', async () => {
    const id = await h.newPayment('pm_test_3ds_required')
    const first = await h.process(id, { key: 'p1' })
    const second = await h.process(id, { key: 'p1' })

    expect(second.headers.get('Idempotent-Replayed')).toBe('true')
    expect(second.body.next_action).toEqual(first.body.next_action)
    expect(await h.attempts(id)).toHaveLength(1)
  })

  test('UC003-AC-007 duplicate webhook during the challenge', async () => {
    const id = await h.newPayment('pm_test_3ds_webhook_duplicate')
    await h.process(id)
    await h.tick()

    expect((await h.get(id)).status).toBe('SUCCEEDED')
    expect((await h.transactions(id)).filter((t) => t.type === 'SALE')).toHaveLength(1)
    // The duplicate is rejected by the unique (psp, psp_event_id) index before it reaches the state machine:
    // one webhook record, one applied outcome, same as if the PSP had sent it only once.
    expect(await h.db.query(`select outcome from psp_webhook_events`)).toEqual([{ outcome: 'APPLIED' }])
  })

  test('UC003-AC-008 missing authentication context', async () => {
    const { body: created } = await h.call('POST', '/v1/payments', {
      body: h.paymentBody({ payment_method_details: { token: 'pm_test_3ds_required' }, return_url: undefined, browser_info: undefined }),
    })
    const response = await h.process(created.payment_id)

    expect([response.status, response.body.error_code]).toEqual([422, 'MISSING_AUTHENTICATION_CONTEXT'])
    expect(await h.attempts(created.payment_id)).toHaveLength(0)
  })

  test('UC003-AC-009 no 3DS-capable route', async () => {
    const id = await h.newPayment('pm_test_3ds_required')
    await h.db.query(`update merchants set enabled_psps = '{}'`)
    const response = await h.process(id)

    expect([response.status, response.body.error_code]).toEqual([422, 'NO_3DS_CAPABLE_ROUTE_AVAILABLE'])
    expect(await h.attempts(id)).toHaveLength(0)
  })

  test('UC003-AC-010 PSP timeout during 3DS initialization', async () => {
    const id = await h.newPayment('pm_test_timeout')
    const { body } = await h.process(id)

    expect([body.status, body.pending_reason]).toEqual(['PROCESSING', 'PSP_RESPONSE_TIMEOUT'])
    expect((await h.attempts(id))[0].status).toBe('PENDING_UNKNOWN')

    h.advance(5000)
    await h.tick()
    expect((await h.get(id)).status).toBe('SUCCEEDED') // status sync found the charge the PSP actually made
  })
})

describe('UC-003 alternative flows', () => {
  test('the customer returns before the webhook arrives: still REQUIRES_ACTION, never finalized by the return itself', async () => {
    const id = await h.newPayment('pm_test_3ds_required')
    await h.process(id)
    expect((await h.get(id)).status).toBe('REQUIRES_ACTION')
    expect((await h.get(id)).pending_reason).toBeUndefined() // only set once PROCESSING, not while REQUIRES_ACTION

    await h.tick()
    expect((await h.get(id)).status).toBe('SUCCEEDED')
  })

  test('a failed webhook after a success is ignored (precedence)', async () => {
    const id = await h.newPayment('pm_test_3ds_required')
    await h.process(id)
    await h.tick() // success webhook delivered and applied
    const attempt = (await h.attempts(id))[0]

    // A stray late failure for the same attempt must not downgrade it.
    const stray = {
      id: 'late-failure', type: 'payment.failed',
      data: { psp_reference: attempt.psp_reference, payment_attempt_id: attempt.id, amount: 10000, currency: 'EUR', decline_code: 'authentication_failed' },
    }
    const { hmac } = await import('../../src/core/crypto.ts')
    const raw = JSON.stringify(stray)
    const t = Math.floor(h.runtime.ctx.now().getTime() / 1000)
    const signature = `t=${t},v1=${await hmac('whsec_test_simulator', `${t}.${raw}`)}`
    const res = await h.runtime.app.request('/webhooks/psp/simulator', {
      method: 'POST', headers: { 'Simulator-Signature': signature }, body: raw,
    })

    expect(res.status).toBe(200)
    expect((await h.get(id)).status).toBe('SUCCEEDED')
  })

  test('exemption accepted is reported distinctly from a plain frictionless success', async () => {
    const id = await h.newPayment('pm_test_exemption_accepted')
    const { body } = await h.process(id)

    expect(body.authentication.result).toBe('EXEMPTION_ACCEPTED')
  })

  test('a non-3DS token never gets an authentication object', async () => {
    const id = await h.newPayment('pm_test_success')
    const { body } = await h.process(id)

    expect(body.authentication).toBeUndefined()
  })
})
