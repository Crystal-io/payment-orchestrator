export interface AuthorizeRequest {
  attemptId: string // public id, sent to the PSP as metadata
  idempotencyKey: string
  token: string
  amount: number
  currency: string
  /** Present only when the token may need 3DS; required for a REDIRECT/CHALLENGE next_action. */
  returnUrl?: string
}

export type AuthenticationFlow = 'FRICTIONLESS' | 'CHALLENGE' | 'REDIRECT'
export type AuthenticationResult = 'AUTHENTICATED' | 'FRICTIONLESS_AUTHENTICATED' | 'EXEMPTION_ACCEPTED' | 'AUTHENTICATION_FAILED'

export interface NextAction {
  type: 'REDIRECT' | 'SDK_CHALLENGE'
  url?: string
  method?: 'GET' | 'POST'
  sdkPayload?: Record<string, unknown>
}

/** A PSP answer translated to platform terms (docs/08_integrations/psp_status_mapping.md). */
export type PspOutcome =
  | { kind: 'succeeded'; reference: string; authenticationFlow?: AuthenticationFlow; authenticationResult?: AuthenticationResult }
  | { kind: 'declined'; reference: string; declineCode: string; authenticationFlow?: AuthenticationFlow; authenticationResult?: AuthenticationResult }
  | { kind: 'pending'; reference: string }
  // 3DS challenge or redirect: not final, waits for the customer then a webhook (UC-003 §7.2).
  | { kind: 'requires_action'; reference: string; nextAction: NextAction; authenticationFlow: 'CHALLENGE' | 'REDIRECT'; expiresAt?: Date }
  | { kind: 'unknown'; reference?: string }
  // The PSP certainly did not execute the request (ADR-005).
  | { kind: 'unavailable'; reference?: string }
  | { kind: 'config_error'; reference?: string }

/** Answer to "has the PSP reached a final result for this attempt yet?" (status sync, BR-3DS-016). */
export type StatusCheck = { final: false } | { final: true; outcome: PspOutcome }

export interface PspAdapter {
  code: 'stripe' | 'simulator'
  supports(token: string, currency: string): boolean
  authorize(request: AuthorizeRequest): Promise<PspOutcome>
  /** Asks the PSP directly, instead of waiting for a webhook. Omitted adapters are never status-synced. */
  checkStatus?(reference: string): Promise<StatusCheck>
}
