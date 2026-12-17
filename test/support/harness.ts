import { PGlite } from '@electric-sql/pglite'
import Ajv from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { parse } from 'yaml'
import { sha256 } from '../../src/core/crypto.ts'
import { newId, parseId } from '../../src/core/ids.ts'
import { poolDb, type Db } from '../../src/db/db.ts'
import { createRuntime } from '../../src/runtime.ts'
import { databaseUrl } from '../../scripts/env.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '../..')
const sql = (name: string) => readFileSync(join(root, 'db', name), 'utf8')
const SCHEMA = sql('schema.sql') + sql('simulator.sql')

// Every response is checked against the published contract.
const openapi = parse(readFileSync(join(root, 'docs/07_contracts/api/openapi.yaml'), 'utf8'))
const ajv = new (Ajv as any)({ strict: false, allErrors: true })
;(addFormats as any)(ajv)
ajv.addSchema(openapi, 'api')

export function assertMatches(schema: 'Payment' | 'Error' | 'Event', value: unknown) {
  const validate = ajv.getSchema(`api#/components/schemas/${schema}`)!
  if (!validate(value)) throw new Error(`Response breaks the ${schema} contract: ${ajv.errorsText(validate.errors)}`)
}

/** PGlite by default; TEST_DB=neon runs the same tests on a real server in a throwaway schema. */
async function openDb(): Promise<{ db: Db; close: () => Promise<void> }> {
  if (process.env.TEST_DB === 'neon') {
    const schema = `test_${newId().replaceAll('-', '')}`
    // The direct host: DDL in one script, without the pooler in between.
    const pool = new pg.Pool({ connectionString: databaseUrl().replace('-pooler.', '.'), max: 5 })
    const client = await pool.connect()
    try {
      await client.query(`begin; create schema ${schema}; set local search_path to ${schema}; ${SCHEMA}; commit`)
    } finally {
      client.release()
    }
    return {
      db: poolDb(pool, schema),
      close: async () => {
        await pool.query(`drop schema ${schema} cascade`)
        await pool.end()
      },
    }
  }
  const lite = new PGlite()
  await lite.exec(SCHEMA)
  const tx: Db['tx'] = (fn) =>
    lite.transaction((t) => fn({ query: async (text, params) => (await t.query(text, params as any[])).rows as any })) as any
  return { db: { tx, query: (text, params) => tx((q) => q.query(text, params)) }, close: () => lite.close() }
}

export const API_KEY = 'test_key_demo'
export const WEBHOOK_SECRET = 'whsec_test_merchant'
export const SIMULATOR_SECRET = 'whsec_test_simulator'

export interface MerchantNotification {
  url: string
  headers: Headers
  raw: string
  body: any
}

export async function createHarness() {
  const { db, close } = await openDb()
  let time = new Date('2026-12-17T10:00:00Z').getTime()
  const state = {
    /** Makes the internal event bus fail (UC001-AC-010). */
    busDown: false,
    /** Status the fake merchant answers with. */
    merchantStatus: 200,
    /** Lets a test break one SQL statement (UC001-AC-009). */
    failSql: null as RegExp | null,
  }
  const published: string[] = []
  const notifications: MerchantNotification[] = []

  const guarded: Db = {
    query: (text, params) => guarded.tx((q) => q.query(text, params)),
    tx: (fn) =>
      db.tx((q) =>
        fn({
          query: (text, params) => {
            if (state.failSql?.test(text)) return Promise.reject(new Error('injected database failure'))
            return q.query(text, params)
          },
        }),
      ),
  }

  const runtime = createRuntime({
    db: guarded,
    simulatorSecret: SIMULATOR_SECRET,
    now: () => new Date(time),
    publish: async (event) => {
      if (state.busDown) throw new Error('bus unavailable')
      published.push(event.event_type)
    },
    send: async (request) => {
      const raw = await request.text()
      notifications.push({ url: request.url, headers: request.headers, raw, body: JSON.parse(raw) })
      return new Response(null, { status: state.merchantStatus })
    },
  })

  async function addMerchant(overrides: Record<string, unknown> = {}, key = API_KEY) {
    const row: Record<string, unknown> = {
      id: newId(),
      name: 'Demo shop',
      status: 'ACTIVE',
      api_key_hash: await sha256(key),
      enabled_psps: ['simulator'],
      supported_currencies: ['EUR'],
      supported_payment_methods: ['card'],
      min_amount: 50,
      max_amount: 1_000_000,
      allowed_return_url_hosts: ['shop.test'],
      webhook_url: 'https://shop.test/webhooks',
      webhook_secret: WEBHOOK_SECRET,
      ...overrides,
    }
    const columns = Object.keys(row)
    await db.query(
      `insert into merchants (${columns.join(',')}) values (${columns.map((_, i) => `$${i + 1}`).join(',')})`,
      Object.values(row),
    )
    return row.id as string
  }
  const merchantId = await addMerchant()

  let keys = 0
  async function call(
    method: 'GET' | 'POST',
    path: string,
    options: { body?: unknown; key?: string | null; apiKey?: string; headers?: Record<string, string> } = {},
  ) {
    const headers: Record<string, string> = { Authorization: `Bearer ${options.apiKey ?? API_KEY}`, ...options.headers }
    if (method === 'POST' && options.key !== null) headers['Idempotency-Key'] = options.key ?? `auto-${++keys}`
    const response = await runtime.app.request(path, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    })
    const body: any = await response.json()
    if (path.startsWith('/v1/')) {
      if (path.endsWith('/events') && response.ok) body.data.forEach((e: unknown) => assertMatches('Event', e))
      else assertMatches(body.error_code ? 'Error' : 'Payment', body)
    }
    return { status: response.status, headers: response.headers, body }
  }

  const browserInfo = {
    accept_header: 'text/html', color_depth: 24, java_enabled: false, javascript_enabled: true,
    language: 'en-US', screen_height: 1080, screen_width: 1920, time_zone_offset: 0, user_agent: 'test-agent',
  }
  const paymentBody = (overrides: Record<string, unknown> = {}) => ({
    amount: 10000,
    currency: 'EUR',
    payment_method: 'card',
    order_id: 'order-1001',
    processing_mode: 'CREATE_ONLY',
    payment_method_details: { token: 'pm_test_success' },
    // Harmless for tokens that never need it; present so 3DS tests need not repeat it.
    return_url: 'https://shop.test/return',
    browser_info: browserInfo,
    ...overrides,
  })

  /** A payment waiting to be processed, with the given simulator behaviour. */
  async function newPayment(token = 'pm_test_success') {
    const { body } = await call('POST', '/v1/payments', { body: paymentBody({ payment_method_details: { token } }) })
    return body.payment_id as string
  }

  return {
    db,
    runtime,
    state,
    published,
    notifications,
    merchantId,
    addMerchant,
    call,
    paymentBody,
    newPayment,
    process: (paymentId: string, options: Parameters<typeof call>[2] = {}) =>
      call('POST', `/v1/payments/${paymentId}/process`, options),
    get: async (paymentId: string) => (await call('GET', `/v1/payments/${paymentId}`)).body,
    rows: (table: string, where = 'true') => db.query(`select * from ${table} where ${where}`),
    attempts: (paymentId: string) =>
      db.query(`select * from payment_attempts where payment_id = $1 order by attempt_number`, [parseId('pay', paymentId)]),
    transactions: (paymentId: string) =>
      db.query(`select * from transactions where payment_id = $1 order by created_at`, [parseId('pay', paymentId)]),
    advance: (ms: number) => (time += ms),
    tick: () => runtime.tick('https://gateway.test'),
    close,
  }
}

export type Harness = Awaited<ReturnType<typeof createHarness>>
