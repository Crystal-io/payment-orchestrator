import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

/** The `.env` inside the repository, or the one next to it. Both stay out of git. */
export function envFile(): string {
  const candidates = [join(root, '.env'), join(root, '..', '.env')]
  return candidates.find((path) => existsSync(path)) ?? candidates[0]!
}

function fileValues(): Record<string, string> {
  const path = envFile()
  if (!existsSync(path)) return {}
  const values: Record<string, string> = {}
  for (const line of readFileSync(path, 'utf8').replace(/^﻿/, '').split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
    if (match?.[2]) values[match[1]!] = match[2].replace(/^(['"])(.*)\1$/, '$2')
  }
  return values
}

/** From the environment first, then from `.env`. Values are never printed. */
export function envValue(name: string): string | undefined {
  return process.env[name] || fileValues()[name]
}

export function databaseUrl(): string {
  const url = envValue('DATABASE_URL')
  if (!url) throw new Error('DATABASE_URL is not set (environment variable or .env file)')
  return url
}

/** Neon: the direct host instead of the connection pooler, for schema changes and tests. */
export const directDatabaseUrl = (): string => databaseUrl().replace('-pooler.', '.')
