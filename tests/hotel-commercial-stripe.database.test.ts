import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import type Stripe from "stripe";
import {
  createHotelCommercialCheckout, createHotelCommercialPortal, handleHotelCommercialStripeEvent,
  isHotelCommercialSubscription, reconcileHotelCommercialBilling,
} from "../src/services/hotel-commercial-stripe.service.js";
import { fixtureConfig, fixtureOffer, stripeFixture } from "../src/services/hotel-commercial-stripe.test-fixtures.js";

const databaseUrl = process.env.HOTEL_COMMERCIAL_TEST_DATABASE_URL;
if (databaseUrl) {
  const parsed = new URL(databaseUrl);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname) || parsed.pathname !== "/pingo_hotel_setup_test") {
    throw new Error("Hotel Stripe database tests require the explicitly named local disposable database");
  }
}
const dbTest = databaseUrl ? test : test.skip;

async function fixture(run: (f: Awaited<ReturnType<typeof seed>>) => Promise<void>, options: { legacy?: boolean; customer?: boolean } = {}) {
  const f = await seed(options);
  try { await run(f); }
  finally {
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
async function seed(options: { legacy?: boolean; customer?: boolean } = {}) {
  const db = new PrismaClient({ datasources: { db: { url: databaseUrl! } } });
  const tag = randomUUID().replaceAll("-", "");
  const provider = stripeFixture();
  const hasCustomer = options.customer !== false;
  const customerId = `cus_hotel_test_${tag}`;
  const org = await db.organization.create({ data: { id: `hotel-billing-test-${tag}`, name: "Synthetic hotel billing test", stripeCustomerId: hasCustomer ? customerId : null } });
  const owner = await db.dashboardUser.create({ data: { organizationId: org.id, email: `hotel-billing-${tag}@example.invalid`, passwordHash: "synthetic-not-a-login-hash", role: "ORG_ADMIN", isActive: true } });
  const hotel = await db.hotelSetup.create({ data: { organizationId: org.id, clientRequestId: randomUUID(), requestFingerprint: "a".repeat(64), name: "Synthetic Hotel", status: "PENDING_CONNECTIONS", createdByUserId: owner.id, updatedByUserId: owner.id } });
  const row = fixtureOffer({ id: `offer_${tag}`, organizationId: org.id, hotelSetupId: hotel.id, createdByUserId: owner.id, updatedByUserId: owner.id, publishedByUserId: owner.id, acceptedByUserId: owner.id });
  // These are synthetic accepted fixtures; acceptance/immutability is exercised
  // separately by the offer-domain suite against these same DB constraints.
  const offer = await db.hotelCommercialOffer.create({ data: { ...row, services: row.services as any, oneTimeCharges: row.oneTimeCharges as any } });
  const contract = await db.hotelBillingContract.create({ data: { organizationId: org.id, hotelSetupId: hotel.id, acceptedOfferId: offer.id } });
  const legacy = options.legacy === false ? null : await db.subscription.create({ data: { organizationId: org.id, stripeCustomerId: hasCustomer ? customerId : null,
    stripeSubscriptionId: `sub_legacy_${tag}`, status: "ACTIVE", entitledLocks: 7, entitledSmartProperties: 3,
    stripeSubscriptionItemId: `si_legacy_${tag}`, stripeSmartSubscriptionItemId: `si_smart_${tag}` } });
  if (hasCustomer) provider.customer(customerId, org.id);
  const actor = { id: owner.id, orgId: org.id, role: "ORG_ADMIN" };
  const input = { requestId: randomUUID(), offerId: offer.id, version: offer.version, snapshotHash: offer.snapshotHash!, language: "es" as const };
  const deps = { stripe: provider.stripe, config: fixtureConfig };
  return { db, provider, org, owner, hotel, offer, contract, legacy, actor, input, deps };
}
async function checkout(f: Awaited<ReturnType<typeof seed>>) {
  const result = await createHotelCommercialCheckout(f.db, f.actor, f.hotel.id, f.input, f.deps);
  const attempt = await f.db.hotelCheckoutAttempt.findUniqueOrThrow({ where: { id: result.attemptId } });
  return { result, attempt, sessionId: attempt.stripeCheckoutSessionId! };
}

dbTest("hotel paid, overdue and cancellation events never replace legacy property subscription or activate hotel structure", async () => {
  await fixture(async f => {
    const { sessionId } = await checkout(f);
    const { sub, session } = f.provider.complete(sessionId);
    await handleHotelCommercialStripeEvent(f.db, f.provider.event("checkout.session.completed", session), f.deps);
    assert.equal((await f.db.hotelBillingContract.findUniqueOrThrow({ where: { id: f.contract.id } })).status, "ACTIVE");
    sub.status = "past_due";
    await handleHotelCommercialStripeEvent(f.db, f.provider.event("invoice.payment_failed", f.provider.state.invoices.get(String(sub.latest_invoice))), f.deps);
    assert.equal((await f.db.hotelBillingContract.findUniqueOrThrow({ where: { id: f.contract.id } })).status, "PAST_DUE");
    sub.cancel_at_period_end = true;
    await handleHotelCommercialStripeEvent(f.db, f.provider.event("customer.subscription.updated", sub), f.deps);
    assert.equal((await f.db.hotelBillingContract.findUniqueOrThrow({ where: { id: f.contract.id } })).cancelAtPeriodEnd, true);
    sub.status = "canceled";
    await handleHotelCommercialStripeEvent(f.db, f.provider.event("customer.subscription.deleted", sub), f.deps);
    assert.equal((await f.db.hotelBillingContract.findUniqueOrThrow({ where: { id: f.contract.id } })).status, "CANCELED");
    assert.deepEqual(await f.db.subscription.findUnique({ where: { organizationId: f.org.id } }), f.legacy);
    assert.equal((await f.db.hotelSetup.findUniqueOrThrow({ where: { id: f.hotel.id } })).status, "PENDING_CONNECTIONS");
    assert.equal(await f.db.property.count({ where: { organizationId: f.org.id } }), 0);
    assert.equal(f.provider.state.customerRequests.length, 0);
    await assert.rejects(createHotelCommercialCheckout(f.db, f.actor, f.hotel.id, { ...f.input, requestId: randomUUID() }, f.deps), { code: "HOTEL_BILLING_ALREADY_STARTED" });
  });
});

dbTest("concurrent browser requests converge on one durable Checkout and one remote session", async () => {
  await fixture(async f => {
    const results = await Promise.all([
      createHotelCommercialCheckout(f.db, f.actor, f.hotel.id, f.input, f.deps),
      createHotelCommercialCheckout(f.db, f.actor, f.hotel.id, { ...f.input, requestId: randomUUID() }, f.deps),
    ]);
    assert.equal(new Set(results.map(r => r.attemptId)).size, 1);
    assert.equal(new Set(results.map(r => r.url)).size, 1);
    assert.equal(f.provider.state.sessions.size, 1);
    assert.equal(new Set(f.provider.state.checkoutRequests.map(r => r.key)).size, 1);
    assert.equal(await f.db.hotelCheckoutAttempt.count({ where: { contractId: f.contract.id } }), 1);
    assert.deepEqual(await f.db.subscription.findUnique({ where: { organizationId: f.org.id } }), f.legacy);
  });
});

dbTest("lost Checkout response is recovered by owner refresh using the same immutable request and idempotency key", async () => {
  await fixture(async f => {
    f.provider.state.loseNextCheckoutResponse = true;
    await assert.rejects(createHotelCommercialCheckout(f.db, f.actor, f.hotel.id, f.input, f.deps), { code: "HOTEL_CHECKOUT_RESULT_UNKNOWN" });
    const uncertain = await f.db.hotelCheckoutAttempt.findFirstOrThrow({ where: { contractId: f.contract.id } });
    assert.equal(uncertain.status, "REQUIRES_RECONCILIATION"); assert.equal(uncertain.stripeCheckoutSessionId, null);
    await reconcileHotelCommercialBilling(f.db, f.actor, f.hotel.id, f.deps);
    const recovered = await f.db.hotelCheckoutAttempt.findUniqueOrThrow({ where: { id: uncertain.id } });
    assert.equal(recovered.status, "OPEN"); assert(recovered.stripeCheckoutSessionId);
    assert.equal(f.provider.state.sessions.size, 1);
    assert.equal(f.provider.state.checkoutRequests.length, 2);
    assert.deepEqual(f.provider.state.checkoutRequests[0], f.provider.state.checkoutRequests[1]);
  });
});

dbTest("unknown Checkout beyond the safe idempotency window blocks further creation", async () => {
  await fixture(async f => {
    f.provider.state.loseNextCheckoutResponse = true;
    await assert.rejects(createHotelCommercialCheckout(f.db, f.actor, f.hotel.id, f.input, f.deps), { code: "HOTEL_CHECKOUT_RESULT_UNKNOWN" });
    const before = f.provider.state.checkoutRequests.length;
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await assert.rejects(reconcileHotelCommercialBilling(f.db, f.actor, f.hotel.id, { ...f.deps, now: () => future }), { code: "HOTEL_CHECKOUT_RECONCILIATION_REQUIRED" });
    assert.equal(f.provider.state.checkoutRequests.length, before);
    assert.equal(await f.db.hotelCheckoutAttempt.count({ where: { contractId: f.contract.id } }), 1);
  });
});

dbTest("lost Customer creation response reuses its durable operation and never fabricates a legacy subscription", async () => {
  await fixture(async f => {
    f.provider.state.loseNextCustomerResponse = true;
    await assert.rejects(createHotelCommercialCheckout(f.db, f.actor, f.hotel.id, f.input, f.deps), { code: "HOTEL_BILLING_CUSTOMER_RESULT_UNKNOWN" });
    await reconcileHotelCommercialBilling(f.db, f.actor, f.hotel.id, f.deps);
    assert.equal(f.provider.state.customers.size, 1);
    assert.equal(f.provider.state.customerRequests.length, 2);
    assert.deepEqual(f.provider.state.customerRequests[0], f.provider.state.customerRequests[1]);
    assert.equal(await f.db.subscription.count({ where: { organizationId: f.org.id } }), 0);
    const org = await f.db.organization.findUniqueOrThrow({ where: { id: f.org.id } });
    assert(org.stripeCustomerId);
  }, { legacy: false, customer: false });
});

dbTest("provider-confirmed expiration allows one fresh attempt only after an explicit new request", async () => {
  await fixture(async f => {
    const { sessionId } = await checkout(f);
    f.provider.state.sessions.get(sessionId)!.status = "expired";
    await reconcileHotelCommercialBilling(f.db, f.actor, f.hotel.id, f.deps);
    await assert.rejects(createHotelCommercialCheckout(f.db, f.actor, f.hotel.id, f.input, f.deps), { code: "HOTEL_CHECKOUT_EXPIRED" });
    assert.equal(f.provider.state.sessions.size, 1);
    const fresh = await createHotelCommercialCheckout(f.db, f.actor, f.hotel.id, { ...f.input, requestId: randomUUID() }, f.deps);
    assert(fresh.url); assert.equal(f.provider.state.sessions.size, 2);
  });
});

dbTest("completed Checkout with asynchronous payment pending stays awaiting payment until settled invoice evidence", async () => {
  await fixture(async f => {
    const { sessionId } = await checkout(f);
    const { session, sub, invoice } = f.provider.complete(sessionId, false);
    assert.equal(sub.status, "active");
    await handleHotelCommercialStripeEvent(f.db, f.provider.event("checkout.session.completed", session), f.deps);
    assert.equal((await f.db.hotelBillingContract.findUniqueOrThrow({ where: { id: f.contract.id } })).status, "AWAITING_PAYMENT");
    const completed = f.provider.complete(sessionId, true);
    await handleHotelCommercialStripeEvent(f.db, f.provider.event("checkout.session.async_payment_succeeded", completed.session), f.deps);
    assert.equal((await f.db.hotelBillingContract.findUniqueOrThrow({ where: { id: f.contract.id } })).status, "ACTIVE");
    // A delayed failed payload must re-read the current paid provider objects.
    await handleHotelCommercialStripeEvent(f.db, f.provider.event("invoice.payment_failed", invoice), f.deps);
    assert.equal((await f.db.hotelBillingContract.findUniqueOrThrow({ where: { id: f.contract.id } })).status, "ACTIVE");
  });
});

dbTest("subscription webhook recovers a missing Session response through persisted attempt and provider graph", async () => {
  await fixture(async f => {
    f.provider.state.loseNextCheckoutResponse = true;
    await assert.rejects(createHotelCommercialCheckout(f.db, f.actor, f.hotel.id, f.input, f.deps));
    const sessionId = [...f.provider.state.sessions.keys()][0]!;
    const { sub } = f.provider.complete(sessionId);
    await handleHotelCommercialStripeEvent(f.db, f.provider.event("customer.subscription.created", sub), f.deps);
    const stored = await f.db.hotelBillingContract.findUniqueOrThrow({ where: { id: f.contract.id } });
    assert.equal(stored.stripeSubscriptionId, sub.id); assert.equal(stored.status, "ACTIVE");
    assert.equal((await f.db.hotelCheckoutAttempt.findFirstOrThrow({ where: { contractId: stored.id } })).stripeCheckoutSessionId, sessionId);
    assert.equal(f.provider.state.sessions.size, 1);
  });
});

dbTest("an older in-flight provider observation cannot overwrite a newer reconciliation", async () => {
  await fixture(async f => {
    const { sessionId } = await checkout(f);
    const { session, sub } = f.provider.complete(sessionId);
    await handleHotelCommercialStripeEvent(f.db, f.provider.event("checkout.session.completed", session), f.deps);
    let entered!: () => void; const observed = new Promise<void>(resolve => { entered = resolve; });
    let unblock!: () => void; const held = new Promise<void>(resolve => { unblock = resolve; });
    let first = true;
    f.provider.state.onRetrieveSubscription = async value => { if (first) { first = false; entered(); await held; } return value; };
    const older = reconcileHotelCommercialBilling(f.db, f.actor, f.hotel.id, f.deps);
    await observed;
    sub.status = "past_due";
    await reconcileHotelCommercialBilling(f.db, f.actor, f.hotel.id, f.deps);
    unblock(); await older;
    const stored = await f.db.hotelBillingContract.findUniqueOrThrow({ where: { id: f.contract.id } });
    assert.equal(stored.status, "PAST_DUE"); assert.equal(stored.stripeStatus, "past_due");
  });
});

dbTest("refund and fraud risk review is idempotent and survives subsequent paid events", async () => {
  await fixture(async f => {
    const { sessionId } = await checkout(f);
    const { session, sub, invoice } = f.provider.complete(sessionId);
    await handleHotelCommercialStripeEvent(f.db, f.provider.event("checkout.session.completed", session), f.deps);
    const charge = { id: "ch_hotel_synthetic", invoice: invoice.id, customer: session.customer, livemode: false } as Stripe.Charge;
    f.provider.state.charges.set(charge.id, charge);
    const risk = f.provider.event("radar.early_fraud_warning.created", { id: "issfr_fixture", charge: charge.id });
    await handleHotelCommercialStripeEvent(f.db, risk, f.deps);
    const reviewed = await f.db.hotelBillingContract.findUniqueOrThrow({ where: { id: f.contract.id } });
    assert.equal(reviewed.status, "REQUIRES_REVIEW");
    await handleHotelCommercialStripeEvent(f.db, risk, f.deps);
    assert.deepEqual(await f.db.hotelBillingContract.findUnique({ where: { id: f.contract.id } }), reviewed);
    await handleHotelCommercialStripeEvent(f.db, f.provider.event("invoice.paid", invoice), f.deps);
    assert.equal((await f.db.hotelBillingContract.findUniqueOrThrow({ where: { id: f.contract.id } })).status, "REQUIRES_REVIEW");
    assert.deepEqual(await f.db.subscription.findUnique({ where: { organizationId: f.org.id } }), f.legacy);
    assert.equal(await isHotelCommercialSubscription(f.db, { ...sub, metadata: {} }), true);
  });
});

dbTest("Connect-scoped hotel event is consumed without changing platform contracts or legacy entitlements", async () => {
  await fixture(async f => {
    const { sessionId } = await checkout(f);
    const { session } = f.provider.complete(sessionId);
    const before = await f.db.hotelBillingContract.findUnique({ where: { id: f.contract.id } });
    const result = await handleHotelCommercialStripeEvent(f.db, f.provider.event("checkout.session.completed", session, { account: "acct_other_connected" }), f.deps);
    assert.equal(result.handled, true);
    assert.deepEqual(await f.db.hotelBillingContract.findUnique({ where: { id: f.contract.id } }), before);
    assert.deepEqual(await f.db.subscription.findUnique({ where: { organizationId: f.org.id } }), f.legacy);
    await assert.rejects(handleHotelCommercialStripeEvent(f.db, f.provider.event("checkout.session.completed", { id: "cs_unknown", metadata: { flow: "hotel_commercial_v1" } }), f.deps), { code: "HOTEL_BILLING_EVENT_UNRESOLVED" });
    assert.equal(await isHotelCommercialSubscription(f.db, { id: "sub_unknown", metadata: { flow: "hotel_commercial_v1" } } as unknown as Stripe.Subscription), true);
  });
});

dbTest("customer conflict, unauthorized actor, and unagreed input fail before another remote Checkout", async () => {
  await fixture(async f => {
    await f.db.subscription.update({ where: { organizationId: f.org.id }, data: { stripeCustomerId: "cus_conflicting_synthetic" } });
    await assert.rejects(createHotelCommercialCheckout(f.db, f.actor, f.hotel.id, f.input, f.deps), { code: "HOTEL_BILLING_CUSTOMER_CONFLICT" });
    assert.equal(f.provider.state.checkoutRequests.length, 0);
    assert.equal((await f.db.hotelBillingContract.findUniqueOrThrow({ where: { id: f.contract.id } })).status, "REQUIRES_REVIEW");
    await assert.rejects(createHotelCommercialCheckout(f.db, { ...f.actor, orgId: "other_org" }, f.hotel.id, f.input, f.deps), { code: "HOTEL_OWNER_REQUIRED" });
    await assert.rejects(createHotelCommercialCheckout(f.db, f.actor, f.hotel.id, { ...f.input, unitAmount: 1 }, f.deps), { code: "HOTEL_COMMERCIAL_INPUT_INVALID" });
  });
});

dbTest("hotel portal verifies dedicated configuration and cannot accept caller-controlled customer or subscription IDs", async () => {
  await fixture(async f => {
    const { sessionId } = await checkout(f);
    const { session } = f.provider.complete(sessionId);
    await handleHotelCommercialStripeEvent(f.db, f.provider.event("checkout.session.completed", session), f.deps);
    f.provider.state.portalUnsafe = true;
    await assert.rejects(createHotelCommercialPortal(f.db, f.actor, f.hotel.id, { language: "en" }, f.deps), { code: "HOTEL_BILLING_PORTAL_CONFIGURATION_UNSAFE" });
    assert.equal(f.provider.state.portalRequests.length, 0);
    f.provider.state.portalUnsafe = false;
    const result = await createHotelCommercialPortal(f.db, f.actor, f.hotel.id, { language: "es" }, f.deps);
    assert(result.url.startsWith("https://billing.stripe.com/"));
    assert.equal(f.provider.state.portalRequests[0]!.configuration, "bpc_fixture");
    assert.equal(f.provider.state.portalRequests[0]!.customer, f.org.stripeCustomerId);
    await assert.rejects(createHotelCommercialPortal(f.db, f.actor, f.hotel.id, { language: "en", customer: "cus_other" }, f.deps), { code: "HOTEL_COMMERCIAL_INPUT_INVALID" });
  });
});

dbTest("shared Customer credit, debt or account discount blocks Checkout without changing the Customer", async () => {
  for (const adjustment of [{ balance: 100 }, { balance: -100 }, { discount: { id: "di_shared_fixture" } }]) {
    await fixture(async f => {
      const customer = f.provider.state.customers.get(f.org.stripeCustomerId!)!;
      Object.assign(customer, adjustment);
      const original = structuredClone(customer);
      await assert.rejects(createHotelCommercialCheckout(f.db, f.actor, f.hotel.id, f.input, f.deps), { code: "HOTEL_BILLING_CUSTOMER_ADJUSTMENTS_REQUIRE_REVIEW" });
      assert.equal(f.provider.state.checkoutRequests.length, 0);
      assert.deepEqual(f.provider.state.customers.get(customer.id), original);
      assert.equal((await f.db.hotelBillingContract.findUniqueOrThrow({ where: { id: f.contract.id } })).status, "REQUIRES_REVIEW");
      assert.deepEqual(await f.db.subscription.findUnique({ where: { organizationId: f.org.id } }), f.legacy);
    });
  }
});

dbTest("later invoice balance or PaymentIntent mismatch enters explicit review instead of silent pending or paid state", async () => {
  for (const change of ["balance", "intent"] as const) {
    await fixture(async f => {
      const { sessionId } = await checkout(f);
      const { session, invoice } = f.provider.complete(sessionId);
      await handleHotelCommercialStripeEvent(f.db, f.provider.event("checkout.session.completed", session), f.deps);
      if (change === "balance") { invoice.starting_balance = 100; invoice.amount_due += 100; }
      else (invoice.payment_intent as Stripe.PaymentIntent).currency = "eur";
      await assert.rejects(handleHotelCommercialStripeEvent(f.db, f.provider.event("invoice.paid", invoice), f.deps), { code: "HOTEL_BILLING_INVOICE_REQUIRES_REVIEW" });
      const contract = await f.db.hotelBillingContract.findUniqueOrThrow({ where: { id: f.contract.id } });
      assert.equal(contract.status, "REQUIRES_REVIEW"); assert.equal(contract.reviewReason, "HOTEL_BILLING_INVOICE_REQUIRES_REVIEW");
      assert.deepEqual(await f.db.subscription.findUnique({ where: { organizationId: f.org.id } }), f.legacy);
    });
  }
});

dbTest("newer invoice event shape resolves its signed invoice ID with the pinned provider before routing", async () => {
  await fixture(async f => {
    const { sessionId } = await checkout(f);
    const { session, invoice, sub } = f.provider.complete(sessionId);
    await handleHotelCommercialStripeEvent(f.db, f.provider.event("checkout.session.completed", session), f.deps);
    sub.status = "past_due";
    const newer = { id: invoice.id, object: "invoice", parent: { type: "subscription_details", subscription_details: { subscription: sub.id } } };
    const before = f.provider.state.invoiceReads.length;
    await handleHotelCommercialStripeEvent(f.db, f.provider.event("invoice.payment_failed", newer), f.deps);
    assert.equal(f.provider.state.invoiceReads[before], invoice.id);
    assert.equal((await f.db.hotelBillingContract.findUniqueOrThrow({ where: { id: f.contract.id } })).status, "PAST_DUE");
    sub.status = "active";
    await handleHotelCommercialStripeEvent(f.db, f.provider.event("invoice.paid", { id: invoice.id }), f.deps);
    assert.equal((await f.db.hotelBillingContract.findUniqueOrThrow({ where: { id: f.contract.id } })).status, "ACTIVE");
    assert.deepEqual(await f.db.subscription.findUnique({ where: { organizationId: f.org.id } }), f.legacy);
  });
});

dbTest("deleted invoices are never retrieved and a parent-resolved hotel deletion reconciles the current bill", async () => {
  await fixture(async f => {
    const unrelated = await handleHotelCommercialStripeEvent(f.db,
      f.provider.event("invoice.deleted", { id: "in_deleted_unrelated", subscription: null, parent: null }), f.deps);
    assert.equal(unrelated.handled, false);
    assert.deepEqual(f.provider.state.invoiceReads, []);
    assert.equal(f.provider.state.checkoutRequests.length, 0);
    const { sessionId } = await checkout(f);
    const { session, sub, invoice } = f.provider.complete(sessionId);
    await handleHotelCommercialStripeEvent(f.db, f.provider.event("checkout.session.completed", session), f.deps);
    f.provider.state.invoiceReads.length = 0;
    const related = await handleHotelCommercialStripeEvent(f.db,
      f.provider.event("invoice.deleted", { id: "in_deleted_hotel", parent: {
        type: "subscription_details", subscription_details: { subscription: sub.id },
      } }), f.deps);
    assert.equal(related.handled, true);
    assert.deepEqual(f.provider.state.invoiceReads, [invoice.id]);
    assert.equal((await f.db.hotelBillingContract.findUniqueOrThrow({ where: { id: f.contract.id } })).status, "ACTIVE");
    assert.deepEqual(await f.db.subscription.findUnique({ where: { organizationId: f.org.id } }), f.legacy);
  });
});
