import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { createHarness, type Harness } from '../support/harness.ts'

let h: Harness
beforeEach(async () => {
  h = await createHarness()
})
afterEach(() => h.close())

const create = (body: unknown, key?: string) => h.call('POST', '/v1/payments', { body, key })

describe('UC-001 Create Payment', () => {
  test('UC001-AC-001 successful creation', async () => {
    const response = await create(h.paymentBody(), 'k1')

    expect(response.status).toBe(201)
    expect(response.body.payment_id).toMatch(/^pay_/)
    expect(response.body.status).toBe('CREATED')
    expect(await h.rows('payments')).toHaveLength(1)
    expect(await h.rows('idempotency_records', `idempotency_key = 'k1'`)).toHaveLength(1)
  })

  test('UC001-AC-002 duplicate request returns the original response', async () => {
    const first = await create(h.paymentBody(), 'k1')
    const second = await create(h.paymentBody(), 'k1')

    expect(second.status).toBe(200)
    expect(second.headers.get('Idempotent-Replayed')).toBe('true')
    expect(second.body).toEqual(first.body)
    expect(await h.rows('payments')).toHaveLength(1)
    expect(await h.rows('outbox_events', `event_type = 'payment.created'`)).toHaveLength(1)
  })

  test('UC001-AC-003 same key with a different payload is rejected', async () => {
    await create(h.paymentBody(), 'k1')
    const second = await create(h.paymentBody({ amount: 20000 }), 'k1')

    expect(second.status).toBe(409)
    expect(second.body.error_code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH')
    expect(await h.rows('payments')).toHaveLength(1)
  })

  test('UC001-AC-004 unsupported currency', async () => {
    const response = await create(h.paymentBody({ currency: 'USD' }))

    expect(response.status).toBe(422)
    expect(response.body.error_code).toBe('UNSUPPORTED_CURRENCY')
    expect(await h.rows('payments')).toHaveLength(0)
  })

  test('UC001-AC-005 inactive merchant', async () => {
    await h.db.query(`update merchants set status = 'SUSPENDED'`)
    const response = await create(h.paymentBody())

    expect(response.status).toBe(403)
    expect(response.body.error_code).toBe('MERCHANT_NOT_ACTIVE')
    expect(await h.rows('payments')).toHaveLength(0)
  })

  test('UC001-AC-006 CREATE_ONLY creates no attempt', async () => {
    const { body } = await create(h.paymentBody({ processing_mode: 'CREATE_ONLY' }))
    await h.tick()

    expect(await h.attempts(body.payment_id)).toHaveLength(0)
    expect((await h.get(body.payment_id)).status).toBe('CREATED')
  })

  test('UC001-AC-007 AUTO_PROCESS requests processing and processes asynchronously', async () => {
    const { body } = await create(h.paymentBody({ processing_mode: 'AUTO_PROCESS' }))

    expect(body.status).toBe('CREATED')
    expect(await h.rows('outbox_events', `event_type = 'payment.processing_requested'`)).toHaveLength(1)

    await h.tick()
    expect(h.published).toContain('payment.processing_requested')
    expect((await h.get(body.payment_id)).status).toBe('SUCCEEDED')
  })

  test('UC001-AC-008 rate limit', async () => {
    await h.db.query(`update merchants set rate_limit_per_second = 2`)
    await create(h.paymentBody())
    await create(h.paymentBody())
    const third = await create(h.paymentBody())

    expect(third.status).toBe(429)
    expect(third.headers.get('Retry-After')).toBe('1')
    expect(await h.rows('payments')).toHaveLength(2)
  })

  test('UC001-AC-009 atomic persistence', async () => {
    h.state.failSql = /insert into idempotency_records/
    const response = await create(h.paymentBody(), 'k1')

    expect(response.status).toBe(500)
    expect(response.body.error_code).toBe('INTERNAL_ERROR')
    h.state.failSql = null
    expect(await h.rows('payments')).toHaveLength(0)
    expect(await h.rows('idempotency_records')).toHaveLength(0)
    expect(await h.rows('outbox_events')).toHaveLength(0)
    expect((await create(h.paymentBody(), 'k1')).status).toBe(201)
  })

  test('UC001-AC-010 event bus unavailable', async () => {
    h.state.busDown = true
    const response = await create(h.paymentBody())
    await h.tick()

    expect(response.status).toBe(201)
    expect(await h.rows('outbox_events', 'published_at is null')).toHaveLength(1)

    h.state.busDown = false
    h.advance(60_000)
    await h.tick()
    expect(h.published).toContain('payment.created')
    expect(await h.rows('outbox_events', 'published_at is null')).toHaveLength(0)
  })
})

describe('UC-001 alternative flows', () => {
  test.each([
    ['missing idempotency key', { key: null }, 400, 'MISSING_IDEMPOTENCY_KEY'],
    ['wrong API key', { apiKey: 'nope' }, 401, 'UNAUTHORIZED'],
    ['unknown API version', { headers: { 'API-Version': '2' } }, 400, 'UNSUPPORTED_API_VERSION'],
  ])('%s', async (_name, options, status, code) => {
    const response = await h.call('POST', '/v1/payments', { body: h.paymentBody(), ...options })

    expect([response.status, response.body.error_code]).toEqual([status, code])
    expect(await h.rows('payments')).toHaveLength(0)
  })

  test.each([
    ['disabled payment method', { payment_method: 'wallet' }, 422, 'UNSUPPORTED_PAYMENT_METHOD'],
    ['zero amount', { amount: 0 }, 422, 'INVALID_AMOUNT'],
    ['amount above the limit', { amount: 2_000_000 }, 422, 'INVALID_AMOUNT'],
    ['fractional amount', { amount: 10.5 }, 400, 'INVALID_REQUEST'],
    ['a card number field', { card_number: '4242424242424242' }, 400, 'INVALID_REQUEST'],
    ['foreign return URL', { return_url: 'https://evil.test/' }, 422, 'INVALID_RETURN_URL'],
    ['AUTO_PROCESS without a token', { processing_mode: 'AUTO_PROCESS', payment_method_details: undefined }, 422, 'PAYMENT_METHOD_REQUIRED'],
  ])('%s', async (_name, overrides, status, code) => {
    const response = await create(h.paymentBody(overrides))

    expect([response.status, response.body.error_code]).toEqual([status, code])
    expect(await h.rows('payments')).toHaveLength(0)
  })

  test('expired idempotency key is not reused', async () => {
    await create(h.paymentBody(), 'k1')
    h.advance(8 * 86_400_000)

    expect((await create(h.paymentBody(), 'k1')).body.error_code).toBe('IDEMPOTENCY_KEY_EXPIRED')
  })

  test("another merchant's payment is not visible", async () => {
    const { body } = await create(h.paymentBody())
    await h.addMerchant({}, 'other_key')

    const response = await h.call('GET', `/v1/payments/${body.payment_id}`, { apiKey: 'other_key' })
    expect([response.status, response.body.error_code]).toEqual([404, 'PAYMENT_NOT_FOUND'])
  })
})
