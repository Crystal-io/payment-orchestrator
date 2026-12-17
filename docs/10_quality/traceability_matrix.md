# Traceability Matrix

27 acceptance criteria, 27 automated tests. A test is named after its criterion. The result column is filled only from a real test run.

Last run: 2026-12-17, embedded PostgreSQL (PGlite). **17 of 27 criteria pass.**

## UC-001 Create Payment

| Criterion | Summary | Contract | Schema guarantee | Result |
| --- | --- | --- | --- | --- |
| UC001-AC-001 | Successful creation, `CREATED` | `POST /v1/payments` 201 | `payments`, `idempotency_records` | Passed |
| UC001-AC-002 | Same key, same payload | 200, `Idempotent-Replayed` | Unique creation key | Passed |
| UC001-AC-003 | Same key, other payload | 409 `IDEMPOTENCY_PAYLOAD_MISMATCH` | `request_hash` | Passed |
| UC001-AC-004 | Unsupported currency | 422 `UNSUPPORTED_CURRENCY` | `merchants.supported_currencies` | Passed |
| UC001-AC-005 | Inactive merchant | 403 `MERCHANT_NOT_ACTIVE` | `merchants.status` | Passed |
| UC001-AC-006 | `CREATE_ONLY` makes no attempt | `processing_mode`, status `CREATED` | No `payment_attempts` row | Passed |
| UC001-AC-007 | `AUTO_PROCESS` requests processing | Event `payment.processing_requested` | `outbox_events` | Passed |
| UC001-AC-008 | Rate limit | 429 `RATE_LIMITED` | `merchants.rate_limit_per_second` | Passed |
| UC001-AC-009 | Atomic persistence | 500 `INTERNAL_ERROR` | One transaction | Passed |
| UC001-AC-010 | Publishing fails, payment stays | 201, later publish | `outbox_events.next_publish_at` | Passed |

## UC-002 Payment Processing

| Criterion | Summary | Contract | Schema guarantee | Result |
| --- | --- | --- | --- | --- |
| UC002-AC-001 | Successful processing | `POST .../process` 200 `SUCCEEDED` | Attempt, decision, transaction | Passed |
| UC002-AC-002 | Duplicate processing request | Stored response replayed | Unique processing key | Passed |
| UC002-AC-003 | PSP pending | `PROCESSING`, `PSP_ASYNC_PROCESSING` | Attempt `PENDING` | Passed |
| UC002-AC-004 | Hard decline, no failover | `FAILED` with `failure` | One attempt | Passed |
| UC002-AC-005 | Timeout, result unknown | `PROCESSING`, `PSP_RESPONSE_TIMEOUT` | Attempt `PENDING_UNKNOWN`, `next_sync_at` | Passed |
| UC002-AC-006 | No route | 422 `NO_ROUTE_AVAILABLE` | No attempt | Passed |
| UC002-AC-007 | Active attempt exists | 200 with current state | `one_active_attempt` | Passed |

## UC-003 Payment with 3DS

| Criterion | Summary | Contract | Schema guarantee | Result |
| --- | --- | --- | --- | --- |
| UC003-AC-001 | Frictionless success | `authentication.flow = FRICTIONLESS` | Transaction `authentication_result` | Not run |
| UC003-AC-002 | Challenge required | `REQUIRES_ACTION`, `next_action.expires_at` | `authentication_sessions` | Not run |
| UC003-AC-003 | Challenge succeeds by webhook | `POST /webhooks/psp/{psp_code}` | Signed, unique event | Not run |
| UC003-AC-004 | Authentication fails | `AUTHENTICATION_FAILED` | One attempt, no failover | Not run |
| UC003-AC-005 | Customer abandons | `AUTHENTICATION_EXPIRED` | Session `EXPIRED`, source `PLATFORM` | Not run |
| UC003-AC-006 | Duplicate request during 3DS | Same `next_action` | Stored response | Not run |
| UC003-AC-007 | Duplicate webhook | 200, no change | Unique `(psp, psp_event_id)` | Not run |
| UC003-AC-008 | Missing authentication context | 422 `MISSING_AUTHENTICATION_CONTEXT` | No attempt | Not run |
| UC003-AC-009 | No 3DS-capable route | 422 `NO_3DS_CAPABLE_ROUTE_AVAILABLE` | No attempt | Not run |
| UC003-AC-010 | Timeout during 3DS start | `PROCESSING` | Attempt `PENDING_UNKNOWN` | Not run |

Tests run against the simulator, which can be told to behave as each criterion needs. The Stripe adapter gets separate integration tests in test mode.

Failover (UC-002 AF-003) has no acceptance criterion of its own. It gets its own tests and is not counted in the 27.
