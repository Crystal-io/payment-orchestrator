export interface AuthorizeRequest {
  attemptId: string // public id, sent to the PSP as metadata
  idempotencyKey: string
  token: string
  amount: number
  currency: string
}

/** A PSP answer translated to platform terms (docs/08_integrations/psp_status_mapping.md). */
export type PspOutcome =
  | { kind: 'succeeded'; reference: string }
  | { kind: 'declined'; reference: string; declineCode: string }
  | { kind: 'pending'; reference: string }
  | { kind: 'unknown'; reference?: string }
  // The PSP certainly did not execute the request (ADR-005).
  | { kind: 'unavailable'; reference?: string }
  | { kind: 'config_error'; reference?: string }

export interface PspAdapter {
  code: 'stripe' | 'simulator'
  supports(token: string, currency: string): boolean
  authorize(request: AuthorizeRequest): Promise<PspOutcome>
}
