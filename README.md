# Payment Orchestration Platform

A specification of a payment orchestration backend: one API for merchants, several payment providers behind it. The goal is to build it from this specification and show with automated tests that it behaves as specified.

**Test money only.** Stripe test mode and our own PSP simulator. No card numbers are accepted, no real money moves, and this is not a service for real shops.

## Current state

Stage 2 of 3 is built: payments, idempotency, the status machine, 3DS (challenge, frictionless, exemption, expiry), the PSP simulator, a real Stripe adapter (test mode), signed PSP webhooks, status sync, the outbox and merchant notifications. **All 27 acceptance criteria pass**, against the simulator: see the [traceability matrix](docs/10_quality/traceability_matrix.md). The suite also runs on a real Neon database (`TEST_DB=neon`). Nothing is deployed publicly yet.

The Stripe adapter was checked by hand against the live test API, and end to end through a real `wrangler dev` Worker, a real PSP webhook delivered by the Stripe CLI, and a real 3DS challenge completed in a browser — it has no automated tests of its own (driving a hosted authentication page is not something a unit test does).

Not built yet: failover to a second PSP, the public demo. Stack: [TypeScript, Cloudflare Workers, PostgreSQL on Neon](docs/05_architecture/architectural_decisions.md#adr-009-implementation-stack).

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
| `src/core` | Payment logic, including 3DS and the status machine |
| `src/http` | API routes |
| `src/outbox` | Event publishing, merchant webhooks, status sync |
| `src/psp` | The Stripe adapter and the shared adapter interface |
| `src/simulator` | The PSP simulator |
| `test` | Tests, one per acceptance criterion in `test/uc` |

To use Stripe locally: a test-mode Stripe account, `STRIPE_SECRET_KEY` in `.env`, and the [Stripe CLI](https://docs.stripe.com/stripe-cli) forwarding webhooks (`stripe listen --forward-to http://localhost:8787/webhooks/psp/stripe`) with its printed secret as `STRIPE_WEBHOOK_SECRET`. Without these two variables the Stripe adapter is simply not loaded.

## Scope of this release

- Create a payment with an idempotency key, process it, retrieve it.
- 3DS with challenge, frictionless authentication, an SCA exemption, and expiry verified against the PSP before failing.
- PSP webhooks: signed, deduplicated, safe out of order; status sync when none arrives.
- Merchant webhooks with retries, through an outbox.
- Two PSPs, chosen by a static priority list (failover itself is stage 3).

Not in this release: capture and void, refunds, antifraud, smart routing, reconciliation, merchant UI, failover. The performance and availability figures in the use cases are [targets, not claims](docs/05_architecture/architectural_decisions.md#adr-011-performance-and-availability-figures-are-targets).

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
