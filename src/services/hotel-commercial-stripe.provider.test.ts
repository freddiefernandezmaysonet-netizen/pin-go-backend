import assert from "node:assert/strict";
import test from "node:test";
import {
  assertHotelInvoiceEvidence, assertHotelLineItems, assertHotelSessionEvidence, assertHotelSubscriptionEvidence,
  buildHotelCheckoutParams, hotelInvoicePaymentConfirmed, verifyHotelAutomaticTax,
} from "./hotel-commercial-stripe.provider.js";
import { getHotelCommercialBillingCapabilities } from "./hotel-commercial-stripe.config.js";
import { fixtureAttempt, fixtureConfig, fixtureContract, fixtureOffer, stripeFixture } from "./hotel-commercial-stripe.test-fixtures.js";

test("negotiated room price and discount become one fixed recurring line, with setup charged once", () => {
  const offer = fixtureOffer(); const contract = fixtureContract(offer); const attempt = fixtureAttempt(offer, contract);
  const params = buildHotelCheckoutParams({ offer, contract, attempt, snapshot: attempt.requestSnapshot as any, customerId: contract.stripeCustomerId! });
  assert.equal(params.mode, "subscription"); assert.equal(params.customer, "cus_fixture");
  assert.deepEqual(params.line_items!.map(line => [line.quantity, line.price_data!.unit_amount, line.price_data!.recurring?.interval ?? null]), [[1, 19000, "month"], [1, 30000, null]]);
  assert.equal(params.subscription_data?.metadata?.hotelOfferHash, offer.snapshotHash);
  assert.equal(params.metadata?.hotelCheckoutAttemptId, attempt.id);
  assert.equal(params.success_url, "https://hotel.example.test/hotels/hotel_fixture?checkout=return&lang=es");
  for (const key of ["payment_method_types", "allow_promotion_codes", "discounts", "customer_email", "payment_intent_data"]) assert.equal((params as any)[key], undefined);
  assert.equal(params.subscription_data?.trial_end, undefined);
  assert.equal(params.subscription_data?.trial_period_days, undefined);
});

test("yearly amount is used as the agreed annual total and tax-inclusive prices remain explicit", () => {
  const offer = fixtureOffer({ interval: "YEAR", taxMode: "AUTOMATIC", taxBehavior: "INCLUSIVE" });
  const contract = fixtureContract(offer); const attempt = fixtureAttempt(offer, contract);
  const params = buildHotelCheckoutParams({ offer, contract, attempt, snapshot: attempt.requestSnapshot as any, customerId: "cus_fixture" });
  assert.equal(params.line_items![0]!.price_data!.recurring!.interval, "year");
  assert.equal(params.line_items![0]!.price_data!.unit_amount, 19000);
  assert.equal(params.line_items![0]!.price_data!.tax_behavior, "inclusive");
  assert.equal(params.line_items![0]!.price_data!.product_data!.tax_code, "txcd_111");
  assert.equal(params.line_items![1]!.price_data!.product_data!.tax_code, "txcd_222");
  assert.deepEqual(params.automatic_tax, { enabled: true });
  assert.deepEqual(params.customer_update, { address: "auto", name: "auto" });
});

test("automatic-tax capability needs configuration and runtime settings, registrations and distinct product code reads", async () => {
  assert.equal(getHotelCommercialBillingCapabilities({}).billingEnabled, false);
  const env = { HOTEL_COMMERCIAL_CHECKOUT_ENABLED: "true", HOTEL_COMMERCIAL_STRIPE_MODE: "test", STRIPE_SECRET_KEY: "sk_test_synthetic_fixture", APP_URL: "https://app.example.test" };
  assert.equal(getHotelCommercialBillingCapabilities(env).billingEnabled, true);
  assert.equal(getHotelCommercialBillingCapabilities({ ...env, HOTEL_COMMERCIAL_STRIPE_MODE: "live" }).billingEnabled, false);
  const provider = stripeFixture(); const offer = fixtureOffer({ taxMode: "AUTOMATIC" });
  await verifyHotelAutomaticTax(provider.stripe, fixtureConfig, offer);
  assert.deepEqual(provider.state.taxCalls.sort(), ["registrations", "settings", "txcd_111", "txcd_222"]);
  provider.state.hasRegistration = false;
  await assert.rejects(verifyHotelAutomaticTax(provider.stripe, fixtureConfig, offer), { code: "HOTEL_BILLING_TAX_NOT_READY" });
  provider.state.hasRegistration = true; provider.state.taxActive = false;
  await assert.rejects(verifyHotelAutomaticTax(provider.stripe, fixtureConfig, offer), { code: "HOTEL_BILLING_TAX_NOT_READY" });
});

test("Stripe evidence rejects amount, interval, customer, mode, discount and replacement-subscription mismatches", async () => {
  const offer = fixtureOffer(); const contract = fixtureContract(offer); const attempt = fixtureAttempt(offer, contract);
  const provider = stripeFixture();
  const params = buildHotelCheckoutParams({ offer, contract, attempt, snapshot: attempt.requestSnapshot as any, customerId: "cus_fixture" });
  const session = await provider.stripe.checkout.sessions.create(params, { idempotencyKey: "fixture" });
  const completed = provider.complete(session.id);
  assertHotelSessionEvidence(completed.session, contract, offer, attempt);
  assertHotelLineItems(provider.state.lineItems.get(session.id)!, offer);
  assertHotelSubscriptionEvidence(completed.sub, contract, offer, attempt);
  assertHotelInvoiceEvidence(completed.invoice, completed.sub, offer);
  const cases = [
    { ...completed.sub, customer: "cus_other" }, { ...completed.sub, livemode: true },
    { ...completed.sub, discount: { id: "di_unagreed" } },
    { ...completed.sub, pause_collection: { behavior: "void" } },
    { ...completed.sub, schedule: "sub_sched_unaccepted" },
    { ...completed.sub, items: { ...completed.sub.items, data: [{ ...completed.sub.items.data[0]!, price: { ...completed.sub.items.data[0]!.price, unit_amount: 19001 } }] } },
    { ...completed.sub, items: { ...completed.sub.items, data: [{ ...completed.sub.items.data[0]!, price: { ...completed.sub.items.data[0]!.price, recurring: { ...completed.sub.items.data[0]!.price.recurring!, interval: "year" } } }] } },
  ];
  for (const changed of cases) assert.throws(() => assertHotelSubscriptionEvidence(changed as any, contract, offer, attempt), { code: "HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH" });
  assert.throws(() => assertHotelSubscriptionEvidence(completed.sub, { ...contract, stripeSubscriptionId: "sub_existing" }, offer, attempt), { code: "HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH" });
  assert.throws(() => assertHotelSessionEvidence({ ...completed.session, amount_subtotal: 48999 }, contract, offer, attempt), { code: "HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH" });
});

test("finalized invoice amounts and PaymentIntent must belong to the agreed hotel bill without shared-account adjustments", async () => {
  const offer = fixtureOffer(); const contract = fixtureContract(offer); const attempt = fixtureAttempt(offer, contract); const provider = stripeFixture();
  const session = await provider.stripe.checkout.sessions.create(buildHotelCheckoutParams({ offer, contract, attempt, snapshot: attempt.requestSnapshot as any, customerId: "cus_fixture" }), { idempotencyKey: "fixture" });
  const { invoice, sub } = provider.complete(session.id);
  const changed = [
    { ...invoice, starting_balance: 100, amount_due: 49100 },
    { ...invoice, starting_balance: -49000, amount_due: 0, amount_paid: 0, payment_intent: null },
    { ...invoice, tax: 100, total: 49100, amount_due: 49100, total_tax_amounts: [{ amount: 100, inclusive: false }] },
    { ...invoice, amount_shipping: 100, total: 49100, amount_due: 49100 },
    { ...invoice, paid_out_of_band: true },
    ...[{ currency: "eur" }, { customer: "cus_other" }, { livemode: true }, { amount: 1 }, { amount_received: 1 }]
      .map(change => ({ ...invoice, payment_intent: { ...(invoice.payment_intent as object), ...change } })),
  ];
  for (const value of changed) assert.throws(() => assertHotelInvoiceEvidence(value as any, sub, offer), { code: "HOTEL_BILLING_INVOICE_REQUIRES_REVIEW" });
  assert.doesNotThrow(() => assertHotelInvoiceEvidence({ ...invoice, status: "draft", subtotal: 0, total: 0, amount_due: 0, paid: false, payment_intent: null }, sub, offer));
});

test("an active subscription or paid-looking redirect cannot substitute for a settled invoice", async () => {
  const offer = fixtureOffer(); const contract = fixtureContract(offer); const attempt = fixtureAttempt(offer, contract); const provider = stripeFixture();
  const session = await provider.stripe.checkout.sessions.create(buildHotelCheckoutParams({ offer, contract, attempt, snapshot: attempt.requestSnapshot as any, customerId: "cus_fixture" }), { idempotencyKey: "fixture" });
  const { invoice } = provider.complete(session.id, false);
  assert.equal(hotelInvoicePaymentConfirmed(invoice), false);
  invoice.paid = true; invoice.status = "paid"; invoice.amount_paid = 49000; invoice.amount_remaining = 0;
  assert.equal(hotelInvoicePaymentConfirmed(invoice), false);
  (invoice.payment_intent as any).status = "succeeded";
  (invoice.payment_intent as any).amount_received = 49000;
  assert.equal(hotelInvoicePaymentConfirmed(invoice), true);
  invoice.paid_out_of_band = true;
  assert.equal(hotelInvoicePaymentConfirmed(invoice), false);
});
