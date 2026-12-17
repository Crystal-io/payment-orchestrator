# Status Model

This document is the single source of truth for every status in the platform. Use cases, UML diagrams, the API contract and the database schema use these names and no others.

## 1. Payment

```mermaid
stateDiagram-v2
    [*] --> CREATED
    CREATED --> PROCESSING: attempt created
    CREATED --> FAILED: automatic processing cannot start
    PROCESSING --> REQUIRES_ACTION: PSP asks for 3DS / redirect
    PROCESSING --> SUCCEEDED: PSP confirms
    PROCESSING --> FAILED: declined, or all attempts failed
    REQUIRES_ACTION --> PROCESSING: action done, result not final yet
    REQUIRES_ACTION --> SUCCEEDED: PSP confirms
    REQUIRES_ACTION --> FAILED: authentication failed or expired
    FAILED --> SUCCEEDED: late success after expiry (only exception)
    SUCCEEDED --> [*]
    FAILED --> [*]
```

| Status | Meaning | Terminal |
| --- | --- | --- |
| `CREATED` | Payment is stored, no PSP has been contacted | No |
| `PROCESSING` | An attempt is running, or its result is not known yet | No |
| `REQUIRES_ACTION` | The customer must complete 3DS or a redirect | No |
| `SUCCEEDED` | The money has been collected (authorization and capture in one step) | Yes |
| `FAILED` | The payment will not be collected | Yes, with one exception below |

### The one exception to terminal states

A payment that is `FAILED` with `failure.code = AUTHENTICATION_EXPIRED` may move to `SUCCEEDED` when the PSP reports success with a signed webhook or a status sync, and the payment has no other successful attempt. The same applies to its attempt.

**Why:** the customer may have been charged. Showing `FAILED` while the money is taken is the worse error. The platform verifies with the PSP before expiring a session, so this path is rare.

### Unknown results are not a payment status

When the platform does not know what the PSP did, the payment stays `PROCESSING` with a `pending_reason`, and the attempt is `PENDING_UNKNOWN`. Status sync resolves it. If it is still unresolved after 24 hours, the payment keeps `PROCESSING` and gets `requires_review = true`.

**Why:** a terminal "unknown" status would forbid the later, legitimate transition to `SUCCEEDED` or `FAILED`.

| `pending_reason` | When |
| --- | --- |
| `PSP_ASYNC_PROCESSING` | The PSP accepted the request and will report the result later |
| `PSP_RESPONSE_TIMEOUT` | The request was sent, no usable response came back |
| `AWAITING_PSP_AUTHENTICATION_RESULT` | The customer acted, the PSP has not reported the result |

## 2. Payment Attempt

| Status | Meaning | Active |
| --- | --- | --- |
| `CREATED` | Persisted, PSP not called yet | Yes |
| `PROCESSING` | PSP call in progress | Yes |
| `PENDING` | PSP accepted, final result later | Yes |
| `REQUIRES_ACTION` | Waiting for the customer | Yes |
| `PENDING_UNKNOWN` | Result unknown | Yes |
| `SUCCEEDED` | PSP confirmed success | No |
| `FAILED` | PSP declined, or the request was certainly not executed | No |

A payment has at most one active attempt and at most one successful attempt.

Allowed transitions:

| From | To |
| --- | --- |
| `CREATED` | `PROCESSING`, `FAILED` |
| `PROCESSING` | `PENDING`, `REQUIRES_ACTION`, `PENDING_UNKNOWN`, `SUCCEEDED`, `FAILED` |
| `PENDING` | `REQUIRES_ACTION`, `PENDING_UNKNOWN`, `SUCCEEDED`, `FAILED` |
| `REQUIRES_ACTION` | `PENDING`, `PENDING_UNKNOWN`, `SUCCEEDED`, `FAILED` |
| `PENDING_UNKNOWN` | `PENDING`, `REQUIRES_ACTION`, `SUCCEEDED`, `FAILED` |
| `FAILED` | `SUCCEEDED` (late success after expiry only) |

## 3. How attempt status drives payment status

| Latest attempt | Payment |
| --- | --- |
| `CREATED`, `PROCESSING`, `PENDING`, `PENDING_UNKNOWN` | `PROCESSING` |
| `REQUIRES_ACTION` | `REQUIRES_ACTION` |
| `SUCCEEDED` | `SUCCEEDED` |
| `FAILED`, failover allowed and a next PSP exists | `PROCESSING` |
| `FAILED`, otherwise | `FAILED` |

## 4. Other statuses

| Object | Statuses |
| --- | --- |
| Transaction (append-only event) | `PENDING`, `SUCCESS`, `FAILED` |
| Authentication session | `ACTIVE`, `COMPLETED`, `FAILED`, `EXPIRED` |
| Idempotency record | `IN_PROGRESS`, `COMPLETED`, `FAILED_RETRYABLE` |
| Merchant notification delivery | `PENDING`, `DELIVERED`, `EXHAUSTED` |

Transaction types in this release: `AUTHENTICATION`, `SALE`.

## 5. Failure codes

| `failure.code` | `failure.category` | Failover allowed |
| --- | --- | --- |
| `CARD_DECLINED` | `CUSTOMER_PAYMENT_METHOD` | No |
| `INSUFFICIENT_FUNDS` | `CUSTOMER_PAYMENT_METHOD` | No |
| `EXPIRED_CARD` | `CUSTOMER_PAYMENT_METHOD` | No |
| `STOLEN_CARD` | `CUSTOMER_PAYMENT_METHOD` | No |
| `DO_NOT_HONOR` | `CUSTOMER_PAYMENT_METHOD` | No |
| `AUTHENTICATION_FAILED` | `CUSTOMER_AUTHENTICATION` | No |
| `AUTHENTICATION_EXPIRED` | `CUSTOMER_AUTHENTICATION` | No |
| `PSP_UNAVAILABLE` | `TECHNICAL` | Yes |
| `PSP_CONFIGURATION_ERROR` | `CONFIGURATION` | Yes |
| `PSP_INVALID_REQUEST` | `TECHNICAL` | No |
| `NO_ROUTE_AVAILABLE` | `CONFIGURATION` | No |
| `MISSING_AUTHENTICATION_CONTEXT` | `CONFIGURATION` | No |

"Failover allowed" also requires that the PSP certainly did not execute the request and that no authentication session was created.

## 6. Rules

- Every transition is validated against the tables above. Anything else is rejected and logged.
- The payment row is locked (lock timeout 5 seconds) while its status changes.
- A terminal payment status is exposed only after the matching Transaction is persisted.
- Duplicate and out-of-order PSP notifications never move a status backwards.
- The customer's return to `return_url` never changes a status.

## 7. Deferred statuses

`AUTHORIZED`, `CAPTURED` and `CANCELLED` belong to separate capture and void flows. No use case in this release covers them, so they are not part of the model yet. The earlier drafts' `PENDING`, `UNKNOWN`, `AUTHORIZATION_INCOMPLETE`, `PROCESSING_ELIGIBLE`, `REQUIRES_CONFIRMATION` and `EXPIRED` payment statuses were removed: see [ADR-001](../05_architecture/architectural_decisions.md).
