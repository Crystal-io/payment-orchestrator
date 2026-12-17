# Database Schema

The executable schema is [db/schema.sql](../../db/schema.sql) (PostgreSQL 15+).

```mermaid
erDiagram
    merchants ||--o{ payments : owns
    payments ||--o{ routing_decisions : has
    routing_decisions ||--|| payment_attempts : selects
    payments ||--o{ payment_attempts : has
    payment_attempts ||--o| authentication_sessions : may_open
    payment_attempts ||--o{ transactions : records
    payment_attempts ||--o{ psp_webhook_events : receives
    merchants ||--o{ idempotency_records : scopes
    payments ||--o{ outbox_events : emits
    outbox_events ||--o| merchant_webhook_deliveries : delivers
    payments ||--o{ payment_status_history : logs
```

## Guarantees held by the database

| Requirement | How |
| --- | --- |
| One payment per creation key (UC-001 BR-008, BR-009) | Unique key on `idempotency_records`, `request_hash` compared |
| Payment and idempotency record together (BR-011) | One transaction; a creation record requires `payment_id` |
| One active attempt per payment (BR-PP-001) | Partial unique index `one_active_attempt` |
| Never two successful attempts | Partial unique index `one_successful_attempt` |
| One PSP idempotency key per attempt (BR-PP-010) | Unique `psp_idempotency_key` |
| Duplicate PSP webhook changes nothing (BR-3DS-014) | Unique `(psp, psp_event_id)` and `transactions.dedupe_key` |
| Transactions and routing decisions never change (BR-PP-004) | Triggers reject `UPDATE` and `DELETE` |
| Only allowed status transitions | Triggers on `payments` and `payment_attempts` |
| State change and event together (BR-PP-015) | `outbox_events` written in the same transaction |
| One merchant notification per event | Unique `outbox_event_id` |

## Notes

- Identifiers are UUIDs. The API shows them with a prefix: `pay_`, `pa_`, `rd_`, `txn_`, `evt_`, `auths_`.
- The routing decision is inserted before its attempt, so the link is stored on the attempt (`routing_decision_id`) and read the other way for the decision.
- Amounts are integers in minor units.
- No table holds card numbers. `webhook_secret` and `api_key_hash` hold test values only; API keys are stored hashed.
- `rate_limit_windows` counts requests per merchant and second.
- The simulator keeps its own tables ([db/simulator.sql](../../db/simulator.sql)); the platform never reads them.
