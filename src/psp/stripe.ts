import type { AuthorizeRequest, PspAdapter, PspOutcome, StatusCheck } from './types.ts'

/**
 * docs/08_integrations/psp_status_mapping.md. Response shapes were checked against the real
 * Stripe test-mode API in December 2026 (`payment_method_types` is no longer accepted; declines at
 * confirmation come back as an HTTP 402 `error`, not a 200 body; 3DS yields a synchronous
 * `requires_action` with a `redirect_to_url` the customer completes, and a webhook afterwards).
 */
const TOKEN_TO_STRIPE_PM: Record<string, string> = {
  pm_test_success: 'pm_card_visa',
  pm_test_decline: 'pm_card_visa_chargeDeclined',
  pm_test_insufficient_funds: 'pm_card_visa_chargeDeclinedInsufficientFunds',
  pm_test_expired_card: 'pm_card_chargeDeclinedExpiredCard',
  pm_test_3ds_required: 'pm_card_threeDSecure2Required',
}

interface StripeError {
  type: string
  code?: string
  decline_code?: string
  message: string
  payment_intent?: { id: string }
}

export function createStripeAdapter(secretKey: string): PspAdapter {
  const call = async (path: string, body?: URLSearchParams, idempotencyKey?: string) => {
    const response = await fetch(`https://api.stripe.com/v1/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        authorization: `Bearer ${secretKey}`,
        ...(body && { 'content-type': 'application/x-www-form-urlencoded' }),
        ...(idempotencyKey && { 'idempotency-key': idempotencyKey }),
      },
      body,
    })
    return { ok: response.ok, status: response.status, json: (await response.json()) as any }
  }

  const authorize = async (request: AuthorizeRequest): Promise<PspOutcome> => {
    const pm = TOKEN_TO_STRIPE_PM[request.token]
    if (!pm) return { kind: 'config_error' } // routing should never pick Stripe for a token it does not map

    const body = new URLSearchParams({
      amount: String(request.amount),
      currency: request.currency.toLowerCase(),
      payment_method: pm,
      confirm: 'true',
      return_url: request.returnUrl ?? 'https://example.com/return',
      'payment_method_options[card][request_three_d_secure]': 'automatic',
      'metadata[payment_attempt_id]': request.attemptId,
    })
    const { ok, status, json } = await call('payment_intents', body, request.idempotencyKey)

    if (ok) {
      if (json.status === 'succeeded') return { kind: 'succeeded', reference: json.id }
      if (json.status === 'requires_action' && json.next_action?.type === 'redirect_to_url') {
        return {
          kind: 'requires_action', reference: json.id, authenticationFlow: 'REDIRECT',
          nextAction: { type: 'REDIRECT', url: json.next_action.redirect_to_url.url, method: 'GET' },
        }
      }
      return { kind: 'unknown', reference: json.id }
    }

    const error = json.error as StripeError | undefined
    if (status === 402 && error?.type === 'card_error') {
      return {
        kind: 'declined', reference: error.payment_intent?.id ?? '',
        declineCode: error.decline_code ?? error.code ?? 'generic_decline',
      }
    }
    if (error?.type === 'authentication_error' || error?.type === 'invalid_request_error') return { kind: 'config_error' }
    return { kind: 'unknown' }
  }

  const checkStatus = async (reference: string): Promise<StatusCheck> => {
    const { ok, json } = await call(`payment_intents/${reference}`)
    if (!ok) return { final: false }
    const status = json.status as string
    if (status === 'succeeded') return { final: true, outcome: { kind: 'succeeded', reference } }
    if (status === 'requires_payment_method' || status === 'canceled') {
      return {
        final: true,
        outcome: { kind: 'declined', reference, declineCode: json.last_payment_error?.decline_code ?? json.last_payment_error?.code ?? 'generic_decline' },
      }
    }
    return { final: false }
  }

  return {
    code: 'stripe',
    supports: (token) => token in TOKEN_TO_STRIPE_PM,
    authorize,
    checkStatus,
  }
}
