# Event Catalog

Internal domain events. They are written to the outbox in the same database transaction as the state change (UC-002 BR-PP-015) and published at least once.

## Envelope

The `Event` schema in [openapi.yaml](../api/openapi.yaml): `event_id`, `event_type`, `occurred_at`, `merchant_id`, `payment_id`, `payment_attempt_id`, `routing_decision_id`, `authentication_session_id`, `correlation_id`, `causation_id`, `trace_id`, `schema_version`, `data`. Identifiers that do not apply are omitted.

## Events

| Event | When | Use case | Sent to merchant |
| --- | --- | --- | --- |
| `payment.created` | Payment persisted | UC-001 | No |
| `payment.processing_requested` | Created with `AUTO_PROCESS` | UC-001 | No |
| `payment.creation_rejected` | Business rules rejected the request (optional) | UC-001 | No |
| `payment.processing_started` | Payment enters `PROCESSING` | UC-002, UC-003 | No |
| `payment.processing_unknown` | PSP result unknown | UC-002, UC-003 | No |
| `payment.processing_failed` | No route, processing cannot start | UC-002, UC-003 | No |
| `payment.requires_action` | Payment enters `REQUIRES_ACTION` | UC-002, UC-003 | **Yes** |
| `payment.succeeded` | Payment `SUCCEEDED` | UC-002, UC-003 | **Yes** |
| `payment.failed` | Payment `FAILED` | UC-002, UC-003 | **Yes** |
| `routing_decision.created` | PSP selected | UC-002, UC-003 | No |
| `payment_attempt.created` | Attempt persisted | UC-002, UC-003 | No |
| `payment_attempt.processing_started` | PSP call starts | UC-002, UC-003 | No |
| `payment_attempt.pending` | Waiting for the PSP | UC-002, UC-003 | No |
| `payment_attempt.requires_action` | Waiting for the customer | UC-003 | No |
| `payment_attempt.succeeded` | Attempt `SUCCEEDED` | UC-002, UC-003 | No |
| `payment_attempt.failed` | Attempt `FAILED` | UC-002, UC-003 | No |
| `transaction.created` | PSP result persisted | UC-002, UC-003 | No |
| `authentication_session.created` | 3DS session opened | UC-003 | No |
| `authentication_session.completed` | Authentication succeeded | UC-003 | No |
| `authentication_session.failed` | Authentication failed | UC-003 | No |
| `authentication_session.expired` | Session expired | UC-003 | No |

Payloads never contain card data, authentication payloads, API keys or secrets.

`payment.created` additionally carries in `data`: `amount`, `currency`, `payment_method`, `processing_mode`, `idempotency_key`.
