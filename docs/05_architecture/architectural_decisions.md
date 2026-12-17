# Architectural Decisions

Status of each record: **Accepted**, **Proposed** (needs the project owner's decision) or **Open**.

## ADR-001. One status model, taken from the use cases

**Status:** Accepted (17.12.2026)

**Context.** `status_model.md` used `CAPTURED`, `UNKNOWN` and `AUTHORIZATION_INCOMPLETE`. UC-002, UC-003 and their diagrams used `SUCCEEDED` and `PENDING_UNKNOWN`.

**Decision.** Payment: `CREATED`, `PROCESSING`, `REQUIRES_ACTION`, `SUCCEEDED`, `FAILED`. The full model is in [status_model.md](../03_core_domain/status_model.md).

**Why.**

- The 27 acceptance criteria use these names, and they become the automated tests.
- A terminal `UNKNOWN` would contradict UC-002, where a late PSP success still finalizes the payment.
- UC-003 AC-005 already says an abandoned authentication makes the payment `FAILED`, so a separate `AUTHORIZATION_INCOMPLETE` is a failure reason, not a status.
- No use case captures separately or cancels, so `AUTHORIZED`, `CAPTURED` and `CANCELLED` would be unreachable.

## ADR-002. Two PSPs and failover are in this release

**Status:** Accepted (17.12.2026)

**Context.** The first scope documents allowed one PSP and excluded automatic failover. UC-002 (AF-003) already describes failover, and the portfolio goal is to show it working.

**Decision.** Two PSP adapters: Stripe in test mode and our own PSP simulator. Routing is a static priority list per merchant with failover. Scoring, load balancing and cost-based routing stay out of scope.

**Why.** Failover cannot be demonstrated or tested with one provider, and Stripe test mode cannot be told to go down.

## ADR-003. Money is an integer in minor units

**Status:** Accepted

**Decision.** `amount` is an integer in the currency's minor unit (`10000` = 100.00 EUR).

**Why.** UC-002 and UC-003 already use it, Stripe does too, and it avoids rounding errors. The decimal example in the Payment domain model was changed.

## ADR-004. Test payment method tokens only

**Status:** Accepted

**Decision.** `payment_method_details.token` is a platform test token such as `pm_test_3ds_required`. Each adapter maps it to its provider's test value. Card numbers are never accepted by the API.

**Why.** No card data enters the system, and the same token works on both providers, which failover needs.

## ADR-005. Failover only when the PSP certainly did not execute

**Status:** Accepted (17.12.2026)

**Context.** UC-002 AF-003 listed "PSP 5xx" and "malformed PSP response" as failover-safe, while BR-PP-007 forbids failover when the result is unknown. A 5xx can be returned after the charge was made.

**Decision.** Failover is allowed after: connection refused or DNS failure, a connect timeout before the request was sent, or a response that states the request was not processed (the simulator's `503` with `"executed": false`, a PSP authentication or configuration rejection). Any other 5xx, a read timeout or an unreadable response is an unknown result.

**Why.** A missed failover costs one payment. A wrong failover charges the customer twice.

## ADR-006. Late success after an expired authentication

**Status:** Accepted (17.12.2026)

**Decision.** `FAILED (AUTHENTICATION_EXPIRED)` may become `SUCCEEDED` on an authoritative PSP result. Every other terminal status is final.

**Why.** UC-003 allows a correction "according to reconciliation policy", and reconciliation is not in this release. Hiding a real charge is worse than breaking terminality once, in one named case.

## ADR-007. One-step sale, no capture or void

**Status:** Accepted

**Decision.** Every payment is a `SALE`. `AUTHORIZE_ONLY`, capture and void are deferred.

**Why.** No use case covers them.

## ADR-008. Antifraud is deferred

**Status:** Accepted (17.12.2026)

**Context.** The scope lists basic `ALLOW` / `BLOCK` antifraud. None of the three use cases has an acceptance criterion for it, and no implementation stage includes it.

**Decision.** Not built in this release. The risk decision stays an input of the 3DS policy and is always "allow".

## ADR-009. Implementation stack

**Status:** Accepted (17.12.2026)

**Decision.** TypeScript on Cloudflare Workers (Queues and Cron Triggers for the outbox, status sync and expiry), PostgreSQL on Neon.

**Fixed by the specification:** REST, JSON, PostgreSQL with ACID transactions.

**Why Neon.** The free tier suspends an idle database and wakes it on the next connection, so a rarely visited demo keeps working. A free Supabase project is paused after about a week without activity and must be restored by hand.

The connection string is read from the `DATABASE_URL` environment variable and is never committed.

**Hosting options considered.**

| Option | For | Against |
| --- | --- | --- |
| Cloudflare Workers | Same hosting as the portfolio site, free tier | Workers runtime limits, local tests need an emulator |
| Node server | Simplest to run and test | Needs separate hosting |

The contracts and the schema in this repository do not depend on the choice. The schema needs PostgreSQL 15 or newer.

## ADR-010. Idempotency, outbox and locking live in PostgreSQL

**Status:** Accepted

**Decision.** Idempotency records, the outbox and webhook deduplication are tables written in the same transaction as the state change. The "processing lock" is `SELECT ... FOR UPDATE` on the payment row with `lock_timeout = 5s`, held only inside a database transaction. A unique index on the active attempt prevents a second execution while the PSP call is outside the transaction.

**Why.** BR-011 and BR-PP-015 require atomicity, and one store is enough at this scale.

## ADR-011. Performance and availability figures are targets

**Status:** Accepted

**Decision.** The non-functional requirements in the use cases (99.95% availability, 500 requests per second, 10 million payments per day) describe a production system. This release runs on free tiers and does not claim or test them. Only the acceptance criteria are reported as met or not met.

## ADR-012. Background work without a queue, tests on embedded PostgreSQL

**Status:** Accepted for stage 1

**Decision.**

- The outbox, merchant retries and simulator webhooks are processed right after an API request and by a Cron Trigger every 30 minutes. Cloudflare Queues from ADR-009 are not used yet.
- Tests run on PGlite, PostgreSQL compiled to WebAssembly, so anyone can run them without a server. `TEST_DB=neon` runs the same tests on a real database in a throwaway schema.

**Why.** A cron every minute would keep the Neon database from ever suspending and use up the free compute.

**Consequence.** Without traffic, a retry scheduled for 10 seconds or 1 minute later happens at the next cron run. The public demo (stage 3) needs precise timers: Queues or Durable Object alarms.

PGlite has a single connection, so row locks and parallel requests are only proven by a run on a real server.

## ADR-013. No separate 3DS-capability matrix

**Status:** Accepted

**Context.** UC-003 distinguishes `NO_ROUTE_AVAILABLE` (UC-002, no PSP at all) from `NO_3DS_CAPABLE_ROUTE_AVAILABLE` (a route exists but none support 3DS). In this platform, every adapter that knows a token at all can run it through 3DS; there is no PSP that handles a token yet refuses 3DS for it.

**Decision.** A fixed set of tokens is classified as "may require 3DS" ([src/core/three-ds.ts](../../src/core/three-ds.ts)), independent of which adapter ends up chosen. Routing returns `NO_3DS_CAPABLE_ROUTE_AVAILABLE` when no PSP supports the token and the token is in that set, `NO_ROUTE_AVAILABLE` otherwise. The same set gates `MISSING_AUTHENTICATION_CONTEXT` (AF-008).

**Why.** A real capability matrix (this PSP supports the method but not 3DS for it) has no adapter to exercise it in this release, so building one would be untested and speculative. The observable behaviour the acceptance criteria ask for is still correct.

## ADR-014. Status sync asks the PSP directly

**Status:** Accepted

**Decision.** `src/outbox/status-sync.ts` calls an adapter's optional `checkStatus(reference)` for any active attempt whose `next_sync_at` is due, and for an expired 3DS session before failing it (BR-3DS-016). An attempt that never got a PSP reference (a crash before or during the call) still falls back to the earlier blind guess (`unavailable`/`unknown`) because there is nothing to ask about. After 24 hours with no final answer, the payment is flagged `requires_review` instead of being asked about forever.

**Why.** The former sweep only guessed; a real "late success after a timeout" (UC-002 AC-005, UC-003 AC-010) could sit unresolved until a webhook happened to arrive. Both adapters built so far implement `checkStatus`, so this path is exercised, not theoretical.

## ADR-015. A fixed 15-minute authentication window

**Status:** Accepted

**Decision.** Every 3DS challenge expires 15 minutes after it is created (`AUTHENTICATION_TTL_MS`), matching NFR-3DS-015's default. It is not read from merchant configuration yet.

**Why.** No use case in this release lets a merchant configure it, and a fixed, documented default is easier to verify than an unused configuration path.
