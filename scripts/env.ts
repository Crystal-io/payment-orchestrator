import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

/** From the environment, or from a `.env` in the repository or next to it. The value is never printed. */
export function databaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL
  for (const path of ['../.env', '../../.env']) {
    const file = join(here, path)
    if (!existsSync(file)) continue
    const line = /^\s*DATABASE_URL\s*=\s*(.+?)\s*$/m.exec(readFileSync(file, 'utf8'))
    if (line) return line[1]!.replace(/^(['"])(.*)\1$/, '$2')
  }
  throw new Error('DATABASE_URL is not set (environment variable or .env file)')
}
