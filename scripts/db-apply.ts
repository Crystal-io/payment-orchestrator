// Creates the tables in an empty database.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { directDatabaseUrl } from './env.ts'

const sql = (name: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../db', name), 'utf8')
const client = new pg.Client({ connectionString: directDatabaseUrl() })
await client.connect()
try {
  const { rows } = await client.query(`select to_regclass('public.payments') as found`)
  if (rows[0].found) throw new Error('The tables already exist, nothing changed')
  await client.query(`begin; ${sql('schema.sql')}; ${sql('simulator.sql')}; commit`)
  console.log('Schema applied')
} finally {
  await client.end()
}
