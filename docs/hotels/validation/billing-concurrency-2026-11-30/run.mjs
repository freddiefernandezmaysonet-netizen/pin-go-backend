import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { ACCOUNT, DATABASE, check, claimRunDirectory, environment, json,
  readPrivate, readonlyTransport, safeError, sha256, sourcePins, testObjects, validateSourceState, writePrivate } from './guards.mjs';
import { registerReceiver } from './receiver.mjs';

const log = (event, fields = {}) => process.stdout.write(JSON.stringify({ event, ...fields }) + '\n');
const OPERATIONAL_MODELS = ['Property', 'Lock', 'Reservation', 'AccessGrant', 'NfcCard', 'NfcAssignment', 'PmsConnection',
  'OtaChannelConnection', 'OtaConnectionSession', 'DistributionProperty', 'OrganizationInvitation', 'PendingSignup',
  'TTLockAuth', 'PropertyDevice', 'MobileAccessCredential', 'MessageLog'];
async function counts(db) {
  return Object.fromEntries(await Promise.all(OPERATIONAL_MODELS.map(async name => {
    const model = db[name[0].toLowerCase() + name.slice(1)]; check(model?.count, 'OPERATIONAL_MODEL_MISSING');
    return [name, await model.count()];
  })));
}

export async function main() {
  const config = environment(process.env), directory = dirname(fileURLToPath(import.meta.url));
  const pins = await sourcePins(config.productRoot, config.expectedService, directory);
  const source = await readPrivate(config.sourceState), state = source.value;
  validateSourceState(state);
  await claimRunDirectory(config.runDir);
  const cloneProof = await readPrivate(join(config.runDir, 'clone-proof.json'));
  const requireProduct = createRequire(join(config.productRoot, 'package.json'));
  const prismaModule = requireProduct('@prisma/client'), Stripe = requireProduct('stripe');
  const express = requireProduct('express'), ProxyAgent = requireProduct('https-proxy-agent');
  const load = name => import(pathToFileURL(join(config.productRoot, 'src/services', name)).href);
  const [domain, ledger, hotel, commercial, provider] = await Promise.all([
    load('hotel-commercial-stripe.service.ts'), load('stripe-financial-event-ledger.service.ts'),
    load('hotel-setup.service.ts'), load('hotel-commercial.service.ts'), load('hotel-commercial-stripe.provider.ts'),
  ]);
  const observation = { verified: new Map(), deliveries: [], claims: [], hotelCalls: [], failures: [], traps: [],
    transportsInFlight: 0, handlersInFlight: 0, maxConcurrentHotelEvents: 0, maxConcurrentSubscriptionReads: 0,
    forbiddenRemoteRequests: 0, providerCalls: [] };
  const context = new AsyncLocalStorage(), activeReads = new Map();
  const agent = config.proxy ? ProxyAgent(config.proxy) : undefined;
  const transport = Stripe.createNodeHttpClient(agent);
  transport.makeRequest = readonlyTransport(transport.makeRequest.bind(transport), () => { observation.forbiddenRemoteRequests++; });
  const stripe = new Stripe(config.key, { apiVersion: '2023-10-16', httpClient: transport,
    host: 'api.stripe.com', protocol: 'https', timeout: 15000, maxNetworkRetries: 0 });
  // Real provider calls, with unchanged returned values. The transport above
  // prohibits every remote write, including unexpected SDK mutation methods.
  for (const path of ['accounts.retrieve', 'customers.retrieve', 'checkout.sessions.retrieve', 'checkout.sessions.list',
    'checkout.sessions.listLineItems', 'subscriptions.retrieve', 'subscriptions.list', 'invoices.retrieve', 'invoices.list', 'charges.retrieve']) {
    const parts = path.split('.'), method = parts.pop(); let target = stripe;
    for (const part of parts) target = target[part];
    const original = target[method].bind(target);
    target[method] = async (...args) => {
      const eventId = context.getStore()?.eventId ?? null, start = Date.now();
      const call = { operation: path, eventId, startedAt: new Date(start).toISOString(), succeeded: false };
      observation.providerCalls.push(call);
      if (path === 'subscriptions.retrieve' && eventId) {
        activeReads.set(eventId, (activeReads.get(eventId) ?? 0) + 1);
        observation.maxConcurrentSubscriptionReads = Math.max(observation.maxConcurrentSubscriptionReads, activeReads.size);
      }
      try {
        const value = await original(...args); testObjects(value); call.succeeded = true;
        if (typeof value.lastResponse?.requestId === 'string') call.requestId = value.lastResponse.requestId;
        return value;
      } catch (error) { call.error = safeError(error); throw error; }
      finally {
        call.elapsedMs = Date.now() - start;
        if (path === 'subscriptions.retrieve' && eventId) {
          const remaining = activeReads.get(eventId) - 1;
          if (remaining) activeReads.set(eventId, remaining); else activeReads.delete(eventId);
        }
      }
    };
  }
  const db = new prismaModule.PrismaClient({ datasources: { db: { url: config.databaseUrl } } });
  let server, dispose, input, closing, watchdog, writes = Promise.resolve(), complete = false;
  const expected = new Map(state.verifiedEvents.map(row => [row.id, row.type]));
  const evidencePath = join(config.runDir, 'concurrency-evidence.json');
  let baselineContract, baselineAttempt, providerBefore, finalProvider;
  const evidence = () => ({ schemaVersion: 1, classification: 'native_direct_signed_concurrent_redelivery', complete,
    scope: 'Four already-paid native events; corrected reconciliation only. Not a new full-version certification.',
    sourcePins: pins, sourceRunId: state.runId, sourceStateSha256: source.hash, accountId: ACCOUNT, livemode: false,
    database: DATABASE, fixtureLedger: 'fresh clone only; source ledger untouched; supervisor copied then cleared clone ledger',
    supervisorCloneProofSha256: cloneProof.hash,
    sourceDatabasePreservation: 'Supervisor owns and records before/after all-table fingerprints; this runner never opens source DB.',
    transport: { sdk: Stripe.PACKAGE_VERSION, apiVersion: '2023-10-16', timeoutMs: 15000, maxNetworkRetries: 0, allRemoteWritesForbidden: true },
    productionKeyPrefixGateTested: false, productionCommonClientTested: false, newCheckoutCreated: false,
    newPaymentCreated: false, fiscalCertification: false, portalRetested: false, dashboardRoutesRetested: false,
    expectedEvents: state.verifiedEvents.map(({ id, type }) => ({ id, type })),
    observedEvents: [...observation.verified.values()], deliveries: observation.deliveries, ledgerClaims: observation.claims,
    hotelCalls: observation.hotelCalls, failures: observation.failures, unrelatedCalls: observation.traps,
    maxConcurrentHotelEvents: observation.maxConcurrentHotelEvents, maxConcurrentSubscriptionReads: observation.maxConcurrentSubscriptionReads,
    handlersInFlight: observation.handlersInFlight, transportsInFlight: observation.transportsInFlight,
    forbiddenRemoteRequests: observation.forbiddenRemoteRequests, providerCalls: observation.providerCalls,
    baselineContractVersion: baselineContract?.version, providerBefore, providerAfter: finalProvider,
    recordedAt: new Date().toISOString(),
  });
  const persist = () => { const snapshot = json(evidence()); writes = writes.then(() => writePrivate(evidencePath, snapshot)); return writes; };
  const shutdown = () => {
    closing ??= (async () => {
      clearTimeout(watchdog); input?.close(); process.stdin.pause();
      if (server) await new Promise((ok, fail) => server.close(error => error ? fail(error) : ok()));
      if (dispose) await dispose();
      await persist(); agent?.destroy(); await db.$disconnect();
      log('stopped', { complete, evidencePath });
    })();
    return closing;
  };
  // Avoid leaking provider payloads/URLs from the unchanged route's console.
  const consoleMethods = { log: console.log, warn: console.warn, error: console.error };
  for (const level of Object.keys(consoleMethods)) console[level] = (...args) =>
    log('product_console', { level, errors: args.filter(value => value instanceof Error).map(safeError) });
  try {
    const actualDb = await db.$queryRawUnsafe('SELECT current_database() AS name');
    check(actualDb[0]?.name === DATABASE && await db.stripeEventLog.count() === 0, 'BRAND_NEW_EMPTY_LEDGER_CLONE_REQUIRED');
    check(await db.organization.count() === 1 && await db.hotelBillingContract.count() === 1 &&
      await db.hotelCheckoutAttempt.count() === 1, 'EXACT_SOURCE_FIXTURE_REQUIRED');
    baselineContract = json(await db.hotelBillingContract.findUniqueOrThrow({ where: { hotelSetupId: state.hotelId } }));
    baselineAttempt = json(await db.hotelCheckoutAttempt.findUniqueOrThrow({ where: { id: state.checkout.attemptId } }));
    check(baselineContract.organizationId === state.organizationId && baselineContract.acceptedOfferId === state.offerId &&
      baselineContract.status === 'ACTIVE' && baselineContract.livemode === false && !baselineContract.reviewReason &&
      baselineContract.stripeSubscriptionId === state.evidence.subscriptionId && baselineContract.lastInvoiceId === state.evidence.invoiceId &&
      baselineContract.stripeCustomerId === state.evidence.customerId && baselineAttempt.status === 'COMPLETED' &&
      baselineAttempt.stripeCheckoutSessionId === state.checkout.sessionId && baselineAttempt.contractId === baselineContract.id,
    'COPIED_PAID_GRAPH_MISMATCH');
    const invariantCheck = async () => {
      assert.deepEqual(json(await db.subscription.findUniqueOrThrow({ where: { organizationId: state.organizationId } })), state.baselines.legacy, 'LEGACY_CHANGED');
      assert.deepEqual(json(await hotel.getHotelSetup(db, { id: state.adminId, role: 'PLATFORM_ADMIN' }, state.hotelId)), state.baselines.hotel, 'HOTEL_CHANGED');
      assert.deepEqual(await counts(db), state.baselines.operations, 'OPERATIONS_CHANGED');
      const offer = await db.hotelCommercialOffer.findUniqueOrThrow({ where: { id: state.offerId } });
      assert.deepEqual(json(offer), state.baselines.acceptedOffer, 'OFFER_CHANGED');
      check(commercial.hotelCommercialSnapshotHash(offer) === state.checkoutInput.snapshotHash, 'OFFER_HASH_CHANGED');
      assert.deepEqual(json(await db.hotelBillingContract.findUniqueOrThrow({ where: { id: baselineContract.id } })), baselineContract, 'IDENTICAL_BILLING_PROJECTION_CHURNED');
      assert.deepEqual(json(await db.hotelCheckoutAttempt.findUniqueOrThrow({ where: { id: baselineAttempt.id } })), baselineAttempt, 'IDENTICAL_CHECKOUT_STATE_CHURNED');
      check((await readPrivate(config.sourceState)).hash === source.hash, 'SOURCE_RUN_EVIDENCE_CHANGED');
      check(observation.traps.length === 0 && observation.forbiddenRemoteRequests === 0, 'UNRELATED_OR_REMOTE_WRITE_ATTEMPT');
      return offer;
    };
    const providerGraph = async () => {
      const offer = await db.hotelCommercialOffer.findUniqueOrThrow({ where: { id: state.offerId } });
      const contract = await db.hotelBillingContract.findUniqueOrThrow({ where: { id: baselineContract.id } });
      const attempt = await db.hotelCheckoutAttempt.findUniqueOrThrow({ where: { id: baselineAttempt.id } });
      const [session, sub, invoice, lineItems, sessions, subs, invoices] = await Promise.all([
        stripe.checkout.sessions.retrieve(attempt.stripeCheckoutSessionId),
        stripe.subscriptions.retrieve(contract.stripeSubscriptionId),
        stripe.invoices.retrieve(contract.lastInvoiceId, { expand: ['payment_intent'] }),
        stripe.checkout.sessions.listLineItems(attempt.stripeCheckoutSessionId, { limit: 100 }),
        stripe.checkout.sessions.list({ customer: contract.stripeCustomerId, limit: 100 }),
        stripe.subscriptions.list({ customer: contract.stripeCustomerId, status: 'all', limit: 100 }),
        stripe.invoices.list({ customer: contract.stripeCustomerId, limit: 100 }),
      ]);
      provider.assertHotelSessionEvidence(session, contract, offer, attempt); provider.assertHotelLineItems(lineItems, offer);
      provider.assertHotelSubscriptionEvidence(sub, contract, offer, attempt); provider.assertHotelInvoiceEvidence(invoice, sub, offer);
      check(session.status === 'complete' && session.payment_status === 'paid' && session.amount_total === 700 &&
        sub.status === 'active' && invoice.amount_paid === 700 && invoice.total === 700 && provider.hotelInvoicePaymentConfirmed(invoice) &&
        provider.stripeObjectId(session.subscription) === sub.id && provider.stripeObjectId(sub.latest_invoice) === invoice.id,
      'SETTLED_SOURCE_PAYMENT_CHANGED');
      check(!sessions.has_more && sessions.data.length === 1 && sessions.data[0]?.id === session.id &&
        !subs.has_more && subs.data.length === 1 && subs.data[0]?.id === sub.id &&
        !invoices.has_more && invoices.data.length === 1 && invoices.data[0]?.id === invoice.id, 'REMOTE_OBJECT_UNIQUENESS_CHANGED');
      return { customerId: contract.stripeCustomerId, sessionId: session.id, subscriptionId: sub.id, invoiceId: invoice.id,
        paymentIntentId: provider.stripeObjectId(invoice.payment_intent), initialAmountMinor: invoice.amount_paid,
        recurringAmountMinor: sub.items.data[0]?.price.unit_amount, sessionCount: sessions.data.length,
        subscriptionCount: subs.data.length, invoiceCount: invoices.data.length };
    };
    await invariantCheck();
    const account = await stripe.accounts.retrieve(); check(account.id === ACCOUNT, 'SANDBOX_ACCOUNT_MISMATCH');
    providerBefore = await providerGraph();
    const objectIds = new Map([['checkout.session.completed', baselineAttempt.stripeCheckoutSessionId],
      ['invoice.paid', baselineContract.lastInvoiceId], ['customer.subscription.created', baselineContract.stripeSubscriptionId],
      ['customer.subscription.updated', baselineContract.stripeSubscriptionId]]);
    const app = express();
    dispose = await registerReceiver({ app, root: config.productRoot, requireProduct, db, stripe, domain, ledger, prismaModule,
      context, expected, objectIds, runDir: config.runDir, observation,
      changed: () => { void persist().catch(error => log('evidence_write_failed', safeError(error))); } });
    server = app.listen(config.port, '127.0.0.1'); await once(server, 'listening');
    await persist();
    const status = async () => {
      const rows = await db.stripeEventLog.findMany({ select: { stripeId: true, type: true, processedAt: true, error: true } });
      log('status', { ledger: rows.map(row => ({ id: row.stripeId, type: row.type, processed: Boolean(row.processedAt), failed: Boolean(row.error) })),
        handlersInFlight: observation.handlersInFlight, transportsInFlight: observation.transportsInFlight,
        maxConcurrentHotelEvents: observation.maxConcurrentHotelEvents, maxConcurrentSubscriptionReads: observation.maxConcurrentSubscriptionReads,
        deliveries: observation.deliveries, failures: observation.failures, complete });
    };
    const verify = async () => {
      complete = false;
      check(observation.handlersInFlight === 0 && observation.transportsInFlight === 0, 'NATIVE_HANDLERS_STILL_RUNNING');
      const rows = await db.stripeEventLog.findMany();
      check(rows.length === 4 && observation.verified.size === 4 && rows.every(row => expected.get(row.stripeId) === row.type &&
        row.livemode === false && row.processedAt && !row.error), 'FOUR_DISTINCT_PROCESSED_LEDGERS_REQUIRED');
      check(observation.claims.filter(row => row.reason === 'NEW' && row.shouldProcess).length === 4 &&
        observation.hotelCalls.length === 4 && observation.hotelCalls.every(row => row.success) &&
        observation.failures.length === 0, 'BURST_DID_NOT_FINISH_CLEANLY');
      check(observation.maxConcurrentHotelEvents === 4, 'FOUR_EVENT_NATIVE_OVERLAP_NOT_PROVEN');
      check(observation.deliveries.length >= 4 && observation.deliveries.every(row => row.signatureVerified &&
        expected.has(row.eventId) && row.outcome === 'finished' && row.httpStatus === 200), 'NATIVE_HTTP_COMPLETION_NOT_PROVEN');
      await invariantCheck(); finalProvider = await providerGraph(); assert.deepEqual(finalProvider, providerBefore, 'PROVIDER_GRAPH_CHANGED');
      const finalPins = await sourcePins(config.productRoot, config.expectedService, directory);
      assert.deepEqual(finalPins, pins, 'SOURCE_CHANGED_DURING_BURST');
      complete = true; await persist(); log('concurrent_redelivery_verified', { processedDistinctEvents: 4,
        maxConcurrentHotelEvents: observation.maxConcurrentHotelEvents, maxConcurrentSubscriptionReads: observation.maxConcurrentSubscriptionReads,
        newRemoteFinancialObjects: 0, unchangedContractVersion: baselineContract.version, evidencePath });
    };
    const stopSignal = () => { void shutdown().then(() => process.exit(complete ? 0 : 2)).catch(error => {
      log('shutdown_failed', safeError(error)); agent?.destroy(); process.exit(1);
    }); };
    process.once('SIGTERM', stopSignal); process.once('SIGINT', stopSignal);
    watchdog = setTimeout(() => { log('bounded_run_deadline'); stopSignal(); }, 300000);
    log('native_receiver_ready', { endpoint: `http://127.0.0.1:${config.port}/webhooks/stripe`, accountId: ACCOUNT,
      coreCommit: pins.productHead, serviceSha256: pins.serviceSha256, harnessSha256: pins.harnessSha256,
      eventIds: [...expected.keys()], commands: ['status', 'verify', 'shutdown'], deadlineSeconds: 300 });
    input = createInterface({ input: process.stdin, terminal: false });
    for await (const raw of input) {
      const command = raw.trim(); if (!command) continue;
      try {
        if (command === 'status') await status();
        else if (command === 'verify') await verify();
        else if (command === 'shutdown') { input.close(); break; }
        else log('unknown_command');
      } catch (error) { complete = false; await persist(); log('command_failed', { command: ['status', 'verify', 'shutdown'].includes(command) ? command : 'unknown', ...safeError(error) }); }
    }
    await shutdown(); return complete;
  } finally {
    clearTimeout(watchdog);
    for (const [level, original] of Object.entries(consoleMethods)) console[level] = original;
    if (!closing) {
      if (server) await new Promise(ok => server.close(ok));
      if (dispose) await dispose();
      await persist(); agent?.destroy(); await db.$disconnect();
    }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(complete => process.exit(complete ? 0 : 2)).catch(error => { log('concurrency_validation_failed', safeError(error)); process.exit(1); });
}
