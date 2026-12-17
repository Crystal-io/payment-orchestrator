# PSP Webhook Contract (PSP → platform)

Endpoint: `POST /webhooks/psp/{psp_code}`, where `psp_code` is `stripe` or `simulator`.

Status translation: [psp_status_mapping.md](../../08_integrations/psp_status_mapping.md).

## 1. Signature

Both providers sign the raw request body: header value `t=<unix seconds>,v1=<hex>`, where `v1 = HMAC-SHA256(secret, "<t>.<raw body>")`.

| PSP | Header | Secret (environment variable) |
| --- | --- | --- |
| Stripe | `Stripe-Signature` | `STRIPE_WEBHOOK_SECRET` |
| Simulator | `Simulator-Signature` | `SIMULATOR_WEBHOOK_SECRET` |

The signature is compared in constant time before the body is parsed. A timestamp older than 5 minutes is rejected. Failure: `400 INVALID_SIGNATURE`, nothing is stored.

## 2. Stripe events

Subscribed: `payment_intent.succeeded`, `payment_intent.payment_failed`, `payment_intent.processing`, `payment_intent.requires_action`, `payment_intent.canceled`. Every other type is acknowledged with `200` and ignored.

Test mode only: an event with `livemode = true` is rejected with `400`.

Used fields: `id` (event id), `type`, `livemode`, `data.object.id` (PSP reference), `data.object.status`, `data.object.metadata.payment_attempt_id`, `data.object.amount`, `data.object.currency`, `data.object.last_payment_error`.

## 3. Simulator events

```json
{
  "id": "simevt_01",
  "type": "payment.succeeded",
  "created": 1780000000,
  "data": {
    "psp_reference": "sim_ch_01",
    "payment_attempt_id": "pa_0190f0c1a2b34c5d8e9f0a1b2c3d4e5f",
    "amount": 10000,
    "currency": "EUR",
    "authentication_result": "AUTHENTICATED",
    "decline_code": null
  }
}
```

`type`: `payment.processing`, `payment.requires_action`, `payment.succeeded`, `payment.failed`.

## 4. Processing

In one database transaction:

1. Insert into `psp_webhook_events` with key `(psp_code, id)`. On conflict it is a duplicate: answer `200`, change nothing.
2. Find the attempt by `payment_attempt_id`, then by `(psp_code, psp_reference)`. Not found: keep the row with outcome `UNMATCHED`, answer `200`.
3. Lock the payment row (5 s). On timeout roll back and answer `503`, so the PSP retries.
4. Amount or currency differ from the attempt: outcome `REJECTED`, set `requires_review`, answer `200`.
5. If the transition is not allowed by the status model (stale or out of order): outcome `IGNORED`, answer `200`.
6. Otherwise append the Transaction, update attempt, payment and authentication session, write outbox events. Outcome `APPLIED`, answer `200`.

Because step 1 is in the same transaction, a failed processing leaves no row and the retry is processed normally.

If an event carries no id, the deduplication key is `psp_reference:type:status` (UC-003 §12.3).

## 5. Precedence

| Source | Precedence |
| --- | --- |
| Signed PSP webhook, status sync | Final |
| Synchronous PSP response | Applies unless a final source already spoke |
| Customer return URL, merchant callback | Never changes state |

A failure that arrives after a success is stored and ignored. A success after `AUTHENTICATION_EXPIRED` is applied ([ADR-006](../../05_architecture/architectural_decisions.md)).

## 6. Missing webhooks

Status sync asks the PSP about active attempts that have had no news: first after 1 minute, then with growing delays up to 24 hours. After that the payment is flagged `requires_review`.
