// Walks payments through a running platform: `npm run dev` in one terminal, then `npm run smoke`.
import { envValue } from './env.ts'

const base = process.env.BASE_URL ?? 'http://localhost:8787'
const apiKey = envValue('DEMO_API_KEY')
if (!apiKey) throw new Error('DEMO_API_KEY is not set (npm run setup:local)')

async function call(method: 'GET' | 'POST', path: string, body?: unknown, key?: string) {
  const response = await fetch(base + path, {
    method,
    headers: {
      authorization: `Bearer ${apiKey}`,
      ...(body !== undefined && { 'content-type': 'application/json' }),
      ...(key && { 'idempotency-key': key }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, replayed: response.headers.get('idempotent-replayed') === 'true', body: (await response.json()) as any }
}

const run = crypto.randomUUID().slice(0, 8)
const payment = (token: string, mode: string) => ({
  amount: 1999,
  currency: 'EUR',
  payment_method: 'card',
  order_id: `smoke-${run}-${token}`,
  processing_mode: mode,
  payment_method_details: { token },
})
const failures: string[] = []
const expect = (what: string, actual: unknown, wanted: unknown) => {
  const ok = JSON.stringify(actual) === JSON.stringify(wanted)
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}: ${JSON.stringify(actual)}`)
  if (!ok) failures.push(what)
}

// 1. Create, then process: the PSP answers at once.
const created = await call('POST', '/v1/payments', payment('pm_test_success', 'CREATE_ONLY'), `${run}-create`)
expect('create', [created.status, created.body.status], [201, 'CREATED'])
const id = created.body.payment_id
const processed = await call('POST', `/v1/payments/${id}/process`, {}, `${run}-process`)
expect('process', [processed.status, processed.body.status], [200, 'SUCCEEDED'])
const again = await call('POST', `/v1/payments/${id}/process`, {}, `${run}-process`)
expect('same key again', [again.status, again.replayed, again.body.status], [200, true, 'SUCCEEDED'])

// 2. Automatic processing; the PSP answers later by a signed webhook.
const auto = await call('POST', '/v1/payments', payment('pm_test_pending', 'AUTO_PROCESS'), `${run}-auto`)
let status = auto.body.status
for (let i = 0; i < 30 && !['SUCCEEDED', 'FAILED'].includes(status); i++) {
  await new Promise((resolve) => setTimeout(resolve, 1000))
  status = (await call('GET', `/v1/payments/${auto.body.payment_id}`)).body.status
}
expect('automatic processing with a late webhook', status, 'SUCCEEDED')

// 3. A decline.
const declined = await call('POST', '/v1/payments', payment('pm_test_insufficient_funds', 'CREATE_ONLY'), `${run}-decline`)
const result = await call('POST', `/v1/payments/${declined.body.payment_id}/process`, {}, `${run}-decline-process`)
expect('decline', [result.body.status, result.body.failure?.code], ['FAILED', 'INSUFFICIENT_FUNDS'])

const events = await call('GET', `/v1/payments/${auto.body.payment_id}/events`)
console.log('events of the automatic payment:', events.body.data.map((e: any) => e.event_type).join(' > '))

if (failures.length) {
  console.log(`${failures.length} check(s) failed`)
  process.exit(1)
}
console.log('all checks passed')
