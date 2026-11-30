# Hotel commercial billing: isolated Stripe certification

This opt-in harness exercises the unchanged backend at `ae6fd907b03b7128271d217c325da71c23596d69` against an explicitly authorized empty Stripe sandbox. It is not a CI test and never loads an `.env` file. All existing product files must match that commit; the harness refuses changed or untracked product source.

## Scope

The sequence uses the real hotel preparation, offer creation, publication, owner acceptance, Checkout and portal services. It registers the exact existing `/webhooks/stripe` implementation, with real Stripe signature verification, real PostgreSQL financial event ledger and real hotel reconciliation. Its direct import bindings supply the real Prisma client and Stripe SDK. Unrelated integrations are throwing traps; every invocation is retained and makes verification fail, including failures swallowed by the frozen route.

The local synthetic offer is USD 5 base plus USD 1 for each of two rooms, less USD 1 recurring discount: **USD 6 monthly**, plus **USD 1 initial setup**. These are test amounts, not a Pin&Go tariff. The accepted snapshot explicitly uses `taxMode: NONE`; this is a payment-only test and establishes no tax treatment for a real hotel.

The real API must return `livemode: false` for financial objects and expanded objects. The retrieved account must match the explicitly supplied sandbox account ID. Live keys, production processes, Connect account context, TLS verification bypasses, remote databases and database-host overrides are rejected.

### Explicit limits

- A temporary claimable sandbox uses an `rkcs_test_` credential. The harness injects an enabled test configuration through the existing service dependency interface. **It does not certify or change the production key-prefix gate**, which intentionally remains unchanged.
- The real Stripe 14 SDK uses API `2023-10-16` and its documented `httpAgent` option with the installed `https-proxy-agent` default export when `HTTPS_PROXY` is present. TLS stays enabled. This explicit transport injection does not certify the application's common Stripe-client module or its unrelated legacy flow modifications.
- This tests domain services and the real webhook HTTP route, not dashboard authentication, browser onboarding or deployment settings.
- The legacy property subscription is a local sentinel with a null Customer reference, distinct dummy remote IDs, seven locks and three smart properties. Its entire row must stay unchanged. **No real Stripe property subscription is created**, so that coexistence case remains outside this run.
- Portal configuration and session are verified through Stripe. A human reviews the resulting hosted page separately. Provider configuration is prepared by the supervising operator; this harness does not create settings, Tax registrations or portal configurations.
- No operational hotel activation, locks, NFC cards, Channex/PMS/OTA connections, invitations or messages are created.

## Operator preparation

Use a new, migrated local database named exactly `pingo_hotel_sandbox_certification` (the prepared run uses PostgreSQL port `55438`). Its organization and financial-ledger tables must initially be empty. Use app port `4243`. The supervising process owns the PostgreSQL lifetime and Stripe CLI listener.

Provide the following environment variables securely in the process environment. Do not print keys, put them on command lines, or commit a generated environment file:

| Variable | Requirement |
| --- | --- |
| `STRIPE_SECRET_KEY` | The authorized sandbox's `rkcs_test_`, `rk_test_` or `sk_test_` secret |
| `STRIPE_WEBHOOK_SECRET` | Signing secret produced by the real Stripe CLI listener |
| `HOTEL_COMMERCIAL_SANDBOX_ACCOUNT_ID` | Exact authorized sandbox account ID |
| `DATABASE_URL` | Local PostgreSQL URL ending in `/pingo_hotel_sandbox_certification` |
| `HOTEL_COMMERCIAL_SANDBOX_DATABASE_URL` | Identical to `DATABASE_URL` |
| `HOTEL_COMMERCIAL_PORTAL_CONFIGURATION_ID` | Test-mode configuration with invoices/payment methods enabled, subscription update/cancel/pause disabled |
| `HOTEL_COMMERCIAL_SANDBOX_RUN_DIR` | Absolute path to a new directory or an existing owner-only `0700` directory |
| `HOTEL_COMMERCIAL_SANDBOX_PORT` | Optional; defaults to `4243` |
| `HTTPS_PROXY` | Optional existing workspace proxy; TLS verification remains enabled |

Forward the following real sandbox events to `http://127.0.0.1:4243/webhooks/stripe`:

```text
checkout.session.completed,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed,checkout.session.expired,customer.subscription.created,customer.subscription.updated,customer.subscription.deleted,invoice.paid,invoice.payment_failed,invoice.payment_action_required
```

Do not forward generic `payment_intent.*` or `charge.succeeded` for this narrow test: those intentionally use other application handlers, which are trapped here. Do not use `stripe trigger` to fabricate unrelated objects as payment evidence. Complete the Checkout created by the actual hotel service, using Stripe's documented test payment details.

From the certification worktree, start:

```sh
node --import tsx scripts/hotel-sandbox-certification/run.ts
```

The harness checks the account, seeds synthetic local actors, prepares a two-room hotel through the actual services, publishes and accepts its offer, starts the signed webhook receiver, and creates one hosted Checkout. Before reporting readiness it retries with both the original and another request ID and requires the same durable attempt and URL.

Logs contain IDs and status. **Checkout and portal URLs are written only to `launch-state.json` in the private run directory, with mode `0600`.** The state includes durable request IDs and immutable baselines. Keep it local: hosted session URLs grant access to that test session.

## Console controls and evidence

Commands are newline-delimited on stdin. There are no HTTP financial-control endpoints.

| Command | Effect |
| --- | --- |
| `status` | Read local contract and ledger status, received event IDs and completed checks |
| `diagnostics` | Read separate active HTTP/handler counters, sanitized actual error codes/statuses, signature freshness and recent provider request timings. Older ledger messages without captured codes are identified as unknown |
| `retry` | While Checkout is open, require identical results for both request IDs. After payment, only allowed after signed-webhook evidence is established; require `HOTEL_BILLING_ALREADY_STARTED` |
| `verify` | First require an ACTIVE contract and processed, error-free, actually received `checkout.session.completed` and `invoice.paid` records. Then retrieve the real Session, Subscription, Invoice, expanded PaymentIntent and line items; verify amounts, mode, customer graph and provider uniqueness; verify local invariants; replay a genuine signed delivery and test post-payment retry blocking |
| `replay` | Repost the exact original body and signature captured from the real CLI delivery. Require duplicate acknowledgement, no hotel-handler execution and unchanged ledger/contract |
| `portal` | After verified payment, call the real portal service, validate the returned test-mode session and save its URL privately |
| `shutdown` | Close the local receiver and Prisma connection, retaining test objects and evidence |

Run `verify` soon after payment or an official resend: exact signed replay requires a captured signature less than four minutes old. The harness never creates its own signature for certification. If no fresh signature is available, this check remains incomplete until a genuine new Stripe/CLI delivery arrives. No manual billing reconciliation is used to make the webhook test pass. Failed financial events are retried through the official `stripe events resend EVENT_ID` command with the active local listener; the unchanged ledger performs its own retry claim.

After `verify` and `portal`, `evidence.json` records sanitized object IDs, the accepted hash, totals, event IDs, checks and API request IDs. Its `complete` field covers the automated checks listed there; portal browser review and the explicit limits above remain separate. The private launch file supports resuming the receiver with the same run directory and database. Resume never creates a fresh Checkout automatically and invalidates cached payment/provider/operational/portal booleans, requiring new verification. An ambiguous creation result is retained for investigation and never replaced with a new request.

Exact native-verified request bytes and the original signature are captured immediately, before application processing. A private `0600` file named `signed-EVENT_ID.json` is durably written before the real ledger claim. The file contains only event capture data and run/account scope, not a copy of the launch state. Capture survives HTTP client timeouts. On resume, only envelopes whose original signature is still fresh and passes native verification with the current listener secret can be replayed; expired signatures or a different CLI secret require another genuine delivery. Bodies, timestamps and signatures are never rebuilt or extended.

HTTP transport closure and actual async-handler completion are tracked separately. A client timeout cannot mark processing complete or leave an inflated transport counter. Payment proof requires every observed signed event to have a processed, error-free ledger entry and all actual handlers to have finished. Shutdown closes input and the server, drains actual handlers, persists state, then closes the proxy transport and Prisma before exiting.

The complete legacy row, accepted offer and HotelSetup structure must remain identical. The dedicated database's properties, locks, reservations, access grants, NFC cards/assignments, PMS/OTA connections, invitations, signup, device and message counts must remain at their initial zero values. Provider verification requires exactly one Session, one Subscription and one initial Invoice for the synthetic Customer.

No cleanup cancels subscriptions, deletes Customers or resets databases automatically. The operator retains evidence and performs any later sandbox-only cleanup deliberately.

## Offline checks

These commands read no credentials and make no Stripe or database calls:

```sh
node --import tsx --test tests/hotel-sandbox-certification.test.ts
node node_modules/typescript/bin/tsc -p scripts/hotel-sandbox-certification/tsconfig.json
```

They exercise fail-closed environment/object guards, private-file permissions, output redaction and the frozen-source requirement. They do not substitute for the explicitly authorized real-provider run.
