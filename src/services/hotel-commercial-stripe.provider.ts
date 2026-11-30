import type Stripe from "stripe";
import type { HotelBillingContract, HotelCheckoutAttempt, HotelCommercialOffer } from "@prisma/client";
import { HotelCommercialError } from "./hotel-commercial.policy.js";
import type { HotelCommercialStripeConfig } from "./hotel-commercial-stripe.config.js";

export const HOTEL_COMMERCIAL_STRIPE_FLOW = "hotel_commercial_v1";
export const HOTEL_CHECKOUT_RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;

export type HotelCommercialStripeClient = {
  customers: {
    create(params: Stripe.CustomerCreateParams, options: Stripe.RequestOptions): Promise<Stripe.Customer>;
    retrieve(id: string): Promise<Stripe.Customer | Stripe.DeletedCustomer>;
  };
  checkout: { sessions: {
    create(params: Stripe.Checkout.SessionCreateParams, options: Stripe.RequestOptions): Promise<Stripe.Checkout.Session>;
    retrieve(id: string, params?: Stripe.Checkout.SessionRetrieveParams): Promise<Stripe.Checkout.Session>;
    list(params: Stripe.Checkout.SessionListParams): Promise<Stripe.ApiList<Stripe.Checkout.Session>>;
    listLineItems(id: string, params?: Stripe.Checkout.SessionListLineItemsParams): Promise<Stripe.ApiList<Stripe.LineItem>>;
  } };
  subscriptions: { retrieve(id: string, params?: Stripe.SubscriptionRetrieveParams): Promise<Stripe.Subscription> };
  invoices: { retrieve(id: string, params?: Stripe.InvoiceRetrieveParams): Promise<Stripe.Invoice> };
  charges: { retrieve(id: string): Promise<Stripe.Charge> };
  tax: {
    settings: { retrieve(): Promise<Stripe.Tax.Settings> };
    registrations: { list(params: Stripe.Tax.RegistrationListParams): Promise<Stripe.ApiList<Stripe.Tax.Registration>> };
  };
  taxCodes: { retrieve(id: string): Promise<Stripe.TaxCode> };
  billingPortal: {
    configurations: { retrieve(id: string): Promise<Stripe.BillingPortal.Configuration> };
    sessions: { create(params: Stripe.BillingPortal.SessionCreateParams): Promise<Stripe.BillingPortal.Session> };
  };
};

export type HotelCheckoutSnapshot = {
  schemaVersion: 1;
  language: "es" | "en";
  hotelName: string;
  appOrigin: string;
  expiresAtUnix: number;
  recurringTaxCode: string | null;
  oneTimeTaxCode: string | null;
  params: Stripe.Checkout.SessionCreateParams | null;
};

export function hotelBillingError(code: string, status = 409, message = "La facturación requiere revisión. No se creó otro cobro."): never {
  throw new HotelCommercialError(status, code, message);
}

export function stripeObjectId(value: unknown): string | null {
  const candidate = typeof value === "string" ? value : value && typeof value === "object" && "id" in value ? value.id : null;
  return typeof candidate === "string" && candidate.length > 0 && candidate.trim() === candidate ? candidate : null;
}

export function isHotelCommercialStripeMarked(value: { metadata?: Stripe.Metadata | null }) {
  return value.metadata?.flow === HOTEL_COMMERCIAL_STRIPE_FLOW ||
    Boolean(value.metadata?.hotelContractId || value.metadata?.hotelOfferId || value.metadata?.hotelCheckoutAttemptId);
}

export function hotelOneTimeCharges(offer: Pick<HotelCommercialOffer, "oneTimeCharges">): { label: string; amountMinor: number }[] {
  if (!Array.isArray(offer.oneTimeCharges)) hotelBillingError("HOTEL_BILLING_OFFER_INVALID");
  return offer.oneTimeCharges.map(raw => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || typeof raw.label !== "string" ||
      !Number.isSafeInteger(raw.amountMinor) || Number(raw.amountMinor) <= 0) hotelBillingError("HOTEL_BILLING_OFFER_INVALID");
    return { label: raw.label, amountMinor: Number(raw.amountMinor) };
  });
}

export function hotelCheckoutMetadata(contract: HotelBillingContract, offer: HotelCommercialOffer, attempt: HotelCheckoutAttempt) {
  return { flow: HOTEL_COMMERCIAL_STRIPE_FLOW, organizationId: contract.organizationId,
    hotelSetupId: contract.hotelSetupId, hotelContractId: contract.id,
    hotelOfferId: offer.id, hotelOfferHash: offer.snapshotHash!, hotelCheckoutAttemptId: attempt.id };
}

export function buildHotelCheckoutParams(input: {
  contract: HotelBillingContract; offer: HotelCommercialOffer; attempt: HotelCheckoutAttempt;
  snapshot: HotelCheckoutSnapshot; customerId: string;
}): Stripe.Checkout.SessionCreateParams {
  const { contract, offer, attempt, snapshot, customerId } = input;
  const taxBehavior: "inclusive" | "exclusive" = offer.taxBehavior === "INCLUSIVE" ? "inclusive" : "exclusive";
  const tax = offer.taxMode === "AUTOMATIC";
  if (!offer.snapshotHash || offer.currency !== "USD" || !Number.isSafeInteger(offer.recurringAmountMinor) ||
    offer.recurringAmountMinor < 50 || !["NONE", "AUTOMATIC"].includes(offer.taxMode)) hotelBillingError("HOTEL_BILLING_OFFER_INVALID");
  if (tax && (!snapshot.recurringTaxCode || (offer.oneTimeTotalMinor && !snapshot.oneTimeTaxCode))) hotelBillingError("HOTEL_BILLING_TAX_NOT_READY");
  const metadata = hotelCheckoutMetadata(contract, offer, attempt);
  const path = `/hotels/${encodeURIComponent(contract.hotelSetupId)}`;
  const charges = hotelOneTimeCharges(offer);
  if (charges.reduce((sum, charge) => sum + charge.amountMinor, 0) !== offer.oneTimeTotalMinor ||
    offer.initialSubtotalMinor !== offer.recurringAmountMinor + offer.oneTimeTotalMinor) hotelBillingError("HOTEL_BILLING_OFFER_INVALID");
  return {
    mode: "subscription", customer: customerId, client_reference_id: attempt.id,
    locale: snapshot.language,
    success_url: `${snapshot.appOrigin}${path}?checkout=return&lang=${snapshot.language}`,
    cancel_url: `${snapshot.appOrigin}${path}?checkout=cancel&lang=${snapshot.language}`,
    expires_at: snapshot.expiresAtUnix,
    metadata,
    subscription_data: { metadata, description: `Pin&Go · ${snapshot.hotelName} · ${snapshot.language === "es" ? "Oferta" : "Offer"} ${offer.revision}` },
    automatic_tax: { enabled: tax },
    ...(tax ? { billing_address_collection: "required" as const, customer_update: { address: "auto" as const, name: "auto" as const }, tax_id_collection: { enabled: true } } : {}),
    // No adjustable quantities, promotion codes, trials or caller-provided prices.
    // Discount and contracted room count are already part of the accepted total.
    line_items: [
      { quantity: 1, price_data: { currency: "usd", unit_amount: offer.recurringAmountMinor,
        recurring: { interval: offer.interval === "YEAR" ? "year" : "month", interval_count: 1 },
        tax_behavior: taxBehavior,
        product_data: { name: `Pin&Go · ${snapshot.hotelName} · ${offer.roomAllowance} ${snapshot.language === "es" ? "habitaciones" : "rooms"}`,
          ...(tax ? { tax_code: snapshot.recurringTaxCode! } : {}) } } },
      ...charges.map(charge => ({ quantity: 1, price_data: { currency: "usd", unit_amount: charge.amountMinor,
        tax_behavior: taxBehavior, product_data: { name: charge.label, ...(tax ? { tax_code: snapshot.oneTimeTaxCode! } : {}) } } })),
    ],
  };
}

export async function verifyHotelAutomaticTax(stripe: HotelCommercialStripeClient, config: HotelCommercialStripeConfig, offer: HotelCommercialOffer) {
  if (offer.taxMode !== "AUTOMATIC") return;
  if (!config.automaticTaxReady || !config.recurringTaxCode || (offer.oneTimeTotalMinor > 0 && !config.oneTimeTaxCode)) {
    hotelBillingError("HOTEL_BILLING_TAX_NOT_READY", 503, "La configuración fiscal de esta oferta todavía no está disponible.");
  }
  const [settings, registrations, recurringCode, oneTimeCode] = await Promise.all([
    stripe.tax.settings.retrieve(), stripe.tax.registrations.list({ status: "active", limit: 1 }),
    stripe.taxCodes.retrieve(config.recurringTaxCode),
    offer.oneTimeTotalMinor > 0 ? stripe.taxCodes.retrieve(config.oneTimeTaxCode!) : Promise.resolve(null),
  ]);
  if (settings.livemode !== config.livemode || settings.status !== "active" || !settings.head_office ||
    !registrations.data.some(reg => reg.status === "active" && reg.livemode === config.livemode) ||
    recurringCode.id !== config.recurringTaxCode || (oneTimeCode && oneTimeCode.id !== config.oneTimeTaxCode)) {
    hotelBillingError("HOTEL_BILLING_TAX_NOT_READY", 503, "La configuración fiscal de esta oferta requiere revisión.");
  }
}

export function assertHotelStripeMetadata(value: { metadata?: Stripe.Metadata | null }, expected: Stripe.Metadata, required = false) {
  for (const [key, expectedValue] of Object.entries(expected)) {
    const actual = value.metadata?.[key];
    if ((required || actual !== undefined) && actual !== expectedValue) hotelBillingError("HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH");
  }
}

export function assertHotelSubscriptionEvidence(sub: Stripe.Subscription, contract: HotelBillingContract, offer: HotelCommercialOffer, attempt: HotelCheckoutAttempt) {
  const customerId = stripeObjectId(sub.customer);
  if (sub.id !== (contract.stripeSubscriptionId ?? sub.id) || !customerId || customerId !== contract.stripeCustomerId ||
    sub.livemode !== attempt.livemode || (contract.livemode !== null && sub.livemode !== contract.livemode) ||
    sub.currency !== "usd" || sub.collection_method !== "charge_automatically" || sub.items.has_more || sub.items.data.length !== 1 ||
    sub.discount || sub.default_tax_rates?.length || sub.pending_update || sub.transfer_data || sub.on_behalf_of ||
    sub.application_fee_percent || sub.trial_end || sub.pause_collection || sub.schedule ||
    sub.automatic_tax.enabled !== (offer.taxMode === "AUTOMATIC")) {
    hotelBillingError("HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH");
  }
  const item = sub.items.data[0]!;
  if (item.quantity !== 1 || item.price.currency !== "usd" || item.price.unit_amount !== offer.recurringAmountMinor ||
    item.price.recurring?.interval !== (offer.interval === "YEAR" ? "year" : "month") || item.price.recurring.interval_count !== 1 ||
    item.price.tax_behavior !== (offer.taxBehavior === "INCLUSIVE" ? "inclusive" : "exclusive") || item.tax_rates?.length) {
    hotelBillingError("HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH");
  }
  assertHotelStripeMetadata(sub, hotelCheckoutMetadata(contract, offer, attempt), !contract.stripeSubscriptionId);
}

export function assertHotelSessionEvidence(session: Stripe.Checkout.Session, contract: HotelBillingContract, offer: HotelCommercialOffer, attempt: HotelCheckoutAttempt) {
  if ((attempt.stripeCheckoutSessionId && session.id !== attempt.stripeCheckoutSessionId) ||
    session.mode !== "subscription" || session.livemode !== attempt.livemode ||
    stripeObjectId(session.customer) !== contract.stripeCustomerId || session.client_reference_id !== attempt.id ||
    session.currency !== "usd" ||
    (offer.taxBehavior === "INCLUSIVE" ? session.amount_total : session.amount_subtotal) !== offer.initialSubtotalMinor ||
    session.automatic_tax.enabled !== (offer.taxMode === "AUTOMATIC") ||
    (session.total_details?.amount_discount ?? 0) !== 0 ||
    (offer.taxMode === "NONE" && (session.total_details?.amount_tax ?? 0) !== 0)) hotelBillingError("HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH");
  assertHotelStripeMetadata(session, hotelCheckoutMetadata(contract, offer, attempt), !attempt.stripeCheckoutSessionId);
}

export function assertHotelLineItems(lines: Stripe.ApiList<Stripe.LineItem>, offer: HotelCommercialOffer) {
  const expected = [offer.recurringAmountMinor, ...hotelOneTimeCharges(offer).map(charge => charge.amountMinor)];
  if (lines.has_more || lines.data.length !== expected.length) hotelBillingError("HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH");
  const recurring = lines.data.filter(line => line.price?.recurring);
  if (recurring.length !== 1 || recurring[0]!.price!.unit_amount !== offer.recurringAmountMinor ||
    recurring[0]!.price!.recurring!.interval !== (offer.interval === "YEAR" ? "year" : "month") ||
    recurring[0]!.price!.recurring!.interval_count !== 1) hotelBillingError("HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH");
  const actual = lines.data.map(line => {
    if (line.quantity !== 1 || line.currency !== "usd" || !line.price || line.price.currency !== "usd" ||
      line.amount_discount !== 0 || line.price.tax_behavior !== (offer.taxBehavior === "INCLUSIVE" ? "inclusive" : "exclusive")) {
      hotelBillingError("HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH");
    }
    return line.price.unit_amount;
  }).sort((a, b) => (a ?? 0) - (b ?? 0));
  if (JSON.stringify(actual) !== JSON.stringify(expected.sort((a, b) => a - b))) hotelBillingError("HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH");
}

export function assertHotelInvoiceEvidence(invoice: Stripe.Invoice, sub: Stripe.Subscription, offer: HotelCommercialOffer) {
  const subtotal = invoice.billing_reason === "subscription_create" ? offer.initialSubtotalMinor : offer.recurringAmountMinor;
  if (stripeObjectId(invoice.customer) !== stripeObjectId(sub.customer) || stripeObjectId(invoice.subscription) !== sub.id ||
    invoice.livemode !== sub.livemode || invoice.currency !== "usd" ||
    invoice.automatic_tax.enabled !== (offer.taxMode === "AUTOMATIC") ||
    !["subscription_create", "subscription_cycle"].includes(invoice.billing_reason ?? "")) {
    hotelBillingError("HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH");
  }
  // Draft invoices can still be assembled/finalized. They never prove payment.
  if (invoice.status === "draft") return;
  const taxes = invoice.total_tax_amounts ?? [];
  const exclusiveTax = taxes.filter(tax => !tax.inclusive).reduce((sum, tax) => sum + tax.amount, 0);
  const taxTotal = taxes.reduce((sum, tax) => sum + tax.amount, 0);
  if (invoice.subtotal !== subtotal || invoice.discount || invoice.discounts.length ||
    invoice.default_tax_rates.length || invoice.total_discount_amounts?.some(discount => discount.amount !== 0) ||
    (invoice.amount_shipping ?? 0) !== 0 || invoice.paid_out_of_band ||
    (invoice.starting_balance ?? 0) !== 0 || invoice.amount_due !== invoice.total ||
    invoice.total !== subtotal + exclusiveTax ||
    (offer.taxBehavior === "INCLUSIVE" && (exclusiveTax !== 0 || invoice.total !== subtotal)) ||
    (offer.taxMode === "NONE" && (taxTotal !== 0 || (invoice.tax ?? 0) !== 0 || invoice.total !== subtotal)) ||
    (offer.taxMode === "AUTOMATIC" && invoice.automatic_tax.status !== "complete")) {
    hotelBillingError("HOTEL_BILLING_INVOICE_REQUIRES_REVIEW");
  }
  const intent = invoice.payment_intent;
  if (intent && typeof intent !== "string" &&
    (stripeObjectId(intent.customer) !== stripeObjectId(invoice.customer) || intent.currency !== invoice.currency ||
      intent.livemode !== invoice.livemode || intent.amount !== invoice.amount_due ||
      (intent.status === "succeeded" && intent.amount_received !== invoice.amount_paid))) {
    hotelBillingError("HOTEL_BILLING_INVOICE_REQUIRES_REVIEW");
  }
  if (invoice.status === "paid" && (!intent || typeof intent === "string" || intent.status !== "succeeded" ||
    invoice.amount_paid <= 0 || invoice.amount_paid !== invoice.amount_due || invoice.amount_remaining !== 0)) {
    // Credit-covered or manually-settled invoices need an explicit policy. They
    // cannot silently become paid entitlement or remain 'pending' indefinitely.
    hotelBillingError("HOTEL_BILLING_INVOICE_REQUIRES_REVIEW");
  }
}

export function hotelInvoicePaymentConfirmed(invoice: Stripe.Invoice | null) {
  const intent = invoice?.payment_intent;
  return Boolean(invoice && invoice.status === "paid" && invoice.paid && !invoice.paid_out_of_band &&
    invoice.amount_paid > 0 && invoice.amount_paid === invoice.amount_due && invoice.amount_remaining === 0 &&
    intent && typeof intent !== "string" && intent.status === "succeeded" && intent.livemode === invoice.livemode &&
    intent.currency === invoice.currency && stripeObjectId(intent.customer) === stripeObjectId(invoice.customer) &&
    intent.amount === invoice.amount_due && intent.amount_received === invoice.amount_paid);
}
