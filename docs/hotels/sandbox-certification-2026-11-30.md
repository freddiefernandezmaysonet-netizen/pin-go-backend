# Hotel commercial billing: sandbox execution report — 2026-11-30

## Outcome

**The tested payment, signed-webhook recovery, duplicate protection and dedicated billing portal passed in the isolated Stripe sandbox.** The initial concurrent delivery did not complete cleanly: three CLI requests timed out and two ledger entries failed. The incident was documented and investigated, and the failed events recovered through official Stripe resends of the same event IDs. No ledger record was manually marked successful and no new payment replaced the original one.

The result is evidence for the specific sandbox scope below. It is not a production-readiness conclusion. The local browser return destination remains **NOT VERIFIED**.

| Check | Result |
| --- | --- |
| Real hotel preparation → offer publication → owner acceptance → hosted Checkout services | PASS |
| Test-mode initial payment, invoice and PaymentIntent | PASS: USD 7.00 paid in test mode |
| Recurring subscription configuration | PASS: USD 6.00 monthly; no renewal payment was executed |
| Initial concurrent webhook delivery | INCIDENT: three client timeouts; two ledger failures |
| Recovery using official resends of the original failed event IDs | PASS |
| Signed paid-event ledger proof after recovery | PASS: all four observed events processed, no remaining ledger errors |
| Exact-envelope duplicate acknowledgement | PASS: no hotel-handler, contract-version or ledger change |
| Checkout retries and provider uniqueness | PASS: one Checkout, one Subscription and one initial Invoice |
| Accepted offer, local legacy subscription and hotel/operational invariants | PASS |
| Dedicated portal configuration and real portal session | PASS |
| Stripe-hosted portal browser review | PASS: read-only visual review |
| Local return-page rendering/navigation in the cloud browser | NOT VERIFIED: local destination unavailable to that browser |

## Environment and evidence identity

| Field | Value |
| --- | --- |
| Product commit, unchanged throughout the run | `ae6fd907b03b7128271d217c325da71c23596d69` |
| Run ID | `519e038e-0356-4c2e-88cd-bb1bdefbb77b` |
| Sandbox account | `acct_1UhXziRVjquDKbe3` |
| Provider mode | `livemode: false` |
| Stripe SDK / requested API version | `14.25.0` / `2023-10-16` |
| Local database | `pingo_hotel_sandbox_certification`, PostgreSQL port `55438` |
| Local receiver | `http://127.0.0.1:4243/webhooks/stripe` |
| Payment verification timestamp | `2026-11-30T17:44:32.110Z` |
| Dedicated test portal configuration | `bpc_1UhYCuRVjquDKbe38BBiyksM` |

The harness used the actual frozen hotel services, real Stripe SDK calls, the frozen HTTP webhook handler, native signature verification and the real PostgreSQL financial-event ledger. Unrelated application integrations were recorded traps; the completed verification recorded zero such calls. No existing product, billing guard or production configuration was changed to make this run pass.

The synthetic offer used USD 5.00 base plus USD 1.00 for each of two rooms, less a USD 1.00 recurring discount: **USD 6.00 monthly**, plus **USD 1.00 initial setup**. `taxMode` was explicitly `NONE` for this payment-only test. These amounts are not a commercial Pin&Go tariff or a conclusion about real hotel taxes.

The accepted offer was version `3`, with snapshot hash:

```text
50c20344d648e8dfe205d70f537caf7b67993746fb1e635dd3c9d4ba50fdbf16
```

### Provider object graph

These are test object identifiers, not credentials or hosted access URLs.

| Object | ID |
| --- | --- |
| Customer | `cus_Vj0PNWQDFyf6px` |
| Checkout Session | `cs_test_b04gox8Aa7zh4ascNyrQOnF0wOxlG791unqU0YTI4DCho5My1PBspWvASG` |
| Subscription | `sub_1UhYQ1RVjquDKbe3LEVOLIDS` |
| Initial Invoice | `in_1UhYQ1RVjquDKbe3ORE22SqV` |
| PaymentIntent | `pi_3UhYQ2RVjquDKbe31Y8XIRa2` |
| Accepted local offer | `cmx3jludt000epb3emab7aij6` |

Provider reads established a complete and paid Checkout, an active Subscription, a paid Invoice for `700` USD cents with zero remaining, and a succeeded PaymentIntent with `700` cents received. The recurring price was `600` USD cents per month. The real object relationships, Customer, currency, amounts, accepted terms, line items and test mode passed the frozen evidence checks. Customer-scoped provider lists contained exactly the one expected Session, Subscription and initial Invoice.

## Initial incident and recovery

All times below are UTC on 2026-11-30. The timestamps come from the supervising run's CLI/receiver observations and the sanitized verification output.

| Time | Observation |
| --- | --- |
| 17:31:17 | Four genuine signed events arrived from the payment: Checkout completed, Invoice paid, Subscription created and Subscription updated. |
| 17:31:42 | Checkout completed returned HTTP 200 and the local hotel contract became `ACTIVE`. |
| Initial delivery window | The other three CLI forwarding requests reached their 30-second client timeout. This did not itself establish whether the application handler had finished. |
| By 17:32:23 | Checkout completed and Subscription created had processed successfully. Invoice paid and Subscription updated had failed ledger entries. The contract remained `ACTIVE`, with `reviewReason: null`. |
| Between delivery attempts | The harness was stopped and corrected, while retaining the same database, accepted offer, durable attempt and provider objects. Product code remained frozen. |
| 17:43:17 → 17:43:34 | Official resend of the original Invoice paid event arrived and returned HTTP 200. |
| 17:43:47 → 17:44:04 | Official resend of the original Subscription updated event arrived and returned HTTP 200. |
| From 17:44:32 | The verified payment snapshot was recorded; the ensuing exact signed-envelope duplicate proof and post-payment retry checks also passed. Provider uniqueness and local invariants passed, both actual-handler and transport counters were zero, and all four ledger entries were processed with no error. |

### What was established about the failures

The original receiver instrumentation decremented its in-flight counter only on HTTP response `finish`. A premature client close can omit that event even when the async application handler later completes. A local regression reproduced this distinction. The harness therefore incorrectly retained a transport count for aborted deliveries and omitted their envelopes from its original success-only capture path.

The two ledger failures were separate from that instrumentation defect. Their exact original exception codes were **not captured**: the frozen ledger retained only the generic error message. The corrected diagnostics identify those historical codes as `UNKNOWN_OLD_MESSAGE_ONLY`. Exhaustion of the product's bounded reconciliation retries under concurrent updates was considered a possible explanation, but it was **not established** and is not reported as a confirmed cause. Later successful provider reads and resends do not retrospectively identify the original exception codes.

Only the harness was corrected. It now tracks transport closure separately from the lifetime of the exact async webhook handler, captures the original bytes and signature after native verification, durably writes the private capture before claiming the ledger entry, and retains sanitized actual exception codes. Paid proof requires ledger coverage for every observed event, no remaining errors and no active handler. Resume invalidates cached verification booleans. Shutdown drains handlers before closing provider transport and Prisma.

### Recovery provenance

Recovery used the documented [`stripe events resend`](https://docs.stripe.com/cli/events/resend) command. Without `--webhook-endpoint`, Stripe delivers to the local CLI endpoint and the running listener forwards the event. The failed event IDs were resent sequentially, with genuine fresh delivery signatures:

| Event | Original ID reused | Final ledger result |
| --- | --- | --- |
| `checkout.session.completed` | `evt_1UhYQ5RVjquDKbe3UzV6mcut` | Processed, no error |
| `invoice.paid` | `evt_1UhYQ5RVjquDKbe3f4GFt9R1` | Processed, no error after official resend |
| `customer.subscription.updated` | `evt_1UhYQ5RVjquDKbe3L8MDpJnK` | Processed, no error after official resend |
| `customer.subscription.created` | `evt_1UhYQ5RVjquDKbe378TirL0R` | Processed, no error |

The unchanged signed handler and ledger performed their own retry claims. No ledger row was manually marked successful, no billing reconciliation endpoint was used to substitute for webhook success, and no additional Checkout, payment or Subscription was created for recovery. No local signature was generated for the real-provider evidence.

The duplicate proof then reposted the exact captured bytes and still-valid original signature from the genuine Invoice paid delivery. It received the processed-duplicate acknowledgement. The hotel handler invocation count, contract version and full ledger row remained unchanged. Both original and alternate post-payment Checkout requests were blocked with `HOTEL_BILLING_ALREADY_STARTED`.

## Portal browser observation

The real portal service validated the dedicated test configuration and created its session. Its configuration was active and test mode, with invoice history and payment-method updates enabled and subscription update, cancel and pause disabled.

The supervising browser review observed the actual Stripe-hosted Billing page showing:

- The sandbox identity and Pin&Go hotel sandbox name.
- The same synthetic two-room subscription at **USD 6.00 per month**.
- The next billing date displayed as **December 30, 2026**. This was a displayed schedule, not an executed renewal.
- The synthetic Visa ending in **4242** and controls to update or add a payment method.
- The **November 30, 2026 invoice marked Paid for USD 7.00**, including the USD 1.00 synthetic initial setup item.
- No visible subscription-change or cancellation controls, consistent with the dedicated configuration retrieved through the API.

This was a read-only visual review. No card changes, subscription changes or cancellation were submitted. The Stripe-hosted payment page had displayed Success. The cloud browser could not access the local return destination, so its rendering and navigation remain **NOT VERIFIED**.

## Preserved application state

The complete accepted offer and its hash remained unchanged. The complete local legacy `Subscription` sentinel, including timestamps and entitlements, remained unchanged. It represented seven locks and three smart properties locally; it was not an actual property Subscription at Stripe.

The hotel remained `PENDING_CONNECTIONS`. Its prepared profile, categories, two rooms and activity history were unchanged. All initial zero counts remained zero for properties, locks, reservations, access grants, NFC cards and assignments, PMS connections, OTA connections and sessions, distribution properties, invitations, pending signups, TTLock authentication, property devices, mobile-access credentials and messages. Payment did not activate hotel operations.

## Validation and remaining scope

The corrected harness passed **10 offline regression tests** and its focused TypeScript check before the resumed run. The offline tests include the actual HTTP client-abort scenario, durable original-envelope capture before ledger work, rejection of a different listener secret, and test-mode/private-file guards. Those offline fixtures are not counted as real-provider payment evidence.

The following remain outside this execution:

- Production deployment, production credentials, webhook endpoint subscriptions and operational readiness.
- The production key-prefix gate: the temporary `rkcs_test_` credential used an explicit test configuration through the existing service dependency interface. The production guard was not changed or certified.
- The application's common Stripe-client module: the harness used the real pinned SDK with the workspace's documented proxy-agent transport injection.
- Dashboard authentication and application onboarding/return-page browser flows.
- Actual coexistence with a Stripe property subscription or every other portal for a shared Customer. The local sentinel proves preservation of its local row, and this portal result applies to the dedicated configuration tested here.
- Real hotel tax treatment, automatic Tax, annual pricing, future renewals, asynchronous payment-method settlement, refunds, disputes, fraud alerts and cancellation lifecycle through real provider events.
- Any NFC dispenser, lock, room-access, PMS/Channex or operational hotel activation.

The [sanitized execution evidence](sandbox-certification-2026-11-30.evidence.json) reports all automated checks complete for this narrow scope and includes the initial incident and browser-review limits. Its provider-call history covers the resumed process; the pre-payment retry result was retained from the initial process. Original signed captures and hosted session URLs remain private artifacts; this report includes no credentials, signing secrets or launch URLs. The repeatable procedure and its safeguards are documented in [sandbox-certification.md](sandbox-certification.md).
