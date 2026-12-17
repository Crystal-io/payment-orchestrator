# PSP Status Mapping

## 1. Test tokens

The merchant sends a platform token. The adapter translates it. Stripe values are Stripe's published test PaymentMethods ([docs.stripe.com/testing](https://docs.stripe.com/testing)); they were verified against the real test API in December 2026 while the adapter was built.

| Platform token | Stripe | Simulator behaviour |
| --- | --- | --- |
| `pm_test_success` | `pm_card_visa` | Success |
| `pm_test_3ds_required` | `pm_card_threeDSecure2Required` | Challenge, then a webhook completes it |
| `pm_test_3ds_frictionless` | — | Authenticated without a challenge |
| `pm_test_exemption_accepted` | — | Success, `EXEMPTION_ACCEPTED` |
| `pm_test_3ds_auth_failed` | — | Challenge, then a webhook reports authentication failure |
| `pm_test_3ds_abandoned` | — | Challenge, no webhook ever: only status sync can resolve it |
| `pm_test_3ds_webhook_duplicate` | — | Challenge, completion webhook sent twice |
| `pm_test_decline` | `pm_card_visa_chargeDeclined` | Hard decline |
| `pm_test_insufficient_funds` | `pm_card_visa_chargeDeclinedInsufficientFunds` | Decline, insufficient funds |
| `pm_test_expired_card` | `pm_card_chargeDeclinedExpiredCard` | Decline, expired card |
| `pm_test_pending` | — | Pending, webhook later |
| `pm_test_timeout` | — | No response (status sync resolves it) |
| `pm_test_webhook_duplicate` | — | Sends the final webhook twice |
| `pm_test_webhook_out_of_order` | — | Sends the final webhook before the processing one |
| `pm_test_webhook_missing` | — | Sends no webhook, status query answers |

A token without a Stripe value is supported by the simulator only, and routing excludes Stripe for it. The 3DS and exemption tokens (`docs/03_core_domain/` calls these "may require 3DS", `src/core/three-ds.ts`) make `return_url` and `browser_info` mandatory before processing (UC-003 AF-008).

27 acceptance criteria are tested against the simulator, which can be told exactly what each criterion needs. The Stripe adapter was checked by hand against the live test API and through a real `wrangler dev` + Stripe CLI round trip (`docs/10_quality/traceability_matrix.md`); it has no tests of its own yet, since exercising a real 3DS challenge means driving a browser through Stripe's hosted authentication page.

"Provider down" is not a token. It is a switch in the simulator, so the same payment can fail over to Stripe (stage 3).

## 2. Stripe PaymentIntent → platform

Checked facts, not assumptions: `payment_method_types` is rejected by the current API (dynamic payment methods replaced it); a synchronous decline at `confirm=true` comes back as an **HTTP 402** with an `error` object, not a 200 body; 3DS yields a synchronous `requires_action` with `next_action.redirect_to_url.url`, a page with "Complete"/"Fail" buttons in test mode, and the completion arrives only as a webhook afterwards; the webhook signature header carries `t=…,v1=…,v0=…` (verification must accept extra fields, in any order).

| PaymentIntent / result | Attempt | Payment | Note |
| --- | --- | --- | --- |
| `succeeded` | `SUCCEEDED` | `SUCCEEDED` | |
| `requires_action`, `next_action.type = redirect_to_url` | `REQUIRES_ACTION` | `REQUIRES_ACTION` | `REDIRECT` |
| HTTP 402 `card_error` | `FAILED` | `FAILED` | Code from `error.decline_code` |
| Webhook: `payment_intent.requires_payment_method`-equivalent after a failed challenge | `FAILED` | `FAILED` | `error.code = payment_intent_authentication_failure` → `AUTHENTICATION_FAILED` |
| `canceled` | `FAILED` | `FAILED` | |
| Connection refused, DNS, connect timeout | `FAILED` | failover or `FAILED` | `PSP_UNAVAILABLE` |
| `401`/`403`, or an `invalid_request_error` (an adapter bug, not a decline) | `FAILED` | failover or `FAILED` | `PSP_CONFIGURATION_ERROR` |
| Read timeout, `5xx`, unreadable body | `PENDING_UNKNOWN` | `PROCESSING` | Status sync: `GET /v1/payment_intents/{id}` |

The PaymentIntent carries `metadata.payment_attempt_id` and is created with `Idempotency-Key: pop_attempt_{payment_attempt_id}`.

## 3. Simulator → platform

`succeeded`, `processing`, `requires_action`, `failed` map as the Stripe rows above. `{"down": true}` is `PSP_UNAVAILABLE` (failover allowed). A timeout token commits the charge, then raises after commit without replying — the same shape as a real lost response.

## 4. Decline codes

| Provider decline code | `failure.code` | Category |
| --- | --- | --- |
| `insufficient_funds` | `INSUFFICIENT_FUNDS` | Customer / payment method |
| `expired_card` | `EXPIRED_CARD` | Customer / payment method |
| `stolen_card`, `lost_card` | `STOLEN_CARD` | Customer / payment method |
| `do_not_honor` | `DO_NOT_HONOR` | Customer / payment method |
| `authentication_failed` (simulator), `payment_intent_authentication_failure` (Stripe) | `AUTHENTICATION_FAILED` | Customer authentication |
| `authentication_expired` (platform, not a PSP code) | `AUTHENTICATION_EXPIRED` | Customer authentication |
| anything else | `CARD_DECLINED` | Customer / payment method |
