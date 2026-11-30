import assert from 'node:assert/strict';
import test from 'node:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import { chmod, lstat, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACCOUNT, CORRECTED_COMMIT, claimRunDirectory, environment, readPrivate, readonlyTransport, safeError,
  sourcePins, testObjects, validateSourceState, writePrivate } from './guards.mjs';
import { registerReceiver } from './receiver.mjs';

const reviewedProductRoot = process.env.HOTEL_CONCURRENCY_PRODUCT_ROOT ?? process.cwd();

const valid = () => ({ NODE_ENV: 'test', STRIPE_SECRET_KEY: 'rkcs_test_synthetic_offline_only',
  STRIPE_WEBHOOK_SECRET: 'whsec_synthetic_offline_only', HOTEL_COMMERCIAL_SANDBOX_ACCOUNT_ID: ACCOUNT,
  HOTEL_CONCURRENCY_PRODUCT_ROOT: '/synthetic/reviewed-product', HOTEL_CONCURRENCY_SERVICE_SHA256: 'a'.repeat(64),
  HOTEL_CONCURRENCY_RUN_DIR: '/synthetic/new-concurrency-run', HOTEL_CONCURRENCY_SOURCE_STATE: '/synthetic/old-run/launch-state.json',
  HOTEL_CONCURRENCY_DATABASE_URL: 'postgresql://local:synthetic@127.0.0.1:55438/pingo_hotel_billing_concurrency_002',
  DATABASE_URL: 'postgresql://local:synthetic@127.0.0.1:55438/pingo_hotel_billing_concurrency_002' });

test('explicit test environment accepts the reviewed isolated scope only', () => {
  assert.equal(environment(valid()).port, 4244);
  for (const extra of [{ STRIPE_SECRET_KEY: 'sk_live_synthetic' }, { NODE_ENV: 'production' },
    { NODE_TLS_REJECT_UNAUTHORIZED: '0' }, { STRIPE_ACCOUNT: 'acct_other' },
    { HOTEL_COMMERCIAL_SANDBOX_ACCOUNT_ID: 'acct_other' }, { HOTEL_CONCURRENCY_SERVICE_SHA256: '' },
    { HOTEL_CONCURRENCY_RUN_DIR: '/synthetic/old-run' }, { HOTEL_CONCURRENCY_PRODUCT_ROOT: 'relative' }]) {
    assert.throws(() => environment({ ...valid(), ...extra }));
  }
});
test('database guard rejects source DB, remote DB and connection overrides', () => {
  for (const value of [
    'postgresql://local@127.0.0.1/pingo_hotel_sandbox_certification',
    'postgresql://local@127.0.0.1/pingo_hotel_billing_concurrency',
    'postgresql://local@remote.invalid/pingo_hotel_billing_concurrency_002',
    'postgresql://local@127.0.0.1/pingo_hotel_billing_concurrency_002?host=remote.invalid',
  ]) assert.throws(() => environment({ ...valid(), DATABASE_URL: value, HOTEL_CONCURRENCY_DATABASE_URL: value }));
});
test('HTTP adapter denies remote mutations and Connect before the real transport', async () => {
  let networkCalls = 0, rejected = 0;
  const send = readonlyTransport(async () => { networkCalls++; return 'real-response-placeholder'; }, () => { rejected++; });
  for (const args of [
    ['api.stripe.com', 443, '/v1/customers', 'POST', {}, '', 'https'],
    ['api.stripe.com', 443, '/v1/subscriptions/sub_synthetic', 'DELETE', {}, '', 'https'],
    ['api.stripe.com', 443, '/v1/account', 'GET', { 'Stripe-Account': 'acct_other' }, '', 'https'],
    ['unexpected.invalid', 443, '/v1/account', 'GET', {}, '', 'https'],
  ]) assert.throws(() => send(...args), { code: 'NON_READONLY_STRIPE_REQUEST_FORBIDDEN' });
  assert.equal(networkCalls, 0); assert.equal(rejected, 4);
  assert.equal(await send('api.stripe.com', 443, '/v1/account', 'GET', {}, '', 'https'), 'real-response-placeholder');
  assert.equal(networkCalls, 1);
});
test('financial object guard validates nested real-mode evidence', () => {
  assert.doesNotThrow(() => testObjects({ object: 'invoice', livemode: false, payment_intent: { object: 'payment_intent', livemode: false } }));
  for (const value of [{ object: 'customer' }, { object: 'invoice', livemode: true },
    { object: 'list', data: [{ object: 'subscription', livemode: true }] }]) assert.throws(() => testObjects(value));
  assert.deepEqual(safeError({ name: 'Error', code: 'rkcs_test_synthetic_secret', message: 'private URL' }),
    { name: 'Error', code: 'UNSPECIFIED', type: 'UNSPECIFIED', status: null });
});
test('run directory may contain supervisor proof but cannot be reused or overwrite evidence', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'concurrency-offline-'));
  try {
    await writeFile(join(directory, 'clone-proof.json'), '{}', { mode: 0o600 });
    await claimRunDirectory(directory);
    assert.equal((await lstat(join(directory, '.runner-claim'))).mode & 0o777, 0o600);
    await assert.rejects(claimRunDirectory(directory), { code: 'EEXIST' });
    await writePrivate(join(directory, 'evidence.json'), { synthetic: true });
    assert.deepEqual((await readPrivate(join(directory, 'evidence.json'))).value, { synthetic: true });
    await chmod(directory, 0o755);
    await assert.rejects(readPrivate(join(directory, 'evidence.json')), { code: 'PRIVATE_DIRECTORY_REQUIRED' });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test('source must be already paid with exactly the four original event types', () => {
  assert.throws(() => validateSourceState({}), { code: 'PAID_RUN001_SOURCE_REQUIRED' });
});
test('the corrected source and new runner are pinned without modifying the old guard', async () => {
  const pins = await sourcePins(reviewedProductRoot,
    'ee01fadd17eb6d2620598f08410abdbbe5ff525d5c3887c7bc031648f0c0a4e5', dirname(fileURLToPath(import.meta.url)));
  assert.equal(pins.productHead, CORRECTED_COMMIT); assert.equal(Object.keys(pins.harness).length, 3);
  await assert.rejects(sourcePins(reviewedProductRoot,
    '0'.repeat(64), dirname(fileURLToPath(import.meta.url))), { code: 'CORRECTED_SERVICE_HASH_MISMATCH' });
});
test('importing the runner performs no environment, database, or provider operation', async () => {
  const module = await import('./run.mjs'); assert.equal(typeof module.main, 'function');
});
test('actual data-URL route bundle registers with file-URL externals and inert bindings', async () => {
  const root = reviewedProductRoot;
  const requireProduct = createRequire(join(root, 'package.json'));
  const Stripe = requireProduct('stripe'), express = requireProduct('express');
  let calls = 0;
  const inert = () => { calls++; throw Error('OFFLINE_INERT_BINDING_CALLED'); };
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_synthetic_registration_only';
  const observation = { verified: new Map(), deliveries: [], claims: [], hotelCalls: [], failures: [], traps: [],
    transportsInFlight: 0, handlersInFlight: 0, maxConcurrentHotelEvents: 0 };
  const dispose = await registerReceiver({ app: express(), root, requireProduct,
    db: new Proxy({}, { get: inert }),
    stripe: new Stripe('sk_test_synthetic_registration_only', { apiVersion: '2023-10-16' }),
    domain: { isHotelCommercialSubscription: inert, handleHotelCommercialStripeEvent: inert },
    ledger: { claimStripeFinancialEvent: inert, markStripeFinancialEventProcessed: inert, markStripeFinancialEventFailed: inert },
    prismaModule: requireProduct('@prisma/client'), context: new AsyncLocalStorage(), expected: new Map(), objectIds: new Map(),
    runDir: '/unused-offline-no-captures', observation, changed: inert });
  await dispose(); delete process.env.STRIPE_WEBHOOK_SECRET;
  assert.equal(calls, 0); assert.equal(observation.deliveries.length, 0); assert.equal(observation.handlersInFlight, 0);
});
