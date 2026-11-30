import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type Stripe from "stripe";
import type { Prisma, PrismaClient, HotelCheckoutAttempt, HotelCommercialOffer, HotelBillingContract } from "@prisma/client";
import {
  HotelCommercialError, hotelCommercialObject, hotelCommercialIdentifier, hotelCommercialRequestId,
  hotelCommercialVersion, hotelCommercialFingerprint, hotelCommercialOfferSnapshot, parseHotelCommercialOffer,
} from "./hotel-commercial.policy.js";
import { requireHotelCommercialOwner } from "./hotel-commercial.service.js";
import { readHotelCommercialStripeConfig, type HotelCommercialStripeConfig } from "./hotel-commercial-stripe.config.js";
import {
  HOTEL_CHECKOUT_RETRY_WINDOW_MS, HOTEL_COMMERCIAL_STRIPE_FLOW, assertHotelInvoiceEvidence,
  assertHotelLineItems, assertHotelSessionEvidence, assertHotelSubscriptionEvidence, buildHotelCheckoutParams,
  hotelBillingError, hotelInvoicePaymentConfirmed, isHotelCommercialStripeMarked, stripeObjectId,
  verifyHotelAutomaticTax, type HotelCheckoutSnapshot, type HotelCommercialStripeClient,
} from "./hotel-commercial-stripe.provider.js";

export type HotelCommercialBillingActor = { id: string; orgId: string; role?: string | undefined };
export type HotelCommercialStripeDependencies = {
  stripe?: HotelCommercialStripeClient;
  config?: HotelCommercialStripeConfig;
  now?: () => Date;
};
type Contract = Prisma.HotelBillingContractGetPayload<{ include: { acceptedOffer: true } }>;
const LIVE_ATTEMPT_STATES = ["CREATING", "OPEN", "REQUIRES_RECONCILIATION"] as const;

function billingProjectionOf(contract: HotelBillingContract) {
  return {
    status: contract.status, stripeStatus: contract.stripeStatus,
    stripeSubscriptionItemId: contract.stripeSubscriptionItemId,
    currentPeriodStart: contract.currentPeriodStart, currentPeriodEnd: contract.currentPeriodEnd,
    cancelAtPeriodEnd: contract.cancelAtPeriodEnd, canceledAt: contract.canceledAt,
    lastInvoiceId: contract.lastInvoiceId, lastInvoiceStatus: contract.lastInvoiceStatus,
  };
}
function sameBillingBindings(current: Contract, observed: Contract) {
  return current.id === observed.id && current.organizationId === observed.organizationId &&
    current.hotelSetupId === observed.hotelSetupId && current.acceptedOfferId === observed.acceptedOfferId &&
    current.stripeCustomerId === observed.stripeCustomerId && current.stripeSubscriptionId === observed.stripeSubscriptionId &&
    current.livemode === observed.livemode && current.reviewReason === observed.reviewReason &&
    current.acceptedOffer.id === observed.acceptedOffer.id && current.acceptedOffer.version === observed.acceptedOffer.version &&
    current.acceptedOffer.snapshotHash === observed.acceptedOffer.snapshotHash && current.acceptedOffer.status === observed.acceptedOffer.status &&
    current.acceptedOffer.acceptedByUserId === observed.acceptedOffer.acceptedByUserId &&
    current.acceptedOffer.acceptedAt?.getTime() === observed.acceptedOffer.acceptedAt?.getTime();
}

async function clientOf(deps: HotelCommercialStripeDependencies): Promise<HotelCommercialStripeClient> {
  return deps.stripe ?? (await import("../billing/stripe.js")).default;
}
function json(value: unknown): Prisma.InputJsonValue { return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue; }
function conflict(error: unknown) { return ["P2002", "P2034"].includes(String((error as { code?: unknown })?.code ?? "")); }
async function serializable<T>(db: PrismaClient, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  for (let retry = 0; ; retry++) {
    try { return await db.$transaction(work, { isolationLevel: "Serializable" }); }
    catch (error) { if (String((error as { code?: unknown })?.code) !== "P2034" || retry >= 2) throw error; }
  }
}

function checkoutInput(raw: unknown) {
  const body = hotelCommercialObject(raw, ["requestId", "offerId", "version", "snapshotHash", "language"]);
  const requestId = hotelCommercialRequestId(body.requestId);
  const offerId = hotelCommercialIdentifier(body.offerId, "offerId");
  const version = hotelCommercialVersion(body.version);
  if (typeof body.snapshotHash !== "string" || !/^[a-f0-9]{64}$/.test(body.snapshotHash) ||
    !["es", "en"].includes(String(body.language))) hotelBillingError("HOTEL_COMMERCIAL_INPUT_INVALID", 400, "La solicitud de pago no es válida.");
  return { requestId, offerId, version, snapshotHash: body.snapshotHash, language: body.language as "es" | "en" };
}

function assertImmutableOffer(offer: HotelCommercialOffer) {
  const parsed = parseHotelCommercialOffer({
    currency: offer.currency, interval: offer.interval, pricingModel: offer.pricingModel,
    fixedAmountMinor: offer.fixedAmountMinor, baseAmountMinor: offer.baseAmountMinor,
    roomUnitAmountMinor: offer.roomUnitAmountMinor, roomAllowance: offer.roomAllowance,
    recurringDiscountMinor: offer.recurringDiscountMinor, services: offer.services, oneTimeCharges: offer.oneTimeCharges,
    termsText: offer.termsText, validFrom: offer.validFrom?.toISOString() ?? null,
    expiresAt: offer.expiresAt?.toISOString() ?? null, taxMode: offer.taxMode, taxBehavior: offer.taxBehavior,
  });
  const hash = hotelCommercialFingerprint(hotelCommercialOfferSnapshot(parsed, {
    organizationId: offer.organizationId, hotelSetupId: offer.hotelSetupId, offerId: offer.id, revision: offer.revision,
  }));
  if (!offer.acceptedAt || !offer.acceptedByUserId || offer.status !== "ACCEPTED" || offer.snapshotHash !== hash ||
    offer.recurringAmountMinor !== parsed.recurringAmountMinor || offer.oneTimeTotalMinor !== parsed.oneTimeTotalMinor ||
    offer.initialSubtotalMinor !== parsed.initialSubtotalMinor) hotelBillingError("HOTEL_BILLING_OFFER_INVALID");
}

function snapshotOf(attempt: HotelCheckoutAttempt): HotelCheckoutSnapshot {
  const value = attempt.requestSnapshot as unknown as HotelCheckoutSnapshot;
  if (!value || value.schemaVersion !== 1 || !["es", "en"].includes(value.language) ||
    typeof value.hotelName !== "string" || !value.hotelName || typeof value.appOrigin !== "string" || !Number.isSafeInteger(value.expiresAtUnix) ||
    !(value.params === null || typeof value.params === "object")) hotelBillingError("HOTEL_BILLING_ATTEMPT_INVALID");
  return value;
}

function enabled(config: HotelCommercialStripeConfig) {
  if (!config.enabled) hotelBillingError("HOTEL_BILLING_NOT_AVAILABLE", 503, "El pago de esta oferta todavía no está habilitado.");
}

async function reviewContract(db: PrismaClient, contractId: string, reason: string) {
  // Sticky and idempotent: delayed normal events cannot clear a risk review.
  await db.hotelBillingContract.updateMany({ where: { id: contractId, reviewReason: null }, data: {
    status: "REQUIRES_REVIEW", reviewReason: reason, version: { increment: 1 },
  } });
}

async function assertCustomerBindings(db: PrismaClient | Prisma.TransactionClient, organizationId: string, customerId: string) {
  const [otherOrg, otherLegacy, otherHotel, otherPerson] = await Promise.all([
    db.organization.findFirst({ where: { stripeCustomerId: customerId, id: { not: organizationId } }, select: { id: true } }),
    db.subscription.findFirst({ where: { stripeCustomerId: customerId, organizationId: { not: organizationId } }, select: { id: true } }),
    db.hotelBillingContract.findFirst({ where: { stripeCustomerId: customerId, organizationId: { not: organizationId } }, select: { id: true } }),
    db.person.findFirst({ where: { stripeCustomerId: customerId, organizationId: { not: organizationId } }, select: { id: true } }),
  ]);
  if (otherOrg || otherLegacy || otherHotel || otherPerson) hotelBillingError("HOTEL_BILLING_CUSTOMER_CONFLICT");
}

/** One durable Customer operation per organization; no legacy Subscription row
 * is ever created or modified to store this shared Customer. */
async function ensureCustomer(db: PrismaClient, contract: Contract, stripe: HotelCommercialStripeClient, config: HotelCommercialStripeConfig, now: Date) {
  const [org, legacy, existing] = await Promise.all([
    db.organization.findUniqueOrThrow({ where: { id: contract.organizationId }, select: { id: true, stripeCustomerId: true } }),
    db.subscription.findUnique({ where: { organizationId: contract.organizationId }, select: { stripeCustomerId: true } }),
    db.hotelBillingCustomerProvisioning.findUnique({ where: { organizationId: contract.organizationId } }),
  ]);
  const ids = new Set([org.stripeCustomerId, legacy?.stripeCustomerId, contract.stripeCustomerId, existing?.stripeCustomerId].filter(Boolean));
  if (ids.size > 1) hotelBillingError("HOTEL_BILLING_CUSTOMER_CONFLICT");
  let customerId = [...ids][0] as string | undefined;
  if (!customerId) {
    let provisioning = existing;
    if (!provisioning) {
      try {
        provisioning = await db.hotelBillingCustomerProvisioning.create({ data: {
          organizationId: org.id, idempotencyKey: `hotel-customer-${randomUUID()}`,
          request: { metadata: { organizationId: org.id, provisioningFlow: HOTEL_COMMERCIAL_STRIPE_FLOW, hotelStripeMode: config.livemode ? "live" : "test" } },
          createdAt: now,
        } });
      } catch (error) {
        if (!conflict(error)) throw error;
        provisioning = await db.hotelBillingCustomerProvisioning.findUniqueOrThrow({ where: { organizationId: org.id } });
      }
    }
    const customerRequest = provisioning.request as Stripe.CustomerCreateParams;
    if (!customerRequest.metadata || typeof customerRequest.metadata !== "object" || customerRequest.metadata.hotelStripeMode !== (config.livemode ? "live" : "test")) hotelBillingError("HOTEL_BILLING_MODE_MISMATCH");
    if (provisioning.stripeCustomerId) customerId = provisioning.stripeCustomerId;
    else {
      if (now.getTime() - provisioning.createdAt.getTime() >= HOTEL_CHECKOUT_RETRY_WINDOW_MS ||
        ["REVIEW_REQUIRED", "CONFLICT"].includes(provisioning.state)) hotelBillingError("HOTEL_BILLING_CUSTOMER_RECONCILIATION_REQUIRED");
      try {
        const customer = await stripe.customers.create(customerRequest, { idempotencyKey: provisioning.idempotencyKey });
        if (customer.livemode !== config.livemode || customer.metadata.organizationId !== org.id) hotelBillingError("HOTEL_BILLING_CUSTOMER_CONFLICT");
        customerId = customer.id;
        await db.hotelBillingCustomerProvisioning.update({ where: { organizationId: org.id }, data: { stripeCustomerId: customerId, state: "CUSTOMER_CREATED" } });
      } catch (error) {
        if (error instanceof HotelCommercialError) throw error;
        // Keep the same operation and immutable request for a safe short retry.
        hotelBillingError("HOTEL_BILLING_CUSTOMER_RESULT_UNKNOWN", 503, "Estamos confirmando la cuenta de facturación. Vuelve a consultar el mismo intento.");
      }
    }
  }
  const customer = await stripe.customers.retrieve(customerId!);
  if (customer.id !== customerId || customer.deleted || customer.livemode !== config.livemode ||
    (customer.metadata.organizationId && customer.metadata.organizationId !== org.id)) hotelBillingError("HOTEL_BILLING_CUSTOMER_CONFLICT");
  if ((customer.balance ?? 0) !== 0 || customer.discount) {
    hotelBillingError("HOTEL_BILLING_CUSTOMER_ADJUSTMENTS_REQUIRE_REVIEW", 409,
      "La cuenta tiene un saldo o descuento compartido que debe revisarse antes de contratar esta oferta.");
  }
  await serializable(db, async tx => {
    await assertCustomerBindings(tx, org.id, customer.id);
    const latestLegacy = await tx.subscription.findUnique({ where: { organizationId: org.id }, select: { stripeCustomerId: true } });
    if (latestLegacy?.stripeCustomerId && latestLegacy.stripeCustomerId !== customer.id) hotelBillingError("HOTEL_BILLING_CUSTOMER_CONFLICT");
    const saved = await tx.organization.updateMany({ where: { id: org.id, OR: [{ stripeCustomerId: null }, { stripeCustomerId: customer.id }] }, data: { stripeCustomerId: customer.id } });
    if (saved.count !== 1) hotelBillingError("HOTEL_BILLING_CUSTOMER_CONFLICT");
    const bound = await tx.hotelBillingContract.updateMany({ where: { id: contract.id, OR: [{ stripeCustomerId: null }, { stripeCustomerId: customer.id }] }, data: { stripeCustomerId: customer.id, livemode: config.livemode } });
    if (bound.count !== 1) hotelBillingError("HOTEL_BILLING_CUSTOMER_CONFLICT");
    await tx.hotelBillingCustomerProvisioning.updateMany({ where: { organizationId: org.id,
      OR: [{ stripeCustomerId: null }, { stripeCustomerId: customer.id }],
    }, data: { stripeCustomerId: customer.id, state: "ATTACHED" } });
  });
  return customer.id;
}

async function claimCheckout(db: PrismaClient, actor: HotelCommercialBillingActor, hotelId: string,
  input: ReturnType<typeof checkoutInput>, config: HotelCommercialStripeConfig, now: Date) {
  const fingerprint = hotelCommercialFingerprint({ offerId: input.offerId, version: input.version, snapshotHash: input.snapshotHash, language: input.language });
  for (let retry = 0; retry < 3; retry++) {
    try {
      return await db.$transaction(async tx => {
        const hotel = await requireHotelCommercialOwner(tx, actor, hotelId);
        const contract = await tx.hotelBillingContract.findUnique({ where: { hotelSetupId: hotelId }, include: { acceptedOffer: true } });
        if (!contract || contract.organizationId !== actor.orgId) hotelBillingError("HOTEL_BILLING_ACCEPTANCE_REQUIRED");
        const offer = contract.acceptedOffer;
        assertImmutableOffer(offer);
        if (contract.reviewReason || contract.status === "REQUIRES_REVIEW") hotelBillingError("HOTEL_BILLING_REVIEW_REQUIRED");
        if (contract.stripeSubscriptionId) hotelBillingError("HOTEL_BILLING_ALREADY_STARTED");
        if (contract.livemode !== null && contract.livemode !== config.livemode) hotelBillingError("HOTEL_BILLING_MODE_MISMATCH");
        if (offer.id !== input.offerId || offer.version !== input.version || offer.snapshotHash !== input.snapshotHash) hotelBillingError("HOTEL_COMMERCIAL_VERSION_CONFLICT");
        const requested = await tx.hotelCheckoutAttempt.findUnique({ where: { contractId_requestId: { contractId: contract.id, requestId: input.requestId } } });
        if (requested) {
          if (requested.requestFingerprint !== fingerprint) hotelBillingError("HOTEL_COMMERCIAL_REQUEST_CONFLICT");
          if (requested.status === "EXPIRED") hotelBillingError("HOTEL_CHECKOUT_EXPIRED", 409, "Este intento venció. Inicia un nuevo intento de pago.");
          return { contract, attempt: requested, replayed: true };
        }
        const active = await tx.hotelCheckoutAttempt.findFirst({ where: { contractId: contract.id, status: { in: [...LIVE_ATTEMPT_STATES, "COMPLETED"] } }, orderBy: { createdAt: "desc" } });
        if (active) return { contract, attempt: active, replayed: true };
        if (offer.validFrom && offer.validFrom > now) hotelBillingError("HOTEL_BILLING_NOT_STARTED_YET");
        if (offer.expiresAt && offer.expiresAt <= now) hotelBillingError("HOTEL_COMMERCIAL_OFFER_EXPIRED");
        const expiresAtUnix = Math.floor(Math.min(now.getTime() + 60 * 60 * 1000, offer.expiresAt?.getTime() ?? Infinity) / 1000);
        // Stripe requires a minimum of 30 minutes. Don't extend an offer's expiry.
        if (expiresAtUnix * 1000 - now.getTime() < 31 * 60 * 1000) hotelBillingError("HOTEL_COMMERCIAL_OFFER_EXPIRING");
        const snapshot: HotelCheckoutSnapshot = { schemaVersion: 1, language: input.language,
          hotelName: hotel.name, appOrigin: config.appOrigin, expiresAtUnix, recurringTaxCode: config.recurringTaxCode,
          oneTimeTaxCode: config.oneTimeTaxCode, params: null };
        const attempt = await tx.hotelCheckoutAttempt.create({ data: {
          organizationId: actor.orgId, hotelSetupId: hotelId, contractId: contract.id, offerId: offer.id,
          requestId: input.requestId, requestFingerprint: fingerprint, idempotencyKey: `hotel-checkout-${randomUUID()}`,
          requestSnapshot: json(snapshot), livemode: config.livemode, createdByUserId: actor.id,
          expiresAt: new Date(expiresAtUnix * 1000), createdAt: now,
        } });
        return { contract, attempt, replayed: false };
      }, { isolationLevel: "Serializable" });
    } catch (error) { if (!conflict(error)) throw error; }
  }
  hotelBillingError("HOTEL_CHECKOUT_IN_PROGRESS", 409, "Ya hay una solicitud en curso. Actualiza el estado antes de continuar.");
}

async function saveSession(db: PrismaClient, contract: Contract, attempt: HotelCheckoutAttempt, session: Stripe.Checkout.Session, stripe: HotelCommercialStripeClient) {
  assertHotelSessionEvidence(session, contract, contract.acceptedOffer, attempt);
  assertHotelLineItems(await stripe.checkout.sessions.listLineItems(session.id, { limit: 100 }), contract.acceptedOffer);
  const subscriptionId = stripeObjectId(session.subscription);
  if (session.status === "complete" && !subscriptionId) hotelBillingError("HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH");
  const status = session.status === "complete" ? "COMPLETED" : session.status === "expired" ? "EXPIRED" : "OPEN";
  return serializable(db, async tx => {
    const current = await tx.hotelCheckoutAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
    const currentContract = await tx.hotelBillingContract.findUniqueOrThrow({ where: { id: contract.id } });
    if (current.stripeCheckoutSessionId && current.stripeCheckoutSessionId !== session.id) hotelBillingError("HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH");
    if (current.status === "COMPLETED" && status !== "COMPLETED") return { status: "COMPLETED", subscriptionId: currentContract.stripeSubscriptionId };
    if (current.status === "EXPIRED" && status === "OPEN") return { status: "EXPIRED", subscriptionId: null };
    const checkoutUrl = status === "OPEN" ? session.url : null;
    const expiresAt = new Date(session.expires_at * 1000);
    if (current.stripeCheckoutSessionId !== session.id || current.status !== status ||
      current.checkoutUrl !== checkoutUrl || current.expiresAt?.getTime() !== expiresAt.getTime() || current.lastErrorCode !== null) {
      await tx.hotelCheckoutAttempt.update({ where: { id: attempt.id }, data: {
        stripeCheckoutSessionId: session.id, status, checkoutUrl, expiresAt, lastErrorCode: null,
      } });
    }
    if (subscriptionId && currentContract.stripeSubscriptionId && currentContract.stripeSubscriptionId !== subscriptionId) hotelBillingError("HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH");
    if (subscriptionId && !currentContract.stripeSubscriptionId) {
      const bound = await tx.hotelBillingContract.updateMany({ where: { id: contract.id,
        stripeSubscriptionId: null,
      }, data: { stripeSubscriptionId: subscriptionId, livemode: attempt.livemode, version: { increment: 1 } } });
      if (bound.count !== 1) hotelBillingError("HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH");
    }
    return { status, subscriptionId };
  });
}

export async function createHotelCommercialCheckout(db: PrismaClient, actor: HotelCommercialBillingActor, hotelId: string, raw: unknown, deps: HotelCommercialStripeDependencies = {}) {
  await requireHotelCommercialOwner(db, actor, hotelId);
  const input = checkoutInput(raw);
  const config = deps.config ?? readHotelCommercialStripeConfig();
  enabled(config);
  const now = (deps.now ?? (() => new Date()))();
  const stripe = await clientOf(deps);
  const claimed = await claimCheckout(db, actor, hotelId, input, config, now);
  let { contract, attempt } = claimed;
  const offer = contract.acceptedOffer;
  if (attempt.livemode !== config.livemode) hotelBillingError("HOTEL_BILLING_MODE_MISMATCH");
  try {
    if (attempt.stripeCheckoutSessionId) {
      const session = await stripe.checkout.sessions.retrieve(attempt.stripeCheckoutSessionId);
      const result = await saveSession(db, contract, attempt, session, stripe);
      if (result.subscriptionId) {
        await reconcileContract(db, contract.id, deps);
        hotelBillingError("HOTEL_BILLING_ALREADY_STARTED");
      }
      if (result.status === "EXPIRED") hotelBillingError("HOTEL_CHECKOUT_EXPIRED", 409, "Este intento venció. Inicia un nuevo intento de pago.");
      if (!session.url) hotelBillingError("HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH");
      return { url: session.url, attemptId: attempt.id, replayed: true };
    }
    if (now.getTime() - attempt.createdAt.getTime() >= HOTEL_CHECKOUT_RETRY_WINDOW_MS) {
      await db.hotelCheckoutAttempt.updateMany({ where: { id: attempt.id, stripeCheckoutSessionId: null }, data: { status: "REQUIRES_RECONCILIATION", lastErrorCode: "IDEMPOTENCY_WINDOW_EXPIRED" } });
      hotelBillingError("HOTEL_CHECKOUT_RECONCILIATION_REQUIRED");
    }
    let snapshot = snapshotOf(attempt);
    await verifyHotelAutomaticTax(stripe, { ...config, recurringTaxCode: snapshot.recurringTaxCode, oneTimeTaxCode: snapshot.oneTimeTaxCode }, offer);
    const customerId = await ensureCustomer(db, contract, stripe, config, now);
    contract = await db.hotelBillingContract.findUniqueOrThrow({ where: { id: contract.id }, include: { acceptedOffer: true } });
    if (contract.stripeSubscriptionId || contract.reviewReason) hotelBillingError("HOTEL_BILLING_ALREADY_STARTED");
    if (!snapshot.params) {
      snapshot = { ...snapshot, params: buildHotelCheckoutParams({ contract, offer, attempt, snapshot, customerId }) };
      // Competing callers construct the same immutable parameters from the same
      // attempt. No timestamp, amount or return URL is rebuilt on a later retry.
      await db.hotelCheckoutAttempt.updateMany({ where: { id: attempt.id, stripeCheckoutSessionId: null, status: { in: ["CREATING", "REQUIRES_RECONCILIATION"] } }, data: { requestSnapshot: json(snapshot) } });
      attempt = await db.hotelCheckoutAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
      snapshot = snapshotOf(attempt);
    }
    if (!snapshot.params || snapshot.params.customer !== customerId) hotelBillingError("HOTEL_BILLING_ATTEMPT_INVALID");
    // PostgreSQL jsonb canonicalizes object-key order, which has no meaning in
    // Stripe's request. Compare the full value rather than serialized key order.
    if (!isDeepStrictEqual(snapshot.params, buildHotelCheckoutParams({ contract, offer, attempt, snapshot, customerId }))) hotelBillingError("HOTEL_BILLING_ATTEMPT_INVALID");
    let session: Stripe.Checkout.Session;
    try {
      session = await stripe.checkout.sessions.create(snapshot.params, { idempotencyKey: attempt.idempotencyKey });
    } catch (error) {
      await db.hotelCheckoutAttempt.updateMany({ where: { id: attempt.id, stripeCheckoutSessionId: null }, data: { status: "REQUIRES_RECONCILIATION", lastErrorCode: "CHECKOUT_RESULT_UNKNOWN" } });
      hotelBillingError("HOTEL_CHECKOUT_RESULT_UNKNOWN", 503, "Estamos confirmando el mismo intento de pago. No se ha creado otro intento.");
    }
    const result = await saveSession(db, contract, attempt, session!, stripe);
    if (result.subscriptionId) {
      await reconcileContract(db, contract.id, deps);
      hotelBillingError("HOTEL_BILLING_ALREADY_STARTED");
    }
    if (result.status === "EXPIRED") hotelBillingError("HOTEL_CHECKOUT_EXPIRED");
    if (!session!.url) hotelBillingError("HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH");
    return { url: session!.url, attemptId: attempt.id, replayed: claimed.replayed };
  } catch (error) {
    if (error instanceof HotelCommercialError && ["HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH", "HOTEL_BILLING_CUSTOMER_CONFLICT", "HOTEL_BILLING_OFFER_INVALID", "HOTEL_BILLING_CUSTOMER_ADJUSTMENTS_REQUIRE_REVIEW"].includes(error.code)) {
      await reviewContract(db, contract.id, error.code);
    }
    throw error;
  }
}

export async function createHotelCommercialPortal(db: PrismaClient, actor: HotelCommercialBillingActor, hotelId: string, raw: unknown, deps: HotelCommercialStripeDependencies = {}) {
  await requireHotelCommercialOwner(db, actor, hotelId);
  const body = hotelCommercialObject(raw, ["language"]);
  if (!["es", "en"].includes(String(body.language))) hotelBillingError("HOTEL_COMMERCIAL_INPUT_INVALID", 400);
  const config = deps.config ?? readHotelCommercialStripeConfig();
  enabled(config);
  if (!config.portalConfigurationId) hotelBillingError("HOTEL_BILLING_PORTAL_NOT_AVAILABLE", 503);
  const contract = await db.hotelBillingContract.findFirst({ where: { hotelSetupId: hotelId, organizationId: actor.orgId } });
  if (!contract?.stripeCustomerId || !contract.stripeSubscriptionId || contract.livemode !== config.livemode) hotelBillingError("HOTEL_BILLING_PORTAL_NOT_AVAILABLE");
  const stripe = await clientOf(deps);
  await assertCustomerBindings(db, actor.orgId, contract.stripeCustomerId);
  const configuration = await stripe.billingPortal.configurations.retrieve(config.portalConfigurationId);
  if (configuration.id !== config.portalConfigurationId || !configuration.active || configuration.livemode !== config.livemode ||
    configuration.features.subscription_update.enabled || configuration.features.subscription_cancel.enabled ||
    configuration.features.subscription_pause.enabled || !configuration.features.invoice_history.enabled ||
    !configuration.features.payment_method_update.enabled) hotelBillingError("HOTEL_BILLING_PORTAL_CONFIGURATION_UNSAFE", 503);
  const session = await stripe.billingPortal.sessions.create({ customer: contract.stripeCustomerId,
    configuration: config.portalConfigurationId, locale: body.language as "es" | "en",
    return_url: `${config.appOrigin}/hotels/${encodeURIComponent(hotelId)}?lang=${body.language}` });
  return { url: session.url };
}

async function sessionForContract(db: PrismaClient, stripe: HotelCommercialStripeClient, contract: Contract, sub?: Stripe.Subscription) {
  let attempt: HotelCheckoutAttempt | null = null;
  const markedAttemptId = sub?.metadata?.hotelCheckoutAttemptId;
  if (markedAttemptId) attempt = await db.hotelCheckoutAttempt.findFirst({ where: { id: markedAttemptId, contractId: contract.id, offerId: contract.acceptedOfferId } });
  if (!attempt) attempt = await db.hotelCheckoutAttempt.findFirst({ where: { contractId: contract.id, offerId: contract.acceptedOfferId,
    ...(sub ? { status: { not: "EXPIRED" } } : {}) }, orderBy: { createdAt: "desc" } });
  if (!attempt) hotelBillingError("HOTEL_BILLING_ATTEMPT_NOT_FOUND");
  let session: Stripe.Checkout.Session | null = null;
  if (attempt.stripeCheckoutSessionId) session = await stripe.checkout.sessions.retrieve(attempt.stripeCheckoutSessionId);
  else if (sub) {
    const sessions = await stripe.checkout.sessions.list({ subscription: sub.id, limit: 2 });
    if (sessions.has_more || sessions.data.length !== 1) hotelBillingError("HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH");
    session = sessions.data[0]!;
  }
  if (session) await saveSession(db, contract, attempt, session, stripe);
  return { attempt, session };
}

async function reconcileContract(db: PrismaClient, contractId: string, deps: HotelCommercialStripeDependencies = {}, hintedSubId?: string) {
  const stripe = await clientOf(deps);
  for (let retry = 0; retry < 3; retry++) {
    let contract = await db.hotelBillingContract.findUniqueOrThrow({ where: { id: contractId }, include: { acceptedOffer: true } });
    assertImmutableOffer(contract.acceptedOffer);
    const subId = contract.stripeSubscriptionId ?? hintedSubId;
    if (!subId) {
      const found = await sessionForContract(db, stripe, contract);
      if (found.session && stripeObjectId(found.session.subscription)) continue;
      return;
    }
    try {
      const sub = await stripe.subscriptions.retrieve(subId, { expand: ["items.data.price", "latest_invoice.payment_intent"] });
      const found = await sessionForContract(db, stripe, contract, sub);
      // Binding a previously unknown subscription changes the CAS version.
      // Restart provider reads rather than attach a fresh version to stale data.
      if (!contract.stripeSubscriptionId) continue;
      if (!found.session || found.session.status !== "complete" || stripeObjectId(found.session.subscription) !== sub.id) hotelBillingError("HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH");
      assertHotelSubscriptionEvidence(sub, contract, contract.acceptedOffer, found.attempt);
      let invoice: Stripe.Invoice | null = null;
      const invoiceId = stripeObjectId(sub.latest_invoice);
      if (invoiceId) invoice = await stripe.invoices.retrieve(invoiceId, { expand: ["payment_intent"] });
      if (invoice) assertHotelInvoiceEvidence(invoice, sub, contract.acceptedOffer);
      const state = contract.reviewReason ? "REQUIRES_REVIEW" :
        ["canceled", "incomplete_expired"].includes(sub.status) ? "CANCELED" :
        ["past_due", "unpaid", "paused"].includes(sub.status) ? "PAST_DUE" :
        sub.status === "active" && found.session.payment_status === "paid" && hotelInvoicePaymentConfirmed(invoice) ? "ACTIVE" : "AWAITING_PAYMENT";
      const projection: ReturnType<typeof billingProjectionOf> = {
        status: state, stripeStatus: sub.status, stripeSubscriptionItemId: sub.items.data[0]!.id,
        currentPeriodStart: new Date(sub.current_period_start * 1000), currentPeriodEnd: new Date(sub.current_period_end * 1000),
        cancelAtPeriodEnd: sub.cancel_at_period_end, canceledAt: sub.canceled_at ? new Date(sub.canceled_at * 1000) : null,
        lastInvoiceId: invoice?.id ?? null, lastInvoiceStatus: invoice?.status ?? null,
      };
      // Compare a current row after all provider checks. An older captured row
      // cannot establish a no-op after another event changes billing or review.
      const current = await db.hotelBillingContract.findUniqueOrThrow({ where: { id: contract.id }, include: { acceptedOffer: true } });
      assertImmutableOffer(current.acceptedOffer);
      const bindingsMatch = sameBillingBindings(current, contract);
      if (bindingsMatch && isDeepStrictEqual(billingProjectionOf(current), projection)) return;
      if (!bindingsMatch || current.version !== contract.version) continue;
      const saved = await db.hotelBillingContract.updateMany({ where: { id: contract.id, version: contract.version }, data: {
        ...projection,
        // This records the last persisted billing projection; individual event
        // processing times remain in the ledger. No-ops do not churn version.
        lastReconciledAt: (deps.now ?? (() => new Date()))(), version: { increment: 1 },
      } });
      if (saved.count === 1) return;
      // A competing event may have committed this exact verified projection.
      // Convergence never writes or rebases an old observation onto its version.
      const latest = await db.hotelBillingContract.findUniqueOrThrow({ where: { id: contract.id }, include: { acceptedOffer: true } });
      assertImmutableOffer(latest.acceptedOffer);
      if (sameBillingBindings(latest, contract) && isDeepStrictEqual(billingProjectionOf(latest), projection)) return;
    } catch (error) {
      if (conflict(error)) continue;
      if (error instanceof HotelCommercialError && /EVIDENCE_MISMATCH|OFFER_INVALID|ATTEMPT_NOT_FOUND|INVOICE_REQUIRES_REVIEW/.test(error.code)) await reviewContract(db, contract.id, error.code);
      throw error;
    }
  }
  hotelBillingError("HOTEL_BILLING_RECONCILIATION_IN_PROGRESS", 503);
}

export async function reconcileHotelCommercialBilling(db: PrismaClient, actor: HotelCommercialBillingActor, hotelId: string, deps: HotelCommercialStripeDependencies = {}) {
  await requireHotelCommercialOwner(db, actor, hotelId);
  const contract = await db.hotelBillingContract.findFirst({ where: { hotelSetupId: hotelId, organizationId: actor.orgId }, include: { acceptedOffer: true } });
  if (!contract) hotelBillingError("HOTEL_BILLING_ACCEPTANCE_REQUIRED");
  if (!contract.stripeSubscriptionId) {
    const attempt = await db.hotelCheckoutAttempt.findFirst({ where: { contractId: contract.id, status: { in: [...LIVE_ATTEMPT_STATES] } }, orderBy: { createdAt: "desc" } });
    if (attempt && !attempt.stripeCheckoutSessionId) {
      // Recover the persisted operation; a refresh never allocates another key.
      const snapshot = snapshotOf(attempt);
      try {
        await createHotelCommercialCheckout(db, actor, hotelId, { requestId: attempt.requestId,
          offerId: contract.acceptedOfferId, version: contract.acceptedOffer.version,
          snapshotHash: contract.acceptedOffer.snapshotHash, language: snapshot.language }, deps);
      } catch (error) {
        if (!(error instanceof HotelCommercialError) || !["HOTEL_BILLING_ALREADY_STARTED", "HOTEL_CHECKOUT_EXPIRED"].includes(error.code)) throw error;
      }
    }
  }
  await reconcileContract(db, contract.id, deps);
  return { reconciled: true };
}

/** Defense-in-depth for callers of the legacy org-wide subscription sync. A
 * hotel marker without a local record is also quarantined, never legacy-synced. */
export async function isHotelCommercialSubscription(db: PrismaClient, sub: Stripe.Subscription) {
  if (isHotelCommercialStripeMarked(sub)) return true;
  return Boolean(await db.hotelBillingContract.findUnique({ where: { stripeSubscriptionId: sub.id }, select: { id: true } }));
}

const RISK_EVENTS = new Set(["charge.dispute.created", "charge.refunded", "radar.early_fraud_warning.created"]);
type InvoiceEventParent = { type?: string; subscription_details?: { subscription?: unknown; metadata?: Stripe.Metadata } };
function invoiceSubscriptionId(value: { subscription?: unknown; parent?: InvoiceEventParent }) {
  return stripeObjectId(value.subscription) ??
    (value.parent?.type === "subscription_details" ? stripeObjectId(value.parent.subscription_details?.subscription) : null);
}
/** Must only receive events after signature verification. Local IDs and the
 * provider object graph bind the event; metadata is a discovery hint. */
export async function handleHotelCommercialStripeEvent(db: PrismaClient, event: Stripe.Event, deps: HotelCommercialStripeDependencies = {}) {
  const object = event.data.object as unknown as { id: string; metadata?: Stripe.Metadata; subscription?: unknown; customer?: unknown; charge?: unknown; invoice?: unknown; parent?: InvoiceEventParent };
  const relevant = event.type.startsWith("checkout.session.") || event.type.startsWith("customer.subscription.") ||
    event.type.startsWith("invoice.") || RISK_EVENTS.has(event.type);
  if (!relevant) return { handled: false };
  let contract: HotelBillingContract | null = null;
  let attempt: HotelCheckoutAttempt | null = null;
  const marked = isHotelCommercialStripeMarked(object) || isHotelCommercialStripeMarked({ metadata: object.parent?.subscription_details?.metadata });
  let subId: string | null = event.type.startsWith("customer.subscription.") ? object.id : invoiceSubscriptionId(object);
  if (event.type.startsWith("checkout.session.")) {
    attempt = await db.hotelCheckoutAttempt.findUnique({ where: { stripeCheckoutSessionId: object.id } });
    if (!attempt && object.metadata?.hotelCheckoutAttemptId) attempt = await db.hotelCheckoutAttempt.findUnique({ where: { id: object.metadata.hotelCheckoutAttemptId } });
    if (attempt) contract = await db.hotelBillingContract.findUnique({ where: { id: attempt.contractId } });
  }
  if (!contract && subId) contract = await db.hotelBillingContract.findUnique({ where: { stripeSubscriptionId: subId } });
  if (!contract && object.metadata?.hotelContractId) contract = await db.hotelBillingContract.findUnique({ where: { id: object.metadata.hotelContractId } });
  // Connected-account resources must never mutate platform hotel contracts.
  if (event.account) return { handled: Boolean(contract || attempt || marked), reason: "CONNECT_CONTEXT_IGNORED" };
  const stripe = await clientOf(deps);
  if (event.type.startsWith("invoice.") && !subId && event.type !== "invoice.deleted") {
    // A webhook endpoint can emit a newer Invoice shape than our pinned client.
    // Resolve by the signed invoice ID only when neither schema supplies the
    // subscription. A deleted invoice cannot be retrieved; known contracts are
    // reconciled through their current Subscription instead.
    const currentInvoice = await stripe.invoices.retrieve(object.id);
    if (currentInvoice.id !== object.id || currentInvoice.livemode !== event.livemode) hotelBillingError("HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH");
    const currentSubId = invoiceSubscriptionId(currentInvoice);
    if (subId && currentSubId && currentSubId !== subId) hotelBillingError("HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH");
    subId = currentSubId ?? subId;
    if (!contract && subId) contract = await db.hotelBillingContract.findUnique({ where: { stripeSubscriptionId: subId } });
  }
  if (RISK_EVENTS.has(event.type)) {
    const chargeId = event.type === "charge.refunded" ? object.id : stripeObjectId(object.charge);
    if (!chargeId) return { handled: Boolean(isHotelCommercialStripeMarked(object)) };
    const charge = await stripe.charges.retrieve(chargeId);
    const invoiceId = stripeObjectId(charge.invoice);
    if (!invoiceId) return { handled: Boolean(isHotelCommercialStripeMarked(object)) };
    const invoice = await stripe.invoices.retrieve(invoiceId);
    subId = stripeObjectId(invoice.subscription);
    if (!subId) return { handled: false };
    contract = await db.hotelBillingContract.findUnique({ where: { stripeSubscriptionId: subId } });
    if (!contract) {
      const sub = await stripe.subscriptions.retrieve(subId);
      if (!isHotelCommercialStripeMarked(sub)) return { handled: false };
      if (sub.metadata.hotelContractId) contract = await db.hotelBillingContract.findUnique({ where: { id: sub.metadata.hotelContractId } });
    }
    if (!contract) hotelBillingError("HOTEL_BILLING_EVENT_UNRESOLVED");
    if (charge.livemode !== event.livemode || invoice.livemode !== event.livemode || contract.livemode !== event.livemode ||
      stripeObjectId(charge.customer) !== contract.stripeCustomerId || stripeObjectId(invoice.customer) !== contract.stripeCustomerId ||
      stripeObjectId(invoice.subscription) !== contract.stripeSubscriptionId) hotelBillingError("HOTEL_BILLING_STRIPE_EVIDENCE_MISMATCH");
    await reviewContract(db, contract.id, `STRIPE_RISK:${event.type}:${event.id}`);
    return { handled: true, reason: "BILLING_REVIEW_REQUIRED" };
  }
  if (!contract && subId) {
    const sub = await stripe.subscriptions.retrieve(subId);
    if (isHotelCommercialStripeMarked(sub) && sub.metadata.hotelContractId) contract = await db.hotelBillingContract.findUnique({ where: { id: sub.metadata.hotelContractId } });
    if (!contract && isHotelCommercialStripeMarked(sub)) hotelBillingError("HOTEL_BILLING_EVENT_UNRESOLVED");
  }
  if (!contract) {
    if (marked) hotelBillingError("HOTEL_BILLING_EVENT_UNRESOLVED");
    return { handled: false };
  }
  if (contract.livemode !== event.livemode || (attempt && attempt.livemode !== event.livemode)) hotelBillingError("HOTEL_BILLING_MODE_MISMATCH");
  if (attempt) {
    const fullContract = await db.hotelBillingContract.findUniqueOrThrow({ where: { id: contract.id }, include: { acceptedOffer: true } });
    const session = await stripe.checkout.sessions.retrieve(object.id);
    const saved = await saveSession(db, fullContract, attempt, session, stripe);
    subId = saved.subscriptionId;
  }
  await reconcileContract(db, contract.id, deps, subId ?? undefined);
  return { handled: true, reason: "HOTEL_BILLING_RECONCILED" };
}
