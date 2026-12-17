// Prepares local development: adds the missing test secrets to .env and writes .dev.vars for `wrangler dev`.
// The values are generated here and never printed.
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { databaseUrl, envFile, envValue } from './env.ts'

const generated = { SIMULATOR_WEBHOOK_SECRET: 'whsec_sim_', DEMO_API_KEY: 'pop_test_' }
const file = envFile()
for (const [name, prefix] of Object.entries(generated)) {
  if (envValue(name)) continue
  const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const separator = text === '' || text.endsWith('\n') ? '' : '\n'
  appendFileSync(file, `${separator}${name}=${prefix}${randomBytes(24).toString('hex')}\n`)
  console.log(`${name} generated in ${file}`)
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
writeFileSync(
  join(root, '.dev.vars'),
  `DATABASE_URL=${databaseUrl()}\nSIMULATOR_WEBHOOK_SECRET=${envValue('SIMULATOR_WEBHOOK_SECRET')}\n`,
)
console.log('.dev.vars written for wrangler dev')
