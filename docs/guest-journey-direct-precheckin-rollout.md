# Scoped Direct Booking pre-check-in handoff (draft; OFF by default)

The existing SMS and email QA pilots verified separate receipt loops. This change
uses their canonical materializer, durable E7 attempt, signed receipt storage
and receipt reconciler for **native Direct Booking** only. A single explicitly
scoped organization/property is required. No schema, scheduling lead, access
validity, payment, cleaning, OTA/Channex, manual booking or Legacy unscoped changes.

## Production prerequisites (not authorization to deploy)

- Both the exact current API and reservation worker require their own reviewed
  release candidate. This stacked draft uses worker baseline #572; API #573 has
  a separate production baseline; port/retest the API patch before deployment.
- Ensure both services have matching normal production Resend namespace, Twilio
  account, authenticated webhook secrets, account binding and existing
  MESSAGE_DELIVERY_WEBHOOKS_ENABLED enabled. Do not use the QA sender or key.
- Global APMS profile remains off, global inbox/recovery unchanged, QA canary
  remains off. Do not activate any unrelated owner. No external provider sends
  are allowed in the lab.
- Set scope variables GUEST_JOURNEY_DIRECT_PRECHECKIN_ORGANIZATION_ID and
  GUEST_JOURNEY_DIRECT_PRECHECKIN_PROPERTY_ID only for the authorized property.
  First stage GUEST_JOURNEY_DIRECT_PRECHECKIN_RECEIPTS_ENABLED=1 with
  GUEST_JOURNEY_DIRECT_PRECHECKIN_EXECUTE=0. In this staging state the scoped
  Legacy sender establishes durable LEGACY_IN_FLIGHT ownership before its
  provider call using the same reservation lock as APMS. Outside the scope
  Legacy acts exactly as before. Wait for all older Legacy sender instances
  and in-flight calls to drain; a code deployment alone cannot certify this.
- Only after reviewing scope, earlier sends, pending legacy retries and both
  services, elect APMS execution via GUEST_JOURNEY_DIRECT_PRECHECKIN_EXECUTE=1.
  Signed tags/paths distinguish the scoped APMS outbox from Legacy; recover
  only exact direct intent/provider/account/recipient matches. The optional
  SMS lookup flag GUEST_JOURNEY_DIRECT_PRECHECKIN_SMS_LOOKUP_ENABLED=1 enables
  authenticated GET-only verification with three durable claims per message,
  five minutes apart and one provider read per owner tick.
- Keep 24h arrival and separate channel consent/catch-up rules untouched.
  Existing effects, even uncertain markers, are not recreated. Changed
  dates, consent or cancellation before dispatch stop the old effect; the
  draft deliberately leaves exceptional stale/uncertain work visible
  rather than auto-replaying it. A later revision may implement separately
  reviewed automatic content reconciliation for still-eligible changed dates.

## Shutdown

Set execution OFF first; leave receipt-only scope active until outstanding
claims converge. Never reset E7_SENDING, E7_OWNED or LEGACY_IN_FLIGHT fences.
The legacy path must not replay an already owned effect. Turn receipt path
OFF only after terminal evidence/drain. Retain all existing evidence. No merge
or production activation is included here.

## Evidence and remaining limits

The isolated PostgreSQL test drives real materialization, durable owner claim,
mock provider acknowledgments, locally signed callbacks before provider-ID
binding, receipt recovery and terminal intent state. It separately covers
Twilio lost-receipt GET via an injected fake transport, tenant isolation,
legacy ownership under concurrency, consent, stale dates and cancellation.
Local callback signatures are test evidence, not live delivery. The earlier
real QA certifications are separate. No booking, payment, message, key or
real property is touched by this draft. Evidence of real first-send
transition, exact sender ownership and complete access/cleaning lifecycle
still requires separately authorized production validation.
