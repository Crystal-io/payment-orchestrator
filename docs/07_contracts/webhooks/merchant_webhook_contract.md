# Merchant Webhook Contract (platform → merchant)

## 1. Events

| Type | Sent when |
| --- | --- |
| `payment.requires_action` | The customer must complete 3DS or a redirect |
| `payment.succeeded` | The payment is collected |
| `payment.failed` | The payment will not be collected |

A payment can receive `payment.failed` and later `payment.succeeded` in one case only: see [status_model.md](../../03_core_domain/status_model.md).

## 2. Request

`POST <merchant webhook_url>` with `Content-Type: application/json`.

| Header | Value |
| --- | --- |
| `Webhook-Id` | Event id, the same on every retry |
| `Webhook-Timestamp` | Unix seconds of this delivery try |
| `Webhook-Signature` | `v1=<hex HMAC-SHA256(webhook_secret, "<timestamp>.<raw body>")>` |

```json
{
  "id": "evt_0190f0c1a2b34c5d8e9f0a1b2c3d4e5f",
  "type": "payment.succeeded",
  "schema_version": "1.0",
  "occurred_at": "2026-05-04T10:00:00Z",
  "correlation_id": "corr_123",
  "data": {
    "payment": {
      "payment_id": "pay_0190f0c1a2b34c5d8e9f0a1b2c3d4e5f",
      "status": "SUCCEEDED",
      "amount": 10000,
      "currency": "EUR",
      "order_id": "order-1001"
    }
  }
}
```

`data.payment` is the `Payment` object of [openapi.yaml](../api/openapi.yaml), as it was when the event happened (the example is shortened).

## 3. Delivery

- At least once. The merchant deduplicates by `Webhook-Id`.
- Order is not guaranteed. The merchant reads `GET /v1/payments/{id}` when it needs the current state.
- Success: any `2xx` within 5 seconds. Redirects are not followed.
- Retries after a failure: 10 s, 1 min, 5 min, 30 min, 2 h, 6 h, 24 h. Then the delivery is `EXHAUSTED` and logged.
- One event creates one delivery, so a duplicate PSP webhook cannot produce a second notification.
- `webhook_url` is set by the platform operator, not through the public API, and must be `https` outside local development.

## 4. Merchant verification

1. Recompute the signature over the raw body and compare in constant time.
2. Reject a timestamp older than 5 minutes.
3. Ignore an `id` already processed.
