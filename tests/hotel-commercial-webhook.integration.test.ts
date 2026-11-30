import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { once } from 'node:events';
import express from 'express';
import Stripe from 'stripe';
import ts from 'typescript';
import { build } from 'esbuild';

// Bundle the real route, keeping real HTTP raw-body parsing and Stripe signature
// verification. Provider/domain behavior is separately covered against PostgreSQL.
// Every unrelated integration is replaced by a trap, so no network can escape.
test('hotel financial webhook: signed HTTP dispatch and the legacy sync boundary', async t => {
  const calls: string[] = [];
  const secret = 'whsec_synthetic_hotel_signature_test_only';
  const stripe = new Stripe('sk_test_synthetic_hotel_test_only', { apiVersion: '2023-10-16' });
  let duplicate = false, hotelHandled = true, hotelFails = false;
  const services: Record<string, (...args: any[]) => any> = {
    claimStripeFinancialEvent: async () => { calls.push('claim'); return { tracked: true, shouldProcess: !duplicate, reason: duplicate ? 'DUPLICATE_PROCESSED' : 'NEW' }; },
    markStripeFinancialEventProcessed: async () => { calls.push('processed'); },
    markStripeFinancialEventFailed: async () => { calls.push('failed'); },
    handleHotelCommercialStripeEvent: async () => { calls.push('hotel'); if (hotelFails) throw new Error('Synthetic hotel reconciliation failure'); return { handled: hotelHandled }; },
    isHotelCommercialSubscription: async () => { calls.push('hotel-subscription-guard'); return true; },
    'default:../billing/stripe/stripe.tuya.entitlement': async () => { calls.push('tuya'); },
  };
  stripe.subscriptions.retrieve = (async () => { calls.push('retrieve-subscription'); return { id: 'sub_synthetic_hotel', metadata: { flow: 'hotel_commercial_v1' } }; }) as any;
  const db = new Proxy({}, { get: (_target, name) => {
    throw new Error(`Unexpected database access in signed dispatch test: ${String(name)}`);
  } });
  const key = `hotel-commercial-webhook-fixture-${Date.now()}`;
  const globals = globalThis as unknown as Record<string, unknown>;
  globals[key] = { stripe, db, services };
  const previousSecret = process.env.STRIPE_WEBHOOK_SECRET;
  process.env.STRIPE_WEBHOOK_SECRET = secret;
  t.after(() => { delete globals[key]; if (previousSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET; else process.env.STRIPE_WEBHOOK_SECRET = previousSecret; });

  const entry = resolve('src/webhooks/stripe.webhook.ts');
  const source = ts.createSourceFile(entry, await readFile(entry, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const imports = new Map<string, { names: string[]; hasDefault: boolean }>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || statement.importClause?.isTypeOnly) continue;
    const path = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    const bindings = clause?.namedBindings;
    const names = bindings && ts.isNamedImports(bindings) ? bindings.elements.filter(part => !part.isTypeOnly).map(part => (part.propertyName ?? part.name).text) : [];
    imports.set(path, { names, hasDefault: Boolean(clause?.name) });
  }
  const bundle = await build({
    entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'esm', logLevel: 'silent',
    plugins: [{ name: 'isolated-financial-route', setup(builder) {
      builder.onResolve({ filter: /.*/ }, args => {
        if (args.importer !== entry) return undefined;
        if (args.path.startsWith('.') || args.path === '@prisma/client') return { path: args.path, namespace: 'financial-fixture' };
        return { path: import.meta.resolve(args.path), external: true };
      });
      builder.onLoad({ filter: /.*/, namespace: 'financial-fixture' }, args => {
        const state = `const state=globalThis[${JSON.stringify(key)}];`;
        if (args.path === '@prisma/client') return { contents: `${state}export class PrismaClient { constructor(){return state.db;} } export const DashboardUserRole={ORG_ADMIN:'ORG_ADMIN'};export const PendingSignupStatus={COMPLETED:'COMPLETED'};`, loader: 'js' };
        if (/^\.\.\/billing\/stripe(?:\.js)?$/.test(args.path)) return { contents: `${state}export default state.stripe;`, loader: 'js' };
        const item = imports.get(args.path)!;
        const invoke = (name: string) => `(...args)=>{const handler=state.services[${JSON.stringify(name)}];if(!handler)throw Error('Unexpected integration call: '+${JSON.stringify(name)});return handler(...args);}`;
        return { contents: state + item.names.map(name => `export const ${name}=${invoke(name)};`).join('\n') + (item.hasDefault ? `export default ${invoke(`default:${args.path}`)};` : ''), loader: 'js' };
      });
    } }],
  });
  const module = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0]!.text).toString('base64')}`);
  const app = express();
  module.registerStripeWebhook(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise<void>((ok, fail) => server.close(error => error ? fail(error) : ok())); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/webhooks/stripe`;
  async function request(type = 'checkout.session.completed', signature: 'valid' | 'invalid' | 'missing' = 'valid') {
    calls.length = 0;
    const payload = JSON.stringify({ id: 'evt_synthetic_hotel', object: 'event', api_version: '2023-10-16', type,
      created: Math.floor(Date.now() / 1000), livemode: false,
      data: { object: { id: 'sub_synthetic_hotel', object: 'subscription', metadata: { flow: 'hotel_commercial_v1' } } } });
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (signature !== 'missing') headers['stripe-signature'] = stripe.webhooks.generateTestHeaderString({ payload, secret: signature === 'valid' ? secret : 'whsec_wrong_synthetic_secret' });
    return fetch(url, { method: 'POST', headers, body: payload });
  }
  await t.test('missing and invalid signatures never claim or execute a financial handler', async () => {
    for (const signature of ['missing', 'invalid'] as const) { const response = await request('checkout.session.completed', signature); assert.equal(response.status, 400); await response.text(); assert.deepEqual(calls, []); }
  });
  await t.test('a signed hotel event is handled before Tuya and generic subscription handlers', async () => {
    const response = await request(); assert.equal(response.status, 200); await response.json(); assert.deepEqual(calls, ['claim', 'hotel', 'processed']);
  });
  await t.test('a duplicate event is acknowledged without running the hotel handler', async () => {
    duplicate = true;
    const response = await request(); assert.equal(response.status, 200); assert.equal((await response.json() as { duplicate?: boolean }).duplicate, true); assert.deepEqual(calls, ['claim']); duplicate = false;
  });
  await t.test('hotel reconciliation failure is retryable and cannot fall through to legacy billing', async () => {
    hotelFails = true;
    const response = await request(); assert.equal(response.status, 500); await response.json(); assert.deepEqual(calls, ['claim', 'hotel', 'failed']); hotelFails = false;
  });
  await t.test('unrelated events preserve their existing handler path', async () => {
    hotelHandled = false;
    const response = await request('payout.created'); assert.equal(response.status, 200); await response.json(); assert.deepEqual(calls, ['claim', 'hotel', 'tuya', 'processed']);
  });
  await t.test('the second subscription guard prevents all legacy database access', async () => {
    const response = await request('customer.subscription.updated'); assert.equal(response.status, 200); await response.json();
    assert.deepEqual(calls, ['claim', 'hotel', 'tuya', 'retrieve-subscription', 'hotel-subscription-guard', 'processed']);
  });
});
