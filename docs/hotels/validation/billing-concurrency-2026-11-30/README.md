# Corrected hotel webhook concurrency: bounded native replay

This archived manual validation runner validates only concurrent reconciliation of run001's four already-paid test events against corrected product commit `3a34e70e36373427654299cb48f05e9cea2bc135`. It does not replace or rerun the broader certification at `53352c2e3b6c5b43cc957d168b2adcb8b67ba4c4`, and does not edit its files or evidence.

The supervisor creates a new local `pingo_hotel_billing_concurrency_002` database using the existing paid sandbox database as its PostgreSQL template. Only the **new clone's** ledger is cleared before this process begins. This is fresh test-fixture construction, not recovery or resetting the original event ledger. The supervisor records source all-table fingerprints before and after construction in private `clone-proof.json`; the runner includes that file's SHA256 in its separate evidence. The original run, first clone and original database remain untouched. Attempt 001 stopped during route registration before any resend; its evidence and runner source were retained before this attempt's harness correction.

The copied offer, contract, attempt and Customer/Session/Subscription/Invoice IDs are preserved. The runner requires an empty clone ledger and already-paid contract. All provider calls use the real SDK14/API2023-10-16, with HTTPS proxy support. Its HTTP transport rejects every non-GET provider request and any Connect header. No Customer, Checkout, subscription, invoice, payment or portal session is created. Only the supervising operator requests official resends of the four existing event IDs.

## Launch

Set `HOTEL_CONCURRENCY_ARTIFACT_ROOT` to this archive directory and `HOTEL_CONCURRENCY_PRODUCT_ROOT` to a separate worktree at the exact corrected product commit above. Run from that product worktree so the `tsx` loader is available. The later documentation commit is deliberately not accepted as a replacement product pin:

```sh
node --import tsx "$HOTEL_CONCURRENCY_ARTIFACT_ROOT/run.mjs"
```

The supervisor provides `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `HOTEL_COMMERCIAL_SANDBOX_ACCOUNT_ID`, and these explicit values:

- `HOTEL_CONCURRENCY_PRODUCT_ROOT`: corrected product worktree.
- `HOTEL_CONCURRENCY_SERVICE_SHA256`: `ee01fadd17eb6d2620598f08410abdbbe5ff525d5c3887c7bc031648f0c0a4e5`.
- `HOTEL_CONCURRENCY_DATABASE_URL`: localhost clone URL; `DATABASE_URL` must match exactly.
- `HOTEL_CONCURRENCY_SOURCE_STATE`: private original run001 state file, read only.
- `HOTEL_CONCURRENCY_RUN_DIR`: owner-only `0700` directory containing supervisor `clone-proof.json` (`0600`). The runner claims it exclusively and will not resume or overwrite an earlier run.
- `HOTEL_CONCURRENCY_PORT`: defaults to `4244`.

The source preflight pins HEAD and the service digest, verifies every original tracked path remains unchanged except that service, and rejects other added or changed `src/` or `prisma/` files. Actual service and ledger imports resolve to this corrected worktree. Evidence includes new runner/receiver/guard hashes; the old `assertFrozenProduct` is never weakened or edited.

After `native_receiver_ready`, request four official CLI resends concurrently. The listener must forward directly to `/webhooks/stripe` on localhost port4244. There is no capture-only acknowledgement endpoint. Exact native signatures are checked by the real Stripe SDK before the actual route claims the real ledger. Captures stay in private files and are never re-signed.

Use newline-delimited stdin commands:

- `status`: current ledger, real-handler/socket counters, overlap, safe failure codes and HTTP outcomes.
- `verify`: require four independent NEW claims and four clean ledger completions, four actual event-handler invocations overlapping, and HTTP200 for every observed delivery. Then verify unchanged local legacy/offer/hotel/operations and unchanged paid provider graph with exactly one Session, Subscription and Invoice.
- `shutdown`: stop acceptance, drain actual handlers, persist evidence, then close proxy/Prisma. Exit0 requires completed verification; an incomplete run exits2.

The run has a five-minute deadline after readiness and a bounded handler-drain period. Provider GETs use a15-second timeout without automatic network retries. An aborted CLI socket, failed event or insufficient overlap remains an incomplete result. Such a result must not be reclassified as full certification or silently retried by resetting the clone ledger. A future capture-and-local-replay fallback would require a separate explicit classification; this runner does not implement it.

Output contains only IDs, statuses and hashes. `concurrency-evidence.json`, original signed captures and clone proof are private. The runner does not print keys, launch URLs, invoice URLs or full provider errors. It never performs automatic cleanup of either database or any remote object.

## Offline verification

```sh
node --test "$HOTEL_CONCURRENCY_ARTIFACT_ROOT/offline.test.mjs"
node --check "$HOTEL_CONCURRENCY_ARTIFACT_ROOT/run.mjs"
node --check "$HOTEL_CONCURRENCY_ARTIFACT_ROOT/receiver.mjs"
```

These checks use synthetic literal inputs and local source reads only. They do not read a credential/profile or connect to PostgreSQL or Stripe.

## Recorded result

The native attempt 002 completed with four independent processed events, four overlapping hotel handlers, and HTTP 200 for every direct CLI delivery. The product service remained byte-identical to the corrected commit. The original database fingerprint and original evidence file were preserved. See the adjacent report and sanitized evidence JSON.

The three runtime files are exact copies of those executed; their hashes match the evidence. Only this README and the offline test path selection were adapted for the archive. The supervisor and private inputs are not packaged here. The supervisor terminal stayed attached after the runner reported completion and PostgreSQL had stopped; the terminal was closed manually. This archival fixture is not deployed or automatically executed by CI.
