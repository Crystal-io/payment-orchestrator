# PSP Status Mapping

## 1. Test tokens

The merchant sends a platform token. The adapter translates it. Stripe values are Stripe's published test PaymentMethods ([docs.stripe.com/testing](https://docs.stripe.com/testing)); they are verified against the test account when the adapter is built.

| Platform token | Stripe | Simulator behaviour |
| --- | --- | --- |
| `pm_test_success` | `pm_card_visa` | Success |
| `pm_test_3ds_required` | `pm_card_threeDSecure2Required` | Challenge, then webhook |
| `pm_test_3ds_frictionless` | — | Authenticated without challenge |
| `pm_test_exemption_accepted` | — | Success, `EXEMPTION_ACCEPTED` |
| `pm_test_decline` | `pm_card_visa_chargeDeclined` | Hard decline |
| `pm_test_insufficient_funds` | `pm_card_visa_chargeDeclinedInsufficientFunds` | Decline, insufficient funds |
| `pm_test_expired_card` | `pm_card_chargeDeclinedExpiredCard` | Decline, expired card |
| `pm_test_pending` | — | Pending, webhook later |
| `pm_test_timeout` | — | No response |
| `pm_test_webhook_duplicate` | — | Sends the final webhook twice |
| `pm_test_webhook_out_of_order` | — | Sends the final webhook before the processing one |
| `pm_test_webhook_missing` | — | Sends no webhook, status query answers |

A token without a Stripe value is supported by the simulator only, and routing excludes Stripe for it.

The simulator does not support the three 3DS and exemption tokens yet (stage 2).

"Provider down" is not a token. It is a switch in the simulator, so the same payment can fail over to Stripe.

## 2. Stripe PaymentIntent → platform

| PaymentIntent / result | Attempt | Payment | Note |
| --- | --- | --- | --- |
| `succeeded` | `SUCCEEDED` | `SUCCEEDED` | |
| `processing` | `PENDING` | `PROCESSING` | |
| `requires_action` | `REQUIRES_ACTION` | `REQUIRES_ACTION` | `next_action.redirect_to_url` → `REDIRECT` |
| `requires_payment_method` after a decline | `FAILED` | `FAILED` | Code from `decline_code` |
| `requires_payment_method` after failed 3DS | `FAILED` | `FAILED` | `AUTHENTICATION_FAILED` |
| `canceled` | `FAILED` | `FAILED` | |
| Connection refused, DNS, connect timeout | `FAILED` | failover or `FAILED` | `PSP_UNAVAILABLE` |
| Authentication or configuration rejection (`401`, `403`) | `FAILED` | failover or `FAILED` | `PSP_CONFIGURATION_ERROR` |
| Read timeout, `5xx`, unreadable body, idempotency conflict | `PENDING_UNKNOWN` | `PROCESSING` | Status sync |

The PaymentIntent carries `metadata.payment_attempt_id` and is created with `Idempotency-Key: pop_attempt_{payment_attempt_id}`.

## 3. Simulator → platform

`succeeded`, `processing`, `requires_action`, `failed` map as the Stripe rows above. `503` with `{"executed": false}` is `PSP_UNAVAILABLE` (failover allowed). Any other `5xx` is unknown.

## 4. Decline codes

| Provider decline code | `failure.code` |
| --- | --- |
| `insufficient_funds` | `INSUFFICIENT_FUNDS` |
| `expired_card` | `EXPIRED_CARD` |
| `stolen_card`, `lost_card` | `STOLEN_CARD` |
| `do_not_honor` | `DO_NOT_HONOR` |
| anything else | `CARD_DECLINED` |
