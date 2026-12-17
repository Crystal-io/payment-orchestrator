# Payment Orchestration Platform

A specification of a payment orchestration backend: one API for merchants, several payment providers behind it. The goal is to build it from this specification and show with automated tests that it behaves as specified.

**Test money only.** Stripe test mode and our own PSP simulator. No card numbers are accepted, no real money moves, and this is not a service for real shops.

## Current state

Stage 1 of 3 is built: payments, idempotency, the status machine, the PSP simulator, PSP webhooks, the outbox and merchant notifications. **17 of 27 acceptance criteria pass** (all of UC-001 and UC-002), on embedded PostgreSQL: see the [traceability matrix](docs/10_quality/traceability_matrix.md). Nothing is deployed yet.

Not built yet: 3DS (UC-003) and the Stripe adapter, status sync for results that never arrive, failover to a second PSP, the public demo. Stack: [TypeScript, Cloudflare Workers, PostgreSQL on Neon](docs/05_architecture/architectural_decisions.md#adr-009-implementation-stack).

Planned order: core with the simulator → Stripe and 3DS → routing, failover and a public demo.

## Run it

Node 22 or newer.

```
npm install
npm test          # all tests, no database server needed
npm run matrix    # tests, then writes the results into the traceability matrix
```

With a PostgreSQL database (`DATABASE_URL`, from the environment or `.env`):

```
npm run db:apply  # creates the tables in an empty database
npm run db:seed   # needs DEMO_API_KEY
npm run dev       # needs DATABASE_URL and SIMULATOR_WEBHOOK_SECRET in .dev.vars
```

| Folder | Contents |
| --- | --- |
| `src/core` | Payment logic |
| `src/http` | API routes |
| `src/outbox` | Event publishing, merchant webhooks, recovery of stuck attempts |
| `src/simulator` | The PSP simulator |
| `test` | Tests, one per acceptance criterion in `test/uc` |

## Scope of this release

- Create a payment with an idempotency key, process it, retrieve it.
- 3DS with challenge, redirect and expiry.
- PSP webhooks: signed, deduplicated, safe out of order.
- Merchant webhooks with retries, through an outbox.
- Two PSPs with a static priority list and failover.

Not in this release: capture and void, refunds, antifraud, smart routing, reconciliation, merchant UI. The performance and availability figures in the use cases are [targets, not claims](docs/05_architecture/architectural_decisions.md#adr-011-performance-and-availability-figures-are-targets).

## Map of the documents

**Why and for whom**

- [Vision](docs/00_project/vision.md), [stakeholders](docs/00_project/stakeholders.md), [assumptions](docs/00_project/assumptions.md), [glossary](docs/00_project/glossary.md)
- [Problem](docs/01_discovery/problem_statement.md), [goals](docs/01_discovery/business_goals.md), [scope](docs/01_discovery/scope.md), [out of scope](docs/01_discovery/out_of_scope.md), [risks](docs/01_discovery/risks_and_constraints.md)

**Domain**

- [Status model](docs/03_core_domain/status_model.md) — the only source of status names
- [Payment](docs/03_core_domain/payment.md), [payment attempt](docs/03_core_domain/payment_attempt.md), [transaction](docs/03_core_domain/transaction.md), [routing decision](docs/03_core_domain/routing_decision.md), [merchant](docs/03_core_domain/merchant.md), [payment method](docs/03_core_domain/payment_method.md), [business rules](docs/03_core_domain/business_rules.md)

The domain documents also describe ideas beyond this release. Where they differ from the scope above or the contracts below, the contracts win.

**Use cases** (27 acceptance criteria)

| Use case | Text | Diagram |
| --- | --- | --- |
| UC-001 Create payment | [text](docs/02_requirements/use_cases/Core_flows/UC-001%20create_payment.md) | [diagram](docs/06_processes_and_models/uml/UC-001%20create_payment-uml.md) |
| UC-002 Payment processing | [text](docs/02_requirements/use_cases/Core_flows/UC-002%20payment_processing.md) | [diagram](docs/06_processes_and_models/uml/UC-002%20payment_processing-uml.md) |
| UC-003 Payment with 3DS | [text](docs/02_requirements/use_cases/Core_flows/UC-003%20payment_with_3ds.md) | [diagram](docs/06_processes_and_models/uml/UC-003%20payment_with_3DS-uml.md) |

**Contracts and data**

- [OpenAPI](docs/07_contracts/api/openapi.yaml)
- [PSP webhooks](docs/07_contracts/webhooks/psp_webhook_contract.md), [merchant webhooks](docs/07_contracts/webhooks/merchant_webhook_contract.md), [events](docs/07_contracts/events/event_catalog.md)
- [PSP status mapping](docs/08_integrations/psp_status_mapping.md)
- [Database schema](docs/09_data/database_schema.md), [SQL](db/schema.sql)

**Decisions and quality**

- [Architectural decisions](docs/05_architecture/architectural_decisions.md)
- [Traceability matrix](docs/10_quality/traceability_matrix.md)

## Planned, not written yet

- Use cases: merchant webhook delivery, webhook processing, status sync, idempotent payment, payment method filtering, routing decision execution, failover, retry, timeout handling
- Architecture overview and C4 diagrams
- Module descriptions: routing, webhooks, antifraud, refunds, reconciliation
- Test strategy, operations (logging, monitoring, alerting, runbook)
