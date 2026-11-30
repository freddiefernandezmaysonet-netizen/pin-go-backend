import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { PrismaClient } from "@prisma/client";
import type Stripe from "stripe";
import { createHotelCommercialCheckout, handleHotelCommercialStripeEvent } from "../src/services/hotel-commercial-stripe.service.js";
import { fixtureConfig, fixtureOffer, stripeFixture } from "../src/services/hotel-commercial-stripe.test-fixtures.js";
import { claimStripeFinancialEvent, markStripeFinancialEventFailed, markStripeFinancialEventProcessed } from "../src/services/stripe-financial-event-ledger.service.js";

const databaseUrl = process.env.HOTEL_COMMERCIAL_TEST_DATABASE_URL;
if (databaseUrl) {
  const parsed = new URL(databaseUrl);
  if (!["postgres:", "postgresql:"].includes(parsed.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname) || parsed.pathname !== "/pingo_hotel_setup_test" ||
    [...parsed.searchParams.keys()].some(key => !["schema", "connection_limit", "pool_timeout"].includes(key))) {
    throw new Error("Hotel concurrency tests require the explicitly named local disposable database");
  }
}
const dbTest = databaseUrl ? test : test.skip;

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

type HeldRead = { kind: "read"; eventId: string; ordinal: number; release(): void };
/** Each snapshot is copied by the existing provider fixture before it is held.
 * Only provider latency is controlled; every application read/CAS/write is real
 * Prisma/PostgreSQL. Releasing one response at a time eliminates timing guesses. */
class SubscriptionReadBarriers {
  readonly context = new AsyncLocalStorage<string>();
  readonly counts = new Map<string, number>();
  private slots = new Map<string, ReturnType<typeof deferred<HeldRead>>>();
  private releases: Array<() => void> = [];
  private enabled = true;

  next(eventId: string, ordinal: number) {
    const key = `${eventId}:${ordinal}`;
    let slot = this.slots.get(key);
    if (!slot) { slot = deferred<HeldRead>(); this.slots.set(key, slot); }
    return slot.promise;
  }
  async hold(snapshot: Stripe.Subscription) {
    const eventId = this.context.getStore();
    if (!this.enabled || !eventId) return snapshot;
    const ordinal = (this.counts.get(eventId) ?? 0) + 1;
    this.counts.set(eventId, ordinal);
    const gate = deferred<void>();
    const release = () => gate.resolve();
    this.releases.push(release);
    const key = `${eventId}:${ordinal}`;
    let slot = this.slots.get(key);
    if (!slot) { slot = deferred<HeldRead>(); this.slots.set(key, slot); }
    slot.resolve({ kind: "read", eventId, ordinal, release });
    await gate.promise;
    return snapshot;
  }
  releaseAll() { this.enabled = false; for (const release of this.releases) release(); }
}

type InitialState = "active" | "awaiting_payment" | "unbound";
async function seed(initialState: InitialState = "active") {
  const db = new PrismaClient({ datasources: { db: { url: databaseUrl! } } });
  const tag = randomUUID().replaceAll("-", "");
  const provider = stripeFixture();
  const customerId = `cus_concurrency_${tag}`;
  const org = await db.organization.create({ data: { id: `hotel-concurrency-${tag}`, name: "Synthetic concurrency hotel", stripeCustomerId: customerId } });
  const owner = await db.dashboardUser.create({ data: { organizationId: org.id, email: `hotel-concurrency-${tag}@example.invalid`,
    passwordHash: "synthetic-not-a-login-hash", role: "ORG_ADMIN", isActive: true } });
  const hotel = await db.hotelSetup.create({ data: { organizationId: org.id, clientRequestId: randomUUID(), requestFingerprint: "a".repeat(64),
    name: "Synthetic concurrency hotel", status: "PENDING_CONNECTIONS", createdByUserId: owner.id, updatedByUserId: owner.id } });
  const row = fixtureOffer({ id: `offer_${tag}`, organizationId: org.id, hotelSetupId: hotel.id,
    createdByUserId: owner.id, updatedByUserId: owner.id, publishedByUserId: owner.id, acceptedByUserId: owner.id });
  const offer = await db.hotelCommercialOffer.create({ data: { ...row, services: row.services as any, oneTimeCharges: row.oneTimeCharges as any } });
  const contract = await db.hotelBillingContract.create({ data: { organizationId: org.id, hotelSetupId: hotel.id, acceptedOfferId: offer.id } });
  const legacy = await db.subscription.create({ data: { organizationId: org.id, stripeCustomerId: customerId,
    stripeSubscriptionId: `sub_legacy_${tag}`, status: "ACTIVE", entitledLocks: 7, entitledSmartProperties: 3 } });
  provider.customer(customerId, org.id);
  const actor = { id: owner.id, orgId: org.id, role: "ORG_ADMIN" };
  const deps = { stripe: provider.stripe, config: fixtureConfig };
  const result = await createHotelCommercialCheckout(db, actor, hotel.id, { requestId: randomUUID(), offerId: offer.id,
    version: offer.version, snapshotHash: offer.snapshotHash!, language: "es" }, deps);
  const attempt = await db.hotelCheckoutAttempt.findUniqueOrThrow({ where: { id: result.attemptId } });
  const paid = provider.complete(attempt.stripeCheckoutSessionId!, initialState !== "awaiting_payment");
  // The active and awaiting-payment fixtures are established through the real
  // handler. The unbound fixture deliberately stops before any webhook arrives.
  if (initialState !== "unbound") {
    await handleHotelCommercialStripeEvent(db, provider.event("checkout.session.completed", paid.session), deps);
  }
  return { db, tag, org, owner, hotel, offer, contract, legacy, actor, deps, provider, paid, eventIds: [] as string[] };
}
type Fixture = Awaited<ReturnType<typeof seed>>;

async function withFixture(run: (f: Fixture) => Promise<void>, initialState: InitialState = "active") {
  const f = await seed(initialState);
  try { await run(f); }
  finally {
    await f.db.stripeEventLog.deleteMany({ where: { stripeId: { in: f.eventIds } } });
    await f.db.hotelCheckoutAttempt.deleteMany({ where: { organizationId: f.org.id } });
    await f.db.hotelBillingContract.deleteMany({ where: { organizationId: f.org.id } });
    await f.db.hotelCommercialCommand.deleteMany({ where: { organizationId: f.org.id } });
    await f.db.hotelCommercialOffer.deleteMany({ where: { organizationId: f.org.id } });
    await f.db.hotelBillingCustomerProvisioning.deleteMany({ where: { organizationId: f.org.id } });
    await f.db.hotelSetup.deleteMany({ where: { organizationId: f.org.id } });
    await f.db.subscription.deleteMany({ where: { organizationId: f.org.id } });
    await f.db.dashboardUser.deleteMany({ where: { organizationId: f.org.id } });
    await f.db.organization.delete({ where: { id: f.org.id } });
    await f.db.$disconnect();
  }
}

function event(f: Fixture, type: string, object: unknown) {
  const id = `evt_concurrency_${f.tag}_${f.eventIds.length}`;
  f.eventIds.push(id);
  return f.provider.event(type, structuredClone(object), { id });
}

/** Exercise real ledger claims/completion around the real domain dispatcher.
 * Signature parsing is covered by the frozen HTTP suite; these synthetic
 * provider fixtures are never described as real Stripe deliveries. */
async function deliver(f: Fixture, incoming: Stripe.Event) {
  const claim = await claimStripeFinancialEvent(f.db, incoming);
  assert.equal(claim.shouldProcess, true);
  try {
    const result = await handleHotelCommercialStripeEvent(f.db, incoming, f.deps);
    assert.equal(result.handled, true);
    await markStripeFinancialEventProcessed(f.db, incoming.id);
    return result;
  } catch (error) {
    await markStripeFinancialEventFailed(f.db, incoming.id, error);
    throw error;
  }
}

async function assertPreserved(f: Fixture) {
  assert.deepEqual(await f.db.subscription.findUnique({ where: { organizationId: f.org.id } }), f.legacy);
  assert.deepEqual(await f.db.hotelCommercialOffer.findUnique({ where: { id: f.offer.id } }), f.offer);
  assert.equal((await f.db.hotelSetup.findUniqueOrThrow({ where: { id: f.hotel.id } })).status, "PENDING_CONNECTIONS");
  assert.equal(await f.db.property.count({ where: { organizationId: f.org.id } }), 0);
  assert.equal(await f.db.hotelCheckoutAttempt.count({ where: { contractId: f.contract.id } }), 1);
  assert.equal(f.provider.state.sessions.size, 1);
  assert.equal(f.provider.state.subscriptions.size, 1);
  assert.equal(f.provider.state.invoices.size, 1);
  assert.equal(f.provider.state.checkoutRequests.length, 1);
}

async function assertFourEventBurst(t: TestContext, f: Fixture, initialBinding = false) {
  const before = await f.db.hotelBillingContract.findUniqueOrThrow({ where: { id: f.contract.id } });
  const incoming = [
    event(f, "checkout.session.completed", f.paid.session),
    event(f, "invoice.paid", f.paid.invoice),
    event(f, "customer.subscription.created", f.paid.sub),
    event(f, "customer.subscription.updated", f.paid.sub),
  ];
  const barriers = new SubscriptionReadBarriers();
  f.provider.state.onRetrieveSubscription = value => barriers.hold(value);
  t.signal.addEventListener("abort", () => barriers.releaseAll(), { once: true });
  type Outcome = { kind: "done"; eventId: string; ok: boolean; code?: string; httpStatus?: number };
  const results = new Map<string, Outcome>();
  const done = new Map<string, Promise<Outcome>>();
  const start = (value: Stripe.Event) => done.set(value.id, barriers.context.run(value.id, () => deliver(f, value)).then(
    () => { const result: Outcome = { kind: "done", eventId: value.id, ok: true }; results.set(value.id, result); return result; },
    error => { const result: Outcome = { kind: "done", eventId: value.id, ok: false, code: error?.code ?? error?.name, httpStatus: error?.status };
      results.set(value.id, result); return result; },
  ));
  const ordinal = new Map(incoming.map(value => [value.id, 1]));
  const nextOrDone = (value: Stripe.Event) => Promise.race([barriers.next(value.id, ordinal.get(value.id)!), done.get(value.id)!]);
  async function releaseNext(value: Stripe.Event) {
    const nextOrdinal = ordinal.get(value.id)!;
    assert(nextOrdinal <= 16, "A finite four-event burst did not converge");
    const held = await nextOrDone(value);
    if (held.kind === "done") return;
    held.release(); ordinal.set(value.id, nextOrdinal + 1);
    // A correction can accept an already-equal verified projection without
    // reading Stripe again. Never require an implementation-specific retry.
    await nextOrDone(value);
  }
  try {
    if (initialBinding) {
      const [checkout, invoice, created, updated] = incoming as [Stripe.Event, Stripe.Event, Stripe.Event, Stripe.Event];
      assert.equal(before.stripeSubscriptionId, null);
      // Invoice has no hotel metadata in this fixture. Its first subscription
      // request discovers the contract; its second belongs to reconciliation.
      for (const value of [invoice, created, updated]) start(value);
      assert.equal((await nextOrDone(invoice)).kind, "read");
      await releaseNext(invoice);
      for (const value of [invoice, created, updated]) {
        assert.equal((await nextOrDone(value)).kind, "read", "Hold the unbound reconciliation before Checkout binds it");
      }
      start(checkout);
      assert.equal((await nextOrDone(checkout)).kind, "read");
      // Checkout has now bound the subscription but is still held before its
      // ACTIVE write. Let the three older unbound observations restart first.
      for (const value of [invoice, created, updated]) await releaseNext(value);
    } else {
      for (const value of incoming) start(value);
      // All four handlers read the same persisted version before any provider
      // response is released. No timer or scheduler luck establishes it.
      await Promise.all(incoming.map(value => nextOrDone(value)));
    }
    while (results.size < incoming.length) {
      for (const value of incoming) {
        if (results.has(value.id)) continue;
        await releaseNext(value);
      }
    }
    const stored = await f.db.hotelBillingContract.findUniqueOrThrow({ where: { id: f.contract.id } });
    const logs = await f.db.stripeEventLog.findMany({ where: { stripeId: { in: incoming.map(value => value.id) } } });
    const failed = [...results.values()].filter(value => !value.ok);
    t.diagnostic(JSON.stringify({ initialStatus: before.status, initialVersion: before.version, initialBinding,
      eventResults: [...results.values()], subscriptionReads: Object.fromEntries(barriers.counts),
      contractStatus: stored.status, contractVersion: stored.version, reviewReason: stored.reviewReason,
      ledgerProcessed: logs.filter(value => value.processedAt && !value.error).length,
      ledgerFailed: logs.filter(value => value.error).length }));
    assert.equal(stored.status, "ACTIVE"); assert.equal(stored.reviewReason, null);
    assert.equal(stored.stripeSubscriptionId, f.paid.sub.id);
    assert.equal(stored.lastInvoiceId, f.paid.invoice.id); assert.equal(stored.lastInvoiceStatus, "paid");
    await assertPreserved(f);
    assert.deepEqual(failed, [], "Every distinct event operation must finish; identical evidence must not consume the retry budget");
    assert.equal(logs.length, 4); assert(logs.every(value => value.processedAt && !value.error));
  } finally {
    barriers.releaseAll(); await Promise.all(done.values());
  }
}

dbTest("four distinct concurrent paid events all finish with a clean financial ledger", { timeout: 30000 }, async t => {
  await withFixture(async f => {
    assert.equal((await f.db.hotelBillingContract.findUniqueOrThrow({ where: { id: f.contract.id } })).status, "ACTIVE");
    await assertFourEventBurst(t, f);
  });
});

dbTest("four distinct events converge on the first settled payment from a bound awaiting-payment contract", { timeout: 30000 }, async t => {
  await withFixture(async f => {
    const before = await f.db.hotelBillingContract.findUniqueOrThrow({ where: { id: f.contract.id } });
    assert.equal(before.status, "AWAITING_PAYMENT"); assert.equal(before.stripeSubscriptionId, f.paid.sub.id);
    f.paid = f.provider.complete(f.paid.session.id, true);
    await assertFourEventBurst(t, f);
  }, "awaiting_payment");
});

dbTest("the initial four-event burst binds one subscription and settles every distinct ledger operation", { timeout: 30000 }, async t => {
  await withFixture(async f => {
    await assertFourEventBurst(t, f, true);
  }, "unbound");
});

dbTest("an older paid observation cannot overwrite a concurrently confirmed cancellation", { timeout: 30000 }, async () => {
  await withFixture(async f => {
    const entered = deferred<void>(), release = deferred<void>();
    let first = true;
    f.provider.state.onRetrieveSubscription = async value => {
      if (first) { first = false; entered.resolve(); await release.promise; }
      return value;
    };
    const older = deliver(f, event(f, "invoice.paid", f.paid.invoice));
    try {
      await entered.promise;
      f.paid.sub.status = "canceled"; f.paid.sub.canceled_at = Math.floor(Date.now() / 1000);
      await deliver(f, event(f, "customer.subscription.deleted", f.paid.sub));
      release.resolve(); await older;
      const stored = await f.db.hotelBillingContract.findUniqueOrThrow({ where: { id: f.contract.id } });
      assert.equal(stored.status, "CANCELED"); assert.equal(stored.stripeStatus, "canceled"); assert.equal(stored.reviewReason, null);
      await assertPreserved(f);
    } finally { release.resolve(); await Promise.allSettled([older]); }
  });
});

dbTest("an older paid observation cannot clear a concurrently recorded financial risk review", { timeout: 30000 }, async () => {
  await withFixture(async f => {
    const entered = deferred<void>(), release = deferred<void>();
    let first = true;
    f.provider.state.onRetrieveSubscription = async value => {
      if (first) { first = false; entered.resolve(); await release.promise; }
      return value;
    };
    const older = deliver(f, event(f, "invoice.paid", f.paid.invoice));
    try {
      await entered.promise;
      const charge = { id: `ch_concurrency_${f.tag}`, invoice: f.paid.invoice.id, customer: f.paid.session.customer, livemode: false } as Stripe.Charge;
      f.provider.state.charges.set(charge.id, charge);
      const risk = event(f, "charge.dispute.created", { id: `dp_concurrency_${f.tag}`, charge: charge.id });
      await deliver(f, risk);
      release.resolve(); await older;
      const stored = await f.db.hotelBillingContract.findUniqueOrThrow({ where: { id: f.contract.id } });
      assert.equal(stored.status, "REQUIRES_REVIEW"); assert.equal(stored.reviewReason, `STRIPE_RISK:${risk.type}:${risk.id}`);
      await assertPreserved(f);
    } finally { release.resolve(); await Promise.allSettled([older]); }
  });
});
