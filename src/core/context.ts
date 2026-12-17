import type { Db } from '../db/db.ts'
import type { PspAdapter } from '../psp/types.ts'
import type { EventEnvelope } from './events.ts'

export interface Context {
  db: Db
  now: () => Date
  psps: PspAdapter[]
  /** Internal event bus. May fail: the outbox retries. */
  publish: (event: EventEnvelope) => Promise<void>
  /** Used for merchant webhooks. */
  send: (request: Request) => Promise<Response>
  /** PSP code -> webhook signing secret. */
  webhookSecrets: Record<string, string>
}
