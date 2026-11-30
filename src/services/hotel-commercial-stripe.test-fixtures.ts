import type Stripe from "stripe";
import type { HotelBillingContract, HotelCheckoutAttempt, HotelCommercialOffer } from "@prisma/client";
import { hotelCommercialSnapshotHash } from "./hotel-commercial.service.js";
import type { HotelCommercialStripeConfig } from "./hotel-commercial-stripe.config.js";
import type { HotelCommercialStripeClient, HotelCheckoutSnapshot } from "./hotel-commercial-stripe.provider.js";

export const fixtureConfig: HotelCommercialStripeConfig = {
  enabled: true, livemode: false, appOrigin: "https://hotel.example.test", portalConfigurationId: "bpc_fixture",
  automaticTaxReady: true, recurringTaxCode: "txcd_111", oneTimeTaxCode: "txcd_222",
};
export function fixtureOffer(overrides: Partial<HotelCommercialOffer> = {}): HotelCommercialOffer {
  const now = new Date();
  const row: HotelCommercialOffer = {
    id: "offer_fixture", organizationId: "org_fixture", hotelSetupId: "hotel_fixture", revision: 1, version: 3,
    status: "ACCEPTED", currency: "USD", interval: "MONTH", pricingModel: "BASE_PLUS_ROOMS",
    fixedAmountMinor: 0, baseAmountMinor: 15000, roomUnitAmountMinor: 500, roomAllowance: 10,
    recurringDiscountMinor: 1000, services: ["Hotel administration", "Card dispenser support"],
    oneTimeCharges: [{ label: "Installation", amountMinor: 30000 }], termsText: "Synthetic negotiated commercial terms.",
    validFrom: null, expiresAt: null, taxMode: "NONE", taxBehavior: "EXCLUSIVE", snapshotHash: null,
    recurringSubtotalMinor: 20000, recurringAmountMinor: 19000, oneTimeTotalMinor: 30000, initialSubtotalMinor: 49000,
    createdByUserId: "operator_fixture", updatedByUserId: "operator_fixture", publishedByUserId: "operator_fixture",
    acceptedByUserId: "owner_fixture", acceptedAt: now, publishedAt: now, createdAt: now, updatedAt: now,
    ...overrides,
  };
  row.snapshotHash = hotelCommercialSnapshotHash(row);
  return row;
}
export function fixtureContract(offer: HotelCommercialOffer = fixtureOffer(), overrides: Partial<HotelBillingContract> = {}): HotelBillingContract {
  const now = new Date();
  return { id: "contract_fixture", organizationId: offer.organizationId, hotelSetupId: offer.hotelSetupId,
    acceptedOfferId: offer.id, stripeCustomerId: "cus_fixture", stripeSubscriptionId: null, stripeSubscriptionItemId: null,
    status: "AWAITING_PAYMENT", stripeStatus: null, livemode: false, reviewReason: null,
    currentPeriodStart: null, currentPeriodEnd: null, cancelAtPeriodEnd: false, canceledAt: null,
    lastInvoiceId: null, lastInvoiceStatus: null, lastReconciledAt: null, version: 1, createdAt: now, updatedAt: now, ...overrides };
}
export function fixtureAttempt(offer = fixtureOffer(), contract = fixtureContract(offer), overrides: Partial<HotelCheckoutAttempt> = {}): HotelCheckoutAttempt {
  const now = new Date();
  const snapshot: HotelCheckoutSnapshot = { schemaVersion: 1, language: "es", hotelName: "Synthetic Hotel", appOrigin: fixtureConfig.appOrigin,
    expiresAtUnix: Math.floor(now.getTime() / 1000) + 3600, recurringTaxCode: fixtureConfig.recurringTaxCode,
    oneTimeTaxCode: fixtureConfig.oneTimeTaxCode, params: null };
  return { id: "attempt_fixture", organizationId: offer.organizationId, hotelSetupId: offer.hotelSetupId,
    contractId: contract.id, offerId: offer.id, requestId: "d147829b-b191-487d-99e5-4309166ca2e9", requestFingerprint: "a".repeat(64),
    idempotencyKey: "hotel-idempotency-fixture", status: "CREATING", stripeCheckoutSessionId: null, checkoutUrl: null,
    expiresAt: new Date(snapshot.expiresAtUnix * 1000), requestSnapshot: JSON.parse(JSON.stringify(snapshot)), livemode: false,
    lastErrorCode: null, createdByUserId: "owner_fixture", createdAt: now, updatedAt: now, ...overrides };
}

/** Deterministic remote simulator. Idempotency has real observable semantics:
 * repeated transport calls only create one Customer or Session object. */
export function stripeFixture() {
  const state = {
    customerRequests: [] as { params: Stripe.CustomerCreateParams; key: string }[],
    checkoutRequests: [] as { params: Stripe.Checkout.SessionCreateParams; key: string }[],
    portalRequests: [] as Stripe.BillingPortal.SessionCreateParams[],
    invoiceReads: [] as string[],
    customerByKey: new Map<string, string>(), sessionByKey: new Map<string, string>(),
    customers: new Map<string, Stripe.Customer>(), sessions: new Map<string, Stripe.Checkout.Session>(),
    lineItems: new Map<string, Stripe.ApiList<Stripe.LineItem>>(), subscriptions: new Map<string, Stripe.Subscription>(),
    invoices: new Map<string, Stripe.Invoice>(), charges: new Map<string, Stripe.Charge>(),
    loseNextCheckoutResponse: false, loseNextCustomerResponse: false,
    taxActive: true, hasRegistration: true, portalUnsafe: false, mode: false,
    onRetrieveSubscription: null as null | ((value: Stripe.Subscription) => Promise<Stripe.Subscription>),
    taxCalls: [] as string[],
  };
  function customer(id: string, organizationId?: string) {
    const value = { id, object: "customer", livemode: state.mode, balance: 0, discount: null,
      metadata: organizationId ? { organizationId } : {} } as Stripe.Customer;
    state.customers.set(id, value); return value;
  }
  const stripe: HotelCommercialStripeClient = {
    customers: {
      create: async (params, options) => {
        state.customerRequests.push({ params: structuredClone(params), key: options.idempotencyKey! });
        let id = state.customerByKey.get(options.idempotencyKey!);
        if (!id) { id = `cus_fixture_${state.customers.size + 1}`; customer(id, (params.metadata as Stripe.Metadata)?.organizationId); state.customerByKey.set(options.idempotencyKey!, id); }
        if (state.loseNextCustomerResponse) { state.loseNextCustomerResponse = false; throw new Error("Synthetic transport timeout after remote create"); }
        return structuredClone(state.customers.get(id)!);
      },
      retrieve: async id => structuredClone(state.customers.get(id) ?? { id, object: "customer", deleted: true }),
    },
    checkout: { sessions: {
      create: async (params, options) => {
        state.checkoutRequests.push({ params: structuredClone(params), key: options.idempotencyKey! });
        let id = state.sessionByKey.get(options.idempotencyKey!);
        if (!id) {
          id = `cs_fixture_${state.sessions.size + 1}`;
          const data = params.line_items!.map((line, i) => ({ id: `li_${id}_${i}`, object: "item", quantity: line.quantity,
            currency: line.price_data!.currency, amount_subtotal: line.price_data!.unit_amount!, amount_total: line.price_data!.unit_amount!,
            amount_discount: 0, amount_tax: 0,
            price: { id: `price_${id}_${i}`, object: "price", currency: line.price_data!.currency,
              unit_amount: line.price_data!.unit_amount, recurring: line.price_data!.recurring ?? null,
              tax_behavior: line.price_data!.tax_behavior, product: `prod_${id}_${i}` } })) as Stripe.LineItem[];
          const subtotal = data.reduce((sum, row) => sum + row.amount_subtotal, 0);
          state.lineItems.set(id, { object: "list", data, has_more: false, url: "/fixture" });
          state.sessions.set(id, { id, object: "checkout.session", mode: "subscription", customer: params.customer!,
            client_reference_id: params.client_reference_id!, currency: "usd", amount_subtotal: subtotal, amount_total: subtotal,
            automatic_tax: { enabled: params.automatic_tax!.enabled, status: params.automatic_tax!.enabled ? "complete" : null },
            total_details: { amount_discount: 0, amount_tax: 0, amount_shipping: 0 }, metadata: params.metadata as Stripe.Metadata,
            status: "open", payment_status: "unpaid", subscription: null, livemode: state.mode,
            expires_at: params.expires_at!, url: `https://checkout.stripe.com/c/pay/${id}` } as Stripe.Checkout.Session);
          state.sessionByKey.set(options.idempotencyKey!, id);
        }
        if (state.loseNextCheckoutResponse) { state.loseNextCheckoutResponse = false; throw new Error("Synthetic transport timeout after remote create"); }
        return structuredClone(state.sessions.get(id)!);
      },
      retrieve: async id => { const session = state.sessions.get(id); if (!session) throw new Error("Synthetic missing session"); return structuredClone(session); },
      list: async params => ({ object: "list", data: structuredClone([...state.sessions.values()].filter(s => s.subscription === params.subscription)), has_more: false, url: "/fixture" }),
      listLineItems: async id => structuredClone(state.lineItems.get(id)!),
    } },
    subscriptions: { retrieve: async id => {
      const sub = structuredClone(state.subscriptions.get(id)!);
      if (!sub) throw new Error("Synthetic missing subscription");
      return state.onRetrieveSubscription ? state.onRetrieveSubscription(sub) : sub;
    } },
    invoices: { retrieve: async id => { state.invoiceReads.push(id); return structuredClone(state.invoices.get(id)!); } },
    charges: { retrieve: async id => structuredClone(state.charges.get(id)!) },
    tax: {
      settings: { retrieve: async () => { state.taxCalls.push("settings"); return { object: "tax.settings", status: state.taxActive ? "active" : "pending", livemode: state.mode, head_office: { address: { country: "US" } } } as Stripe.Tax.Settings; } },
      registrations: { list: async () => { state.taxCalls.push("registrations"); return { object: "list", has_more: false, url: "/fixture", data: state.hasRegistration ? [{ status: "active", livemode: state.mode } as Stripe.Tax.Registration] : [] }; } },
    },
    taxCodes: { retrieve: async id => { state.taxCalls.push(id); return { id, object: "tax_code", name: "Synthetic test code", description: "Not a tax classification recommendation" }; } },
    billingPortal: {
      configurations: { retrieve: async id => ({ id, active: true, livemode: state.mode,
        features: { subscription_update: { enabled: state.portalUnsafe }, subscription_cancel: { enabled: false }, subscription_pause: { enabled: false },
          invoice_history: { enabled: true }, payment_method_update: { enabled: true } } } as Stripe.BillingPortal.Configuration) },
      sessions: { create: async params => { state.portalRequests.push(params); return { url: "https://billing.stripe.com/p/session/fixture" } as Stripe.BillingPortal.Session; } },
    },
  };
  function complete(sessionId: string, paid = true) {
    const session = state.sessions.get(sessionId)!;
    const subId = `sub_${sessionId}`;
    const invoiceId = `in_${sessionId}`;
    session.status = "complete"; session.subscription = subId; session.payment_status = paid ? "paid" : "unpaid"; session.url = null;
    const recurring = state.lineItems.get(sessionId)!.data.find(row => row.price!.recurring)!;
    const sub = { id: subId, object: "subscription", customer: session.customer, currency: "usd", livemode: state.mode,
      status: "active", metadata: session.metadata!, collection_method: "charge_automatically", automatic_tax: session.automatic_tax,
      items: { object: "list", has_more: false, url: "/fixture", data: [{ id: `si_${subId}`, quantity: 1, price: recurring.price, tax_rates: [] }] },
      discount: null, default_tax_rates: [], pending_update: null, transfer_data: null, on_behalf_of: null,
      application_fee_percent: null, trial_end: null, latest_invoice: invoiceId, cancel_at_period_end: false, canceled_at: null,
      current_period_start: Math.floor(Date.now() / 1000), current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400 } as unknown as Stripe.Subscription;
    const invoice = { id: invoiceId, object: "invoice", customer: session.customer, subscription: subId, livemode: state.mode,
      currency: "usd", billing_reason: "subscription_create", subtotal: session.amount_subtotal, automatic_tax: session.automatic_tax,
      discount: null, discounts: [], default_tax_rates: [], total_discount_amounts: [],
      total_tax_amounts: [], tax: 0, total: session.amount_total, amount_shipping: 0, starting_balance: 0,
      paid, status: paid ? "paid" : "open", paid_out_of_band: false, amount_paid: paid ? session.amount_total : 0,
      amount_remaining: paid ? 0 : session.amount_total, amount_due: session.amount_total,
      payment_intent: { id: `pi_${sessionId}`, status: paid ? "succeeded" : "processing", customer: session.customer,
        currency: "usd", livemode: state.mode, amount: session.amount_total, amount_received: paid ? session.amount_total : 0 } } as unknown as Stripe.Invoice;
    state.subscriptions.set(subId, sub); state.invoices.set(invoiceId, invoice);
    return { session, sub, invoice };
  }
  function event(type: string, object: unknown, overrides: Partial<Stripe.Event> = {}): Stripe.Event {
    return { id: `evt_${type.replaceAll(".", "_")}_${Date.now()}`, type, data: { object }, livemode: state.mode,
      created: Math.floor(Date.now() / 1000), ...overrides } as Stripe.Event;
  }
  return { stripe, state, customer, complete, event };
}
