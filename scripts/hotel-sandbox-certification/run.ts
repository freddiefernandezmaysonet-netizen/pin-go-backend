/** Opt-in real-provider certification. Nothing runs when this module is imported. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { PrismaClient } from "@prisma/client";
import express from "express";
import Stripe from "stripe";
import ProxyAgent from "https-proxy-agent";
import { createHotelSetup, getHotelSetup, submitHotelSetupStructure } from "../../src/services/hotel-setup.service.js";
import { acceptHotelCommercialOffer, createHotelCommercialOffer, publishHotelCommercialOffer, hotelCommercialSnapshotHash } from "../../src/services/hotel-commercial.service.js";
import { createHotelCommercialCheckout, createHotelCommercialPortal } from "../../src/services/hotel-commercial-stripe.service.js";
import { assertHotelInvoiceEvidence, assertHotelLineItems, assertHotelSessionEvidence, assertHotelSubscriptionEvidence, hotelInvoicePaymentConfirmed, stripeObjectId } from "../../src/services/hotel-commercial-stripe.provider.js";
import type { HotelCommercialStripeConfig } from "../../src/services/hotel-commercial-stripe.config.js";
import { registerCertificationReceiver, type EventFailure, type ReceivedEvent, type ReceiverObservation } from "./receiver.js";
import { persistVerifiedEnvelope, restoreFreshEnvelopes } from "./envelopes.js";
import { assertFreshReplaySignature, assertFrozenProduct, assertPrivateDirectory, assertTestObjects, check, ensurePrivateDirectory, FROZEN_PRODUCT_COMMIT, readPrivateJson, safeError, validateSandboxEnvironment, writePrivateJson } from "./guards.js";

type Json = ReturnType<typeof JSON.parse>;
const clone = (value: unknown): Json => JSON.parse(JSON.stringify(value));
const log = (event: string, details: Record<string, unknown> = {}) => process.stdout.write(`${JSON.stringify({ event, ...details })}\n`);
type CheckoutInput = { requestId: string; offerId: string; version: number; snapshotHash: string; language: "en" };
type RunState = {
  schemaVersion: 1; runId: string; accountId: string; frozenProductCommit: string; createdAt: string;
  appOrigin: string; portalConfigurationId: string;
  organizationId: string; adminId: string; ownerId: string; hotelId: string; offerId: string;
  checkoutInput: CheckoutInput; alternateRequestId: string;
  baselines: { legacy: Json; hotel: Json; acceptedOffer: Json; operations: Record<string, number> };
  verifiedEvents: ReceivedEvent[]; unrelatedIntegrationCalls: string[]; eventFailures?: EventFailure[];
  checkout?: { attemptId: string; sessionId: string; url: string };
  portal?: { sessionId: string; url: string; createdAt: string };
  checks: { checkoutRetry: boolean; signedPaidWebhooks: boolean; providerObjects: boolean;
    invariants: boolean; duplicateWebhook: boolean; postPaymentRetryBlocked: boolean; portal: boolean };
  evidence?: Record<string, unknown>;
};
type ProviderCall = { operation: string; succeeded: boolean; requestId?: string; startedAt: string; elapsedMs: number };

/** Call-through observation, not a provider stub. Every method still calls Stripe. */
function observeProvider(stripe: Stripe, calls: ProviderCall[], portalSessions: Stripe.BillingPortal.Session[]) {
  const paths = [
    "accounts.retrieve", "customers.create", "customers.retrieve", "customers.list",
    "checkout.sessions.create", "checkout.sessions.retrieve", "checkout.sessions.list", "checkout.sessions.listLineItems",
    "subscriptions.retrieve", "subscriptions.list", "invoices.retrieve", "invoices.list", "charges.retrieve",
    "billingPortal.configurations.retrieve", "billingPortal.sessions.create",
  ];
  for (const path of paths) {
    const parts = path.split("."), method = parts.pop()!;
    let target: any = stripe;
    for (const part of parts) target = target[part];
    const original = target[method].bind(target);
    target[method] = async (...args: any[]) => {
      check(!args.some(arg => arg && typeof arg === "object" && arg.stripeAccount), "CERT_CONNECTED_ACCOUNT_REQUEST_FORBIDDEN");
      const started = Date.now();
      try {
        const value = await original(...args);
        assertTestObjects(value);
        calls.push({ operation: path, succeeded: true, startedAt: new Date(started).toISOString(), elapsedMs: Date.now() - started,
          ...(typeof value.lastResponse?.requestId === "string" ? { requestId: value.lastResponse.requestId } : {}) });
        if (path === "billingPortal.sessions.create") portalSessions.push(value);
        return value;
      } catch (error) { calls.push({ operation: path, succeeded: false, startedAt: new Date(started).toISOString(), elapsedMs: Date.now() - started }); throw error; }
    };
  }
}

const OPERATIONAL_MODELS = [
  "Property", "Lock", "Reservation", "AccessGrant", "NfcCard", "NfcAssignment", "PmsConnection",
  "OtaChannelConnection", "OtaConnectionSession", "DistributionProperty", "OrganizationInvitation",
  "PendingSignup", "TTLockAuth", "PropertyDevice", "MobileAccessCredential", "MessageLog",
] as const;
async function operationalCounts(db: PrismaClient) {
  const client = db as unknown as Record<string, { count(): Promise<number> }>;
  const values = await Promise.all(OPERATIONAL_MODELS.map(async name => {
    const delegate = client[name[0]!.toLowerCase() + name.slice(1)];
    check(delegate && typeof delegate.count === "function", "CERT_OPERATIONAL_MODEL_MISSING");
    return [name, await delegate.count()] as const;
  }));
  return Object.fromEntries(values);
}

async function seed(db: PrismaClient, env: ReturnType<typeof validateSandboxEnvironment>): Promise<RunState> {
  check(await db.organization.count() === 0 && await db.stripeEventLog.count() === 0,
    "CERT_NEW_RUN_REQUIRES_EMPTY_LOCAL_DATABASE");
  const operations = await operationalCounts(db);
  check(Object.values(operations).every(value => value === 0), "CERT_OPERATIONAL_DATABASE_NOT_EMPTY");
  const runId = randomUUID(), organizationId = `hotel-sandbox-${runId}`;
  const ownerEmail = `hotel-sandbox-${runId}@example.invalid`;
  const org = await db.organization.create({ data: { id: organizationId, name: "Pin&Go synthetic sandbox hotel" } });
  const admin = await db.dashboardUser.create({ data: { organizationId: org.id,
    email: `hotel-sandbox-admin-${runId}@example.invalid`, passwordHash: "UNUSABLE-SANDBOX-ONLY",
    fullName: "Synthetic platform administrator", role: "PLATFORM_ADMIN", isActive: true } });
  const owner = await db.dashboardUser.create({ data: { organizationId: org.id, email: ownerEmail,
    passwordHash: "UNUSABLE-SANDBOX-ONLY", fullName: "Synthetic hotel owner", role: "ORG_ADMIN", isActive: true } });
  const adminActor = { id: admin.id, role: "PLATFORM_ADMIN" };
  const ownerActor = { id: owner.id, orgId: org.id, role: "ORG_ADMIN" };
  const categoryKey = randomUUID();
  const created = await createHotelSetup(db, adminActor, {
    clientRequestId: randomUUID(), organization: { id: org.id },
    profile: { name: "Pin&Go sandbox certification hotel", address1: "1 Synthetic Test Street", city: "San Juan",
      region: "PR", country: "US", postalCode: "00901", timezone: "America/Puerto_Rico",
      checkInTime: "15:00", checkOutTime: "11:00", ownerName: "Synthetic hotel owner", ownerEmail },
    categories: [{ key: categoryKey, name: "Standard", capacity: 2 }],
    rooms: [101, 102].map(label => ({ key: randomUUID(), label: String(label), categoryKey, floor: "1" })),
  });
  const hotel = await submitHotelSetupStructure(db, adminActor, created.item.id, { version: created.item.version });
  const options = { billingEnabled: true, automaticTaxReady: false, portalConfigured: true };
  const draft = await createHotelCommercialOffer(db, adminActor, hotel.id, { requestId: randomUUID(), offer: {
    currency: "USD", interval: "MONTH", pricingModel: "BASE_PLUS_ROOMS", fixedAmountMinor: 0,
    baseAmountMinor: 500, roomUnitAmountMinor: 100, roomAllowance: 2, recurringDiscountMinor: 100,
    services: ["Synthetic two-room software subscription"],
    oneTimeCharges: [{ label: "Synthetic initial setup", amountMinor: 100 }],
    termsText: "Synthetic payment-only sandbox certification. USD 6 monthly plus USD 1 initial setup. No real tariff, hotel service, equipment delivery or tax conclusion.",
    validFrom: null, expiresAt: null, taxMode: "NONE", taxBehavior: "EXCLUSIVE",
  } }, options);
  const offer = draft.commercial.draftOffer;
  check(offer, "CERT_DRAFT_OFFER_MISSING");
  const published = await publishHotelCommercialOffer(db, adminActor, hotel.id, offer.id,
    { requestId: randomUUID(), version: offer.version }, options);
  const current = published.commercial.currentOffer;
  check(current?.snapshotHash, "CERT_PUBLISHED_SNAPSHOT_MISSING");
  const accepted = await acceptHotelCommercialOffer(db, ownerActor, hotel.id, {
    requestId: randomUUID(), offerId: current.id, version: current.version, snapshotHash: current.snapshotHash, accepted: true,
  }, options);
  const agreed = accepted.commercial.acceptedOffer;
  check(agreed?.snapshotHash && agreed.recurringAmountMinor === 600 && agreed.initialSubtotalMinor === 700,
    "CERT_ACCEPTED_TOTAL_MISMATCH");
  // Local sentinel only: no remote property subscription is invented or created.
  const legacy = await db.subscription.create({ data: { organizationId: org.id, status: "ACTIVE",
    stripeCustomerId: null, stripeSubscriptionId: `sub_local_only_${runId.replaceAll("-", "")}`,
    stripeSubscriptionItemId: "si_local_only_property", stripeSmartSubscriptionItemId: "si_local_only_smart",
    entitledLocks: 7, entitledSmartProperties: 3 } });
  return { schemaVersion: 1, runId, accountId: env.accountId, frozenProductCommit: FROZEN_PRODUCT_COMMIT,
    createdAt: new Date().toISOString(), appOrigin: env.appOrigin, portalConfigurationId: env.portalConfigurationId,
    organizationId: org.id, adminId: admin.id, ownerId: owner.id, hotelId: hotel.id, offerId: agreed.id,
    checkoutInput: { requestId: randomUUID(), offerId: agreed.id, version: agreed.version, snapshotHash: agreed.snapshotHash, language: "en" },
    alternateRequestId: randomUUID(), verifiedEvents: [], unrelatedIntegrationCalls: [],
    baselines: { legacy: clone(legacy), hotel: clone(hotel), operations,
      acceptedOffer: clone(await db.hotelCommercialOffer.findUniqueOrThrow({ where: { id: agreed.id } })) },
    checks: { checkoutRetry: false, signedPaidWebhooks: false, providerObjects: false, invariants: false,
      duplicateWebhook: false, postPaymentRetryBlocked: false, portal: false } };
}

export async function main() {
  const env = validateSandboxEnvironment(process.env);
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  await assertFrozenProduct(root);
  try { await lstat(env.runDir); await assertPrivateDirectory(env.runDir); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") await ensurePrivateDirectory(env.runDir); else throw error; }
  const statePath = join(env.runDir, "launch-state.json"), evidencePath = join(env.runDir, "evidence.json");
  const db = new PrismaClient({ datasources: { db: { url: env.databaseUrl } } });
  try {
  // The transport is the real pinned SDK. Production's common client module is
  // not changed; the explicit adapter is necessary for the workspace proxy.
  // The installed agent-base declarations predate Node's added Agent methods;
  // its actual CONNECT agent implements the SDK's supported httpAgent contract.
  const httpAgent = env.proxyUrl ? ProxyAgent(env.proxyUrl) as unknown as Stripe.HttpAgent : undefined;
  const stripe = new Stripe(env.key, { apiVersion: "2023-10-16", host: "api.stripe.com", protocol: "https",
    timeout: 20000, maxNetworkRetries: 1, ...(httpAgent ? { httpAgent } : {}) });
  const calls: ProviderCall[] = [], portalSessions: Stripe.BillingPortal.Session[] = [];
  observeProvider(stripe, calls, portalSessions);
  const account = await stripe.accounts.retrieve();
  check(account.id === env.accountId, "CERT_SANDBOX_ACCOUNT_MISMATCH");
  let state: RunState;
  let resumed = false;
  try { state = await readPrivateJson<RunState>(statePath); resumed = true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; state = await seed(db, env); }
  check(state.schemaVersion === 1 && state.frozenProductCommit === FROZEN_PRODUCT_COMMIT &&
    state.accountId === env.accountId && state.organizationId === `hotel-sandbox-${state.runId}` &&
    state.appOrigin === env.appOrigin && state.portalConfigurationId === env.portalConfigurationId,
  "CERT_RESUME_SCOPE_MISMATCH");
  if (resumed) {
    // A prior green boolean is not current ledger/provider evidence.
    state.checks.signedPaidWebhooks = false; state.checks.providerObjects = false;
    state.checks.invariants = false; state.checks.portal = false;
  }

  // Explicit harness-only override for the claimable sandbox credential. This
  // does NOT certify/readjust the frozen production key-prefix gate.
  const config: HotelCommercialStripeConfig = { enabled: true, livemode: false, appOrigin: env.appOrigin,
    portalConfigurationId: env.portalConfigurationId, automaticTaxReady: false, recurringTaxCode: null, oneTimeTaxCode: null };
  const deps = { stripe, config };
  const ownerActor = { id: state.ownerId, orgId: state.organizationId, role: "ORG_ADMIN" };
  const adminActor = { id: state.adminId, role: "PLATFORM_ADMIN" };
  const observation: ReceiverObservation = { verified: new Map(state.verifiedEvents.map(item => [item.id, item])),
    envelopes: await restoreFreshEnvelopes(env.runDir, state, stripe, process.env.STRIPE_WEBHOOK_SECRET!),
    failures: state.eventFailures ?? [], hotelCalls: 0, traps: state.unrelatedIntegrationCalls,
    requestsInFlight: 0, handlersInFlight: 0 };
  let writes = Promise.resolve();
  const persist = () => {
    state.verifiedEvents = [...observation.verified.values()];
    state.eventFailures = observation.failures;
    const snapshot = clone(state);
    writes = writes.then(() => writePrivateJson(statePath, snapshot));
    return writes;
  };
  await persist(); // Durable operation inputs exist before any Customer/Checkout creation.
  const app = express();
  const disposeReceiver = await registerCertificationReceiver({ app, root, db, stripe, observation,
    persistVerifiedEnvelope: (event, envelope) => persistVerifiedEnvelope(env.runDir, state, event, envelope),
    onDeliveryFinished: () => { void persist().catch(error => log("state_write_failed", safeError(error))); } });
  // Read-only return destination; no financial action is exposed over HTTP.
  app.get("/hotels/:id", (_req, res) => res.type("text/plain").send("Pin&Go sandbox Checkout returned. Verify the signed webhook and payment evidence in the certification console."));
  const server = app.listen(env.port, "127.0.0.1");
  await once(server, "listening");
  let input: ReturnType<typeof createInterface> | undefined;
  let closing: Promise<void> | undefined;
  const shutdown = () => {
    closing ??= (async () => {
      input?.close(); process.stdin.pause();
      await new Promise<void>((ok, fail) => server.close(error => error ? fail(error) : ok()));
      // Client timeouts do not cancel the actual handler. Drain it before
      // disconnecting Prisma or destroying its Stripe proxy transport.
      await disposeReceiver(); await persist(); httpAgent?.destroy(); await db.$disconnect();
      log("stopped", { runId: state.runId, remoteObjectsRetained: true });
    })();
    return closing;
  };
  process.once("SIGTERM", () => { void shutdown().then(() => process.exit(0)); });
  process.once("SIGINT", () => { void shutdown().then(() => process.exit(0)); });

  const localRows = async () => {
    const contract = await db.hotelBillingContract.findUniqueOrThrow({ where: { hotelSetupId: state.hotelId }, include: { acceptedOffer: true } });
    const attempts = await db.hotelCheckoutAttempt.findMany({ where: { contractId: contract.id }, orderBy: { createdAt: "asc" } });
    check(attempts.length === 1, "CERT_EXPECTED_ONE_DURABLE_ATTEMPT");
    const attempt = attempts[0]!;
    check(attempt.requestId === state.checkoutInput.requestId && attempt.offerId === state.offerId &&
      attempt.organizationId === state.organizationId, "CERT_ATTEMPT_SCOPE_MISMATCH");
    return { contract, attempt, offer: contract.acceptedOffer };
  };
  const assertInvariants = async () => {
    assert.deepEqual(clone(await db.subscription.findUnique({ where: { organizationId: state.organizationId } })), state.baselines.legacy, "CERT_LEGACY_SUBSCRIPTION_CHANGED");
    assert.deepEqual(clone(await getHotelSetup(db, adminActor, state.hotelId)), state.baselines.hotel, "CERT_HOTEL_STRUCTURE_CHANGED");
    assert.deepEqual(await operationalCounts(db), state.baselines.operations, "CERT_OPERATIONAL_ROWS_CHANGED");
    const accepted = await db.hotelCommercialOffer.findUniqueOrThrow({ where: { id: state.offerId } });
    assert.deepEqual(clone(accepted), state.baselines.acceptedOffer, "CERT_ACCEPTED_OFFER_CHANGED");
    check(hotelCommercialSnapshotHash(accepted) === state.checkoutInput.snapshotHash, "CERT_ACCEPTED_HASH_CHANGED");
    const org = await db.organization.findUniqueOrThrow({ where: { id: state.organizationId } });
    check(!org.publicBookingEnabled && !org.pinAIEnabled && org.stripeConnectStatus === "NOT_CONNECTED", "CERT_ORGANIZATION_OPERATIONS_CHANGED");
    check(observation.traps.length === 0, "CERT_UNRELATED_INTEGRATION_CALLED");
    state.checks.invariants = true;
  };
  const captureCheckout = async (result: { attemptId: string; url: string }) => {
    const attempt = await db.hotelCheckoutAttempt.findUniqueOrThrow({ where: { id: result.attemptId } });
    check(attempt.stripeCheckoutSessionId && attempt.livemode === false, "CERT_SESSION_BINDING_MISSING");
    state.checkout = { attemptId: attempt.id, sessionId: attempt.stripeCheckoutSessionId, url: result.url };
    await persist();
  };
  const retryCheckout = async () => {
    const { contract, attempt } = await localRows();
    check(attempt.stripeCheckoutSessionId, "CERT_AMBIGUOUS_RESULT_NEEDS_EXPLICIT_INVESTIGATION");
    const session = await stripe.checkout.sessions.retrieve(attempt.stripeCheckoutSessionId);
    if (session.status !== "open") {
      check(state.checks.signedPaidWebhooks, "CERT_VERIFY_WEBHOOKS_BEFORE_POSTPAYMENT_RETRY");
      for (const requestId of [state.checkoutInput.requestId, state.alternateRequestId]) {
        let blocked = false;
        try { await createHotelCommercialCheckout(db, ownerActor, state.hotelId, { ...state.checkoutInput, requestId }, deps); }
        catch (error) { check((error as { code?: string }).code === "HOTEL_BILLING_ALREADY_STARTED", "CERT_UNEXPECTED_POSTPAYMENT_RETRY_ERROR"); blocked = true; }
        check(blocked, "CERT_PAID_CHECKOUT_WAS_REOPENED");
      }
      state.checks.postPaymentRetryBlocked = true;
    } else {
      check(contract.status === "AWAITING_PAYMENT", "CERT_PREPAYMENT_CONTRACT_INVALID");
      const results = await Promise.all([state.checkoutInput.requestId, state.alternateRequestId].map(requestId =>
        createHotelCommercialCheckout(db, ownerActor, state.hotelId, { ...state.checkoutInput, requestId }, deps)));
      check(results.every(result => result.attemptId === attempt.id && result.url === session.url && result.replayed), "CERT_CHECKOUT_RETRY_CREATED_NEW_OPERATION");
      state.checks.checkoutRetry = true;
    }
    await localRows(); await assertInvariants(); await persist();
    log("checkout_retry_verified", { paid: state.checks.signedPaidWebhooks });
  };
  const paidWebhookEvidence = async () => {
    state.checks.signedPaidWebhooks = false;
    check(observation.handlersInFlight === 0 && observation.requestsInFlight === 0, "CERT_WEBHOOKS_STILL_PROCESSING");
    const { contract, attempt } = await localRows();
    check(contract.status === "ACTIVE" && contract.livemode === false && !contract.reviewReason &&
      attempt.status === "COMPLETED" && contract.stripeSubscriptionId && contract.lastInvoiceId,
    "CERT_SIGNED_WEBHOOK_PAYMENT_NOT_ACTIVE");
    const logs = await db.stripeEventLog.findMany({ where: { stripeId: { in: [...observation.verified.keys()] } } });
    check(logs.length === observation.verified.size, "CERT_OBSERVED_EVENT_MISSING_FROM_LEDGER");
    const clean = logs.filter(row => row.livemode === false && row.processedAt && !row.error);
    const checkout = clean.find(row => row.type === "checkout.session.completed" &&
      (row.payload as any)?.data?.object?.id === attempt.stripeCheckoutSessionId);
    const invoice = clean.find(row => row.type === "invoice.paid" &&
      (row.payload as any)?.data?.object?.id === contract.lastInvoiceId);
    check(checkout && invoice, "CERT_BOTH_SIGNED_PAID_EVENTS_REQUIRED");
    check(logs.every(row => !row.error && row.processedAt), "CERT_WEBHOOK_LEDGER_HAS_UNFINISHED_EVENTS");
    state.checks.signedPaidWebhooks = true;
    return { contract, attempt, eventIds: [checkout.stripeId, invoice.stripeId] };
  };
  const replaySignedDelivery = async () => {
    const proof = await paidWebhookEvidence();
    const candidate = proof.eventIds.map(id => ({ id, envelope: observation.envelopes.get(id) }))
      .find(item => {
        if (!item.envelope) return false;
        try { assertFreshReplaySignature(item.envelope.signature); return true; } catch { return false; }
      });
    check(candidate?.envelope, "CERT_FRESH_SIGNED_DELIVERY_REQUIRED_FOR_REPLAY");
    const before = await db.stripeEventLog.findUniqueOrThrow({ where: { stripeId: candidate.id } });
    const version = proof.contract.version, handlerCalls = observation.hotelCalls;
    const response = await fetch(`${env.appOrigin}/webhooks/stripe`, { method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": candidate.envelope.signature },
      body: new Uint8Array(candidate.envelope.body) });
    const result = await response.json() as { duplicate?: boolean; ledgerReason?: string };
    check(response.status === 200 && result.duplicate && result.ledgerReason === "DUPLICATE_PROCESSED", "CERT_SIGNED_REPLAY_NOT_DEDUPLICATED");
    check(observation.hotelCalls === handlerCalls, "CERT_DUPLICATE_REEXECUTED_HOTEL_HANDLER");
    const after = await db.stripeEventLog.findUniqueOrThrow({ where: { stripeId: candidate.id } });
    assert.deepEqual(clone(after), clone(before), "CERT_DUPLICATE_CHANGED_LEDGER");
    check((await db.hotelBillingContract.findUniqueOrThrow({ where: { id: proof.contract.id } })).version === version, "CERT_DUPLICATE_CHANGED_CONTRACT");
    state.checks.duplicateWebhook = true;
    await persist(); log("signed_duplicate_verified", { eventId: candidate.id });
  };
  const verify = async () => {
    // Prove the webhook path FIRST. No manual reconciliation endpoint is used.
    const proof = await paidWebhookEvidence();
    const { contract, attempt, offer } = await localRows();
    check(attempt.stripeCheckoutSessionId && contract.stripeSubscriptionId && contract.lastInvoiceId && contract.stripeCustomerId,
      "CERT_PROVIDER_GRAPH_INCOMPLETE");
    const session = await stripe.checkout.sessions.retrieve(attempt.stripeCheckoutSessionId);
    const sub = await stripe.subscriptions.retrieve(contract.stripeSubscriptionId);
    const invoice = await stripe.invoices.retrieve(contract.lastInvoiceId, { expand: ["payment_intent"] });
    const lines = await stripe.checkout.sessions.listLineItems(session.id, { limit: 100 });
    assertHotelSessionEvidence(session, contract, offer, attempt); assertHotelLineItems(lines, offer);
    assertHotelSubscriptionEvidence(sub, contract, offer, attempt); assertHotelInvoiceEvidence(invoice, sub, offer);
    check(session.status === "complete" && session.payment_status === "paid" && session.amount_total === 700 &&
      sub.status === "active" && invoice.total === 700 && invoice.amount_paid === 700 && hotelInvoicePaymentConfirmed(invoice),
    "CERT_SETTLED_INITIAL_PAYMENT_MISMATCH");
    check(stripeObjectId(session.subscription) === sub.id && stripeObjectId(sub.latest_invoice) === invoice.id &&
      stripeObjectId(invoice.subscription) === sub.id, "CERT_PROVIDER_GRAPH_MISMATCH");
    const [sessions, subscriptions, invoices] = await Promise.all([
      stripe.checkout.sessions.list({ customer: contract.stripeCustomerId, limit: 100 }),
      stripe.subscriptions.list({ customer: contract.stripeCustomerId, status: "all", limit: 100 }),
      stripe.invoices.list({ customer: contract.stripeCustomerId, limit: 100 }),
    ]);
    check(!sessions.has_more && sessions.data.length === 1 && sessions.data[0]?.id === session.id &&
      !subscriptions.has_more && subscriptions.data.length === 1 && subscriptions.data[0]?.id === sub.id &&
      !invoices.has_more && invoices.data.length === 1 && invoices.data[0]?.id === invoice.id,
    "CERT_DUPLICATE_OR_UNEXPECTED_PROVIDER_OBJECTS");
    await assertInvariants();
    state.checks.providerObjects = true;
    state.evidence = { verifiedAt: new Date().toISOString(), sandboxAccountId: account.id, livemode: false,
      frozenProductCommit: FROZEN_PRODUCT_COMMIT, stripeSdkVersion: (Stripe as unknown as { PACKAGE_VERSION: string }).PACKAGE_VERSION, apiVersion: "2023-10-16",
      configOverride: "harness-only test config for the temporary claimable sandbox and proxy transport",
      productionKeyPrefixGateTested: false, productionCommonClientModuleTested: false,
      fiscalCertification: false, taxMode: "NONE", authenticatedDashboardRoutesTested: false,
      portalBrowserReviewAutomated: false,
      realLegacyStripeSubscriptionTested: false, legacyEvidence: "unchanged local sentinel, including timestamps and entitlements",
      customerId: contract.stripeCustomerId, checkoutSessionId: session.id, subscriptionId: sub.id,
      invoiceId: invoice.id, paymentIntentId: stripeObjectId(invoice.payment_intent),
      offerId: offer.id, offerHash: offer.snapshotHash, acceptedOfferVersion: offer.version,
      currency: "usd", recurringAmountMinor: 600, initialAmountMinor: 700, paidEventIds: proof.eventIds,
      operationalRows: state.baselines.operations, hotelStatus: "PENDING_CONNECTIONS", unrelatedIntegrationCalls: observation.traps.length };
    await persist();
    if (!state.checks.duplicateWebhook) await replaySignedDelivery();
    await retryCheckout();
    await writeEvidence();
    log("payment_verified", { runId: state.runId, contractStatus: "ACTIVE", portalVerified: state.checks.portal });
  };
  const writeEvidence = async () => {
    await writePrivateJson(evidencePath, { ...state.evidence, runId: state.runId, checks: state.checks,
      complete: Object.values(state.checks).every(Boolean), providerCalls: calls,
      unrelatedIntegrationCalls: observation.traps, verifiedEvents: [...observation.verified.values()] });
  };
  const portal = async () => {
    check(state.checks.signedPaidWebhooks && state.checks.providerObjects, "CERT_VERIFY_PAYMENT_BEFORE_PORTAL");
    await paidWebhookEvidence();
    await assertInvariants();
    const result = await createHotelCommercialPortal(db, ownerActor, state.hotelId, { language: "en" }, deps);
    const session = portalSessions.at(-1);
    const { contract } = await localRows();
    check(session && session.url === result.url && session.livemode === false && session.customer === contract.stripeCustomerId &&
      stripeObjectId(session.configuration) === env.portalConfigurationId && !session.on_behalf_of, "CERT_PORTAL_SESSION_MISMATCH");
    state.portal = { sessionId: session.id, url: result.url, createdAt: new Date().toISOString() };
    state.checks.portal = true;
    await assertInvariants(); await persist(); await writeEvidence();
    log("portal_ready", { sessionId: session.id, privateLaunchState: statePath, browserReviewRequired: true });
  };
  const status = async () => {
    const contract = await db.hotelBillingContract.findUniqueOrThrow({ where: { hotelSetupId: state.hotelId } });
    const logs = await db.stripeEventLog.findMany({ where: { stripeId: { in: [...observation.verified.keys()] } },
      select: { stripeId: true, type: true, processedAt: true, error: true } });
    await persist();
    log("status", { runId: state.runId, hotelId: state.hotelId, contractStatus: contract.status,
      reviewReason: contract.reviewReason, events: logs.map(row => ({ id: row.stripeId, type: row.type, processed: Boolean(row.processedAt), failed: Boolean(row.error) })),
      checks: state.checks, unrelatedIntegrationCalls: observation.traps,
      requestsInFlight: observation.requestsInFlight, handlersInFlight: observation.handlersInFlight });
  };
  const diagnostics = async () => {
    const rows = await db.stripeEventLog.findMany({ where: { stripeId: { in: [...observation.verified.keys()] } },
      select: { stripeId: true, type: true, processedAt: true, error: true, updatedAt: true } });
    const events = rows.map(row => {
      const envelope = observation.envelopes.get(row.stripeId);
      let freshReplayAvailable = false;
      if (envelope) { try { assertFreshReplaySignature(envelope.signature); freshReplayAvailable = true; } catch { /* expired */ } }
      const failure = observation.failures.filter(item => item.eventId === row.stripeId).at(-1);
      return { id: row.stripeId, type: row.type, processed: Boolean(row.processedAt), failed: Boolean(row.error),
        updatedAt: row.updatedAt, freshReplayAvailable,
        lastCapturedFailure: failure ?? (row.error ? { code: "UNKNOWN_OLD_MESSAGE_ONLY" } : null) };
    });
    log("diagnostics", { events, observedEventCount: observation.verified.size, ledgerEventCount: rows.length,
      handlersInFlight: observation.handlersInFlight, requestsInFlight: observation.requestsInFlight,
      unrelatedIntegrationCalls: observation.traps, recentProviderCalls: calls.slice(-20) });
  };

  try {
    log("receiver_ready", { endpoint: `${env.appOrigin}/webhooks/stripe`, sandboxAccountId: account.id,
      frozenProductCommit: FROZEN_PRODUCT_COMMIT, resumed, temporaryClaimableCredential: env.temporaryClaimableCredential });
    if (!resumed) {
      await captureCheckout(await createHotelCommercialCheckout(db, ownerActor, state.hotelId, state.checkoutInput, deps));
      await retryCheckout();
    }
    log("checkout_ready", { runId: state.runId, sessionId: state.checkout?.sessionId ?? null,
      privateLaunchState: statePath, commands: ["status", "diagnostics", "retry", "verify", "replay", "portal", "shutdown"] });
    input = createInterface({ input: process.stdin, terminal: false });
    for await (const line of input) {
      const command = line.trim();
      if (!command) continue;
      try {
        if (command === "status") await status();
        else if (command === "diagnostics") await diagnostics();
        else if (command === "retry") await retryCheckout();
        else if (command === "verify") await verify();
        else if (command === "replay") await replaySignedDelivery();
        else if (command === "portal") await portal();
        else if (command === "shutdown") { input.close(); break; }
        else log("unknown_command");
      } catch (error) { await persist(); log("command_failed", { command, ...safeError(error) }); }
    }
  } finally { await shutdown(); }
  } finally { await db.$disconnect(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(() => process.exit(0)).catch(error => { log("certification_failed", safeError(error)); process.exit(1); });
}
