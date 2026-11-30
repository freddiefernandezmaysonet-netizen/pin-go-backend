# Hotel billing webhook concurrency correction

## Scope and status

This change corrects a reproducible reconciliation conflict when distinct Stripe
events describe the same hotel payment. The reviewed product commit is
`3a34e70e36373427654299cb48f05e9cea2bc135`, based on the frozen commercial
implementation `ae6fd907b03b7128271d217c325da71c23596d69` (PR #541).

Only `src/services/hotel-commercial-stripe.service.ts` changes product behavior.
There is no schema, migration, shared webhook, financial ledger, property billing,
hotel operations, Channex, dashboard, or deployment configuration change.
The previous sandbox certification in PR #544 remains a separate frozen record.

Corrected service SHA-256:
`ee01fadd17eb6d2620598f08410abdbbe5ff525d5c3887c7bc031648f0c0a4e5`.

## Reproduction before the correction

The new regression uses real PostgreSQL, Prisma, the hotel dispatcher, and the
financial event ledger. The provider is the existing synthetic fixture. Explicit
barriers hold independently copied subscription responses; no sleeps, simulated
CAS results, or actual provider credentials are involved.

On the unchanged base product, four independently claimed events read the same
already ACTIVE contract. Each successful handler rewrote the identical billing
projection and incremented the version. That invalidated the remaining handlers'
observations repeatedly until the fourth exhausted the existing three attempts.

| Observation | Unchanged base | Corrected product |
| --- | --- | --- |
| Distinct completed event operations | 3 of 4 | 4 of 4 |
| Failed ledger records | 1 | 0 |
| Subscription retrievals by event | 1, 2, 3, 3 | 1, 1, 1, 1 |
| Contract version, initially 3 | 6 | 3 |
| Contract state | ACTIVE | ACTIVE |
| Review reason | null | null |

The reproduced failure was `HOTEL_BILLING_RECONCILIATION_IN_PROGRESS`, HTTP 503.
The test's cancellation and dispute controls already passed before this change.

This demonstrates a concrete failure mechanism. It does not retrospectively
identify the exact exception behind the earlier real-sandbox failures: those
original logs retained the generic message rather than the exception code.

## Change and safety properties

Every event still validates its own provider evidence and retains its own ledger
claim and outcome. After those checks, reconciliation reads the current contract
and compares the complete persisted billing projection: status, provider status,
subscription item, billing period, cancellation fields, and invoice identity and
status. Equality also requires matching tenant, hotel, contract, accepted offer,
Customer, Subscription, mode, review reason, and acceptance bindings. The newly
read accepted offer is revalidated against its immutable fingerprint.

An identical verified projection returns without writing. A real change retains
the version captured before provider I/O. If another event wins the CAS, the
loser accepts convergence only after reading an exactly matching current row;
otherwise it starts fresh provider reads within the unchanged three-attempt
limit. An older observation is never assigned a newer version to force a write.

The Checkout attempt also avoids a write when its session ID, status, URL,
expiry, and error fields already match. Its monotonic completed/expired guards
and required Subscription binding remain in place.

`lastReconciledAt` now records the last persisted billing projection. A verified
no-op does not change this timestamp, `updatedAt`, or the contract version.
Individual successful event processing times remain in
`StripeEventLog.processedAt`. There is no current application consumer of
`lastReconciledAt` beyond the model, fixture, and this service.

No retry-limit increase, cross-event promise sharing, or asynchronous queue was
introduced. General provider latency and transport failures remain outside the
specific identical-write conflict corrected here.

## Local verification

The complete local run passed **61 reported tests, with zero skips or failures**:

- 40 database and signed HTTP tests, including the five new regressions.
- 21 existing commercial policy, provider-evidence, and route tests.
- Focused TypeScript verification and whitespace checks passed separately.

The five regressions cover:

1. Four distinct events against an already ACTIVE contract.
2. Four events sharing the first settled payment on a bound contract.
3. Four initial events when the Subscription is still unbound.
4. A delayed paid observation racing with a confirmed cancellation.
5. A delayed paid observation racing with a sticky dispute review.

The first settlement persisted one financial transition. The initial unbound
case attached one Subscription and processed all four distinct ledger operations.
Each fixture also preserved the accepted offer, legacy property subscription,
PENDING_CONNECTIONS hotel state, and single Checkout/Subscription/Invoice graph.

```sh
node --import tsx --test --test-concurrency=1 \
  tests/hotel-billing-concurrency.database.test.ts tests/hotel-commercial*.test.ts
npm run test:hotel-commercial
./node_modules/.bin/tsc -p tsconfig.hotel-billing-concurrency.json
```

Database tests require the explicitly named disposable loopback database
`pingo_hotel_setup_test`. The new additive CI workflow provisions PostgreSQL 16,
applies the complete migrations, and runs the focused typecheck and five
regressions against the exact PR head. Existing commercial verification remains
active; no previous scope guard or migration gate is relaxed.

## Native sandbox follow-up

The native follow-up uses the same approved sandbox and previously paid
synthetic objects, with a new isolated local database and a fresh clone ledger.
The original certification database and evidence are preserved. No new Checkout,
Subscription, Invoice, or payment is created by this exercise.

**Native execution passed on 2026-11-30.** Four official CLI resend requests
delivered the original event IDs directly to the actual corrected webhook route.
The route verified fresh native signatures, claimed four NEW ledger operations,
and ran all four hotel handlers concurrently. Every delivery completed with
HTTP 200 and every ledger operation completed without an error.

| Native event | Handler duration | HTTP result |
| --- | ---: | --- |
| `checkout.session.completed` | 19.029 s | 200 |
| `customer.subscription.created` | 12.392 s | 200 |
| `invoice.paid` | 12.081 s | 200 |
| `customer.subscription.updated` | 11.633 s | 200 |

These are timings from this workspace proxy and sandbox, not production latency
targets. Maximum concurrent hotel handlers was four; maximum concurrent
Subscription retrievals was three. All 33 actual provider GET requests,
including before/after validation, succeeded. The runner's HTTP adapter rejected
all non-GET provider methods and Connect headers; no forbidden request was
attempted. Resends were requested separately through the official CLI.

The native fixture contract stayed ACTIVE at version 6, with no review reason
and no change to its persisted row or Checkout attempt. The provider retained
exactly one Checkout Session, one Subscription, and one Invoice for the synthetic
Customer. The USD 7 initial test payment and USD 6 monthly test price were
unchanged. These are synthetic certification amounts, not an offered hotel tariff.

The accepted offer, legacy property Subscription, PENDING_CONNECTIONS hotel
structure, and all 16 operational model counts remained unchanged. The original
certification database's before/after all-table fingerprint matched:
`c8dd4b78514950bb15149d81526f2e71bbea93e802a10d2d42f1c004de462cda`.

The first replay preparation attempt stopped during harness route registration
with `ERR_UNSUPPORTED_RESOLVE_REQUEST`, before any event resend. Package externals
were changed to file URLs for the data-URL bundle, and an offline actual-route
registration regression was added. The second attempt used a new database and
private evidence directory; the first clone and the original certification were
preserved. All nine offline harness checks passed. No product change was needed
after the 61-test product validation.

The native runner reported complete verification, drained its handlers, and
PostgreSQL stopped. The supervisor terminal remained attached after shutdown and
was closed manually; this is recorded separately from webhook outcomes.

Sanitized details are in
[`billing-concurrency-2026-11-30.evidence.json`](billing-concurrency-2026-11-30.evidence.json).
Exact copies of the three executed runtime files and their offline checks are in
[`validation/billing-concurrency-2026-11-30`](validation/billing-concurrency-2026-11-30/README.md).
The runtime hashes match the evidence. Private signed payloads, credentials,
hosted URLs, and original private state are not included.

This is a focused concurrency follow-up against already-paid provider objects.
It does not repeat Checkout payment entry, portal/browser testing, tax testing,
production-client configuration, production key validation, outage recovery, or
high-volume load testing. It is not a replacement for PR #544's earlier full
sandbox record and does not authorize a production release.

## Reference behavior

Stripe documents that webhook delivery order is not guaranteed, duplicate events
can occur, and handlers can retrieve current objects. Those requirements are why
each event keeps its own ledger identity and why convergence compares current
verified state instead of trusting arrival order:
<https://docs.stripe.com/webhooks>.

Official event redelivery is documented at
<https://docs.stripe.com/cli/events/resend>.
