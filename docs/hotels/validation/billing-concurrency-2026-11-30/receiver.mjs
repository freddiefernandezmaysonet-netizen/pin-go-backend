import { randomUUID } from 'node:crypto';
import { isBuiltin } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { check, safeError, sha256, testObjects, writePrivate } from './guards.mjs';

/** The actual route and ledger execute unchanged. Dependencies are bound to
 * explicitly imported corrected product modules, never to the frozen harness. */
export async function registerReceiver({ app, root, requireProduct, db, stripe, domain, ledger,
  prismaModule, context, expected, objectIds, runDir, observation, changed }) {
  const ts = requireProduct('typescript');
  const { build } = requireProduct('esbuild');
  const captures = new Map(), jobs = new Set(), activeHotelIds = new Map();
  const originalConstruct = stripe.webhooks.constructEvent.bind(stripe.webhooks);
  const failure = (eventId, stage, error) => {
    observation.failures.push({ eventId, stage, at: new Date().toISOString(), ...safeError(error) }); changed();
  };
  stripe.webhooks.constructEvent = (...args) => {
    const event = originalConstruct(...args);
    testObjects(event);
    check(!event.account && expected.get(event.id) === event.type, 'EVENT_NOT_IN_APPROVED_PAID_BURST');
    check(event.data?.object?.id === objectIds.get(event.type), 'SIGNED_OBJECT_OUTSIDE_PAID_FIXTURE');
    check((Buffer.isBuffer(args[0]) || typeof args[0] === 'string') && typeof args[1] === 'string', 'RAW_NATIVE_ENVELOPE_REQUIRED');
    const delivery = context.getStore();
    check(delivery, 'ACTUAL_ROUTE_CONTEXT_REQUIRED');
    delivery.eventId = event.id; delivery.eventType = event.type; delivery.signatureVerified = true;
    const body = Buffer.from(args[0]);
    const capture = writePrivate(join(runDir, `signed-${event.id}.json`), {
      schemaVersion: 1, eventId: event.id, eventType: event.type, capturedAt: new Date().toISOString(),
      bodySha256: sha256(body), bodyBase64: body.toString('base64'), signature: args[1],
    });
    captures.set(event.id, capture); void capture.catch(() => {});
    observation.verified.set(event.id, { id: event.id, type: event.type, at: new Date().toISOString() });
    return event;
  };
  app.use('/webhooks/stripe', (req, res, next) => {
    const delivery = { eventId: null, eventType: null, startedAt: new Date().toISOString(),
      signatureVerified: false, httpStatus: null, outcome: null, finishedAt: null };
    req.concurrencyDelivery = delivery;
    observation.deliveries.push(delivery); observation.transportsInFlight++;
    let settled = false;
    const settle = outcome => {
      if (settled) return;
      settled = true; observation.transportsInFlight--;
      delivery.outcome = outcome; delivery.httpStatus = outcome === 'finished' ? res.statusCode : null;
      delivery.finishedAt = new Date().toISOString(); changed();
    };
    res.once('finish', () => settle('finished'));
    res.once('close', () => settle('connection_closed'));
    next();
  });
  const services = {
    claimStripeFinancialEvent: async (...args) => {
      const event = args[1];
      try {
        const capture = captures.get(event.id); check(capture, 'NATIVE_CAPTURE_REQUIRED_BEFORE_LEDGER'); await capture;
        const result = await ledger.claimStripeFinancialEvent(...args);
        observation.claims.push({ id: event.id, type: event.type, reason: result.reason, shouldProcess: result.shouldProcess });
        return result;
      } catch (error) { failure(event.id, 'ledger_claim', error); throw error; }
    },
    markStripeFinancialEventProcessed: async (...args) => {
      try { return await ledger.markStripeFinancialEventProcessed(...args); }
      catch (error) { failure(args[1], 'ledger_complete', error); throw error; }
    },
    markStripeFinancialEventFailed: async (...args) => {
      failure(args[1], 'ledger_failed', args[2]);
      return ledger.markStripeFinancialEventFailed(...args);
    },
    isHotelCommercialSubscription: domain.isHotelCommercialSubscription,
    handleHotelCommercialStripeEvent: async (...args) => {
      const event = args[1], started = Date.now();
      check(context.getStore()?.eventId === event.id, 'SIGNED_HANDLER_CONTEXT_MISMATCH');
      activeHotelIds.set(event.id, (activeHotelIds.get(event.id) ?? 0) + 1);
      observation.maxConcurrentHotelEvents = Math.max(observation.maxConcurrentHotelEvents, activeHotelIds.size);
      const call = { id: event.id, type: event.type, startedAt: new Date(started).toISOString(), finishedAt: null, success: false };
      observation.hotelCalls.push(call);
      try {
        const result = await domain.handleHotelCommercialStripeEvent(...args);
        check(result.handled, 'PAID_HOTEL_EVENT_FELL_THROUGH'); call.success = true; return result;
      } catch (error) { failure(event.id, 'hotel_handler', error); throw error; }
      finally {
        const count = activeHotelIds.get(event.id) - 1;
        if (count) activeHotelIds.set(event.id, count); else activeHotelIds.delete(event.id);
        call.finishedAt = new Date().toISOString(); call.elapsedMs = Date.now() - started; changed();
      }
    },
  };
  const key = `hotel-concurrency-${randomUUID()}`;
  globalThis[key] = { db, stripe, services, observation, prismaModule };
  const entry = resolve(root, 'src/webhooks/stripe.webhook.ts');
  const source = ts.createSourceFile(entry, await readFile(entry, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const imports = new Map();
  for (const item of source.statements) {
    if (!ts.isImportDeclaration(item) || !ts.isStringLiteral(item.moduleSpecifier) || item.importClause?.isTypeOnly) continue;
    const bindings = item.importClause?.namedBindings;
    imports.set(item.moduleSpecifier.text, { names: bindings && ts.isNamedImports(bindings)
      ? bindings.elements.filter(part => !part.isTypeOnly).map(part => (part.propertyName ?? part.name).text) : [],
      hasDefault: Boolean(item.importClause?.name) });
  }
  const built = await build({ entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'esm', logLevel: 'silent',
    plugins: [{ name: 'corrected-product-native-receiver', setup(builder) {
      builder.onResolve({ filter: /.*/ }, args => {
        if (args.importer !== entry) return undefined;
        if (args.path.startsWith('.') || args.path === '@prisma/client') return { path: args.path, namespace: 'bound-dependency' };
        const external = requireProduct.resolve(args.path);
        // This route is imported from a data: URL; filesystem externals must
        // become file: URLs rather than resolve relative to that data: origin.
        return { path: isBuiltin(external)
          ? (external.startsWith('node:') ? external : `node:${external}`)
          : pathToFileURL(external).href, external: true };
      });
      builder.onLoad({ filter: /.*/, namespace: 'bound-dependency' }, args => {
        const state = `const state=globalThis[${JSON.stringify(key)}];`;
        if (args.path === '@prisma/client') return { contents: `${state}export class PrismaClient{constructor(){return state.db;}}export const DashboardUserRole=state.prismaModule.DashboardUserRole;export const PendingSignupStatus=state.prismaModule.PendingSignupStatus;`, loader: 'js' };
        if (/^\.\.\/billing\/stripe(?:\.js)?$/.test(args.path)) return { contents: `${state}export default state.stripe;`, loader: 'js' };
        const item = imports.get(args.path);
        const invoke = name => `(...args)=>{const fn=state.services[${JSON.stringify(name)}];if(!fn){state.observation.traps.push(${JSON.stringify(name)});throw Error('UNRELATED_INTEGRATION_FORBIDDEN');}return fn(...args);}`;
        return { contents: state + item.names.map(name => `export const ${name}=${invoke(name)};`).join('\n') +
          (item.hasDefault ? `export default ${invoke(`default:${args.path}`)};` : ''), loader: 'js' };
      });
    } }],
  });
  const module = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);
  module.registerStripeWebhook({ post(path, ...callbacks) {
    check(path === '/webhooks/stripe' && callbacks.length >= 1, 'UNEXPECTED_ROUTE');
    const handler = callbacks.pop();
    return app.post(path, ...callbacks, (req, res, next) => {
      observation.handlersInFlight++;
      const work = Promise.resolve().then(() => context.run(req.concurrencyDelivery, () => handler(req, res, next)));
      jobs.add(work);
      void work.catch(next).finally(() => { jobs.delete(work); observation.handlersInFlight--; changed(); });
    });
  } });
  return async () => {
    let timer;
    try {
      await Promise.race([
        (async () => { while (jobs.size) await Promise.allSettled([...jobs]); })(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('HANDLER_DRAIN_TIMEOUT')), 90000); }),
      ]);
      stripe.webhooks.constructEvent = originalConstruct; delete globalThis[key];
    } finally { clearTimeout(timer); }
  };
}
