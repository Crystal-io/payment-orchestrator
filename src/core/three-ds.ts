/**
 * Tokens that may need 3D Secure. Shared by routing (UC-003 AF-009, NO_3DS_CAPABLE_ROUTE_AVAILABLE)
 * and by the authentication-context check (AF-008, MISSING_AUTHENTICATION_CONTEXT): neither question
 * can be answered by "does some adapter happen to support this token" alone, because every adapter in
 * this platform that supports a card token at all is also able to run it through 3DS.
 */
const THREE_DS_TOKENS = new Set([
  'pm_test_3ds_required',
  'pm_test_3ds_frictionless',
  'pm_test_exemption_accepted',
  'pm_test_3ds_auth_failed',
  'pm_test_3ds_abandoned',
  'pm_test_3ds_webhook_duplicate',
])

export const mayRequire3ds = (token: string): boolean => THREE_DS_TOKENS.has(token)
