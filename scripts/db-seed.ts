// Creates one demo merchant. DEMO_API_KEY comes from the environment or .env; only its hash is stored.
import pg from 'pg'
import { sha256 } from '../src/core/crypto.ts'
import { newId } from '../src/core/ids.ts'
import { directDatabaseUrl, envValue } from './env.ts'

const apiKey = envValue('DEMO_API_KEY')
if (!apiKey || apiKey.length < 16) throw new Error('Set DEMO_API_KEY to at least 16 characters (npm run setup:local)')

const client = new pg.Client({ connectionString: directDatabaseUrl() })
await client.connect()
try {
  const { rowCount } = await client.query(
    `insert into merchants (id, name, status, api_key_hash, enabled_psps, supported_currencies,
       supported_payment_methods, min_amount, max_amount, allowed_return_url_hosts, webhook_url, webhook_secret)
     values ($1, 'Demo shop', 'ACTIVE', $2, '{simulator}', '{EUR}', '{card}', 50, 1000000, '{localhost}', $3, $4)
     on conflict (api_key_hash) do nothing`,
    [newId(), await sha256(apiKey), envValue('MERCHANT_WEBHOOK_URL') ?? null, envValue('MERCHANT_WEBHOOK_SECRET') ?? null],
  )
  console.log(rowCount ? 'Demo merchant created' : 'A merchant with this key already exists')
} finally {
  await client.end()
}
