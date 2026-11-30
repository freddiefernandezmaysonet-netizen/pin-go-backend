import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Express } from "express";
import type { PrismaClient } from "@prisma/client";
import { DashboardUserRole, PendingSignupStatus } from "@prisma/client";
import type Stripe from "stripe";
import ts from "typescript";
import { build } from "esbuild";
import { handleHotelCommercialStripeEvent, isHotelCommercialSubscription } from "../../src/services/hotel-commercial-stripe.service.js";
import { claimStripeFinancialEvent, markStripeFinancialEventFailed, markStripeFinancialEventProcessed } from "../../src/services/stripe-financial-event-ledger.service.js";
import { assertTestObjects, check, FORWARDED_EVENTS, safeError } from "./guards.js";

export type ReceivedEvent = { id: string; type: string; receivedAt: string };
export type CapturedEnvelope = { body: Buffer; signature: string; receivedAt: number };
export type EventFailure = { eventId: string; eventType: string; stage: string; at: string;
  error: ReturnType<typeof safeError>; httpStatus: number | null };
export type ReceiverObservation = {
  verified: Map<string, ReceivedEvent>;
  envelopes: Map<string, CapturedEnvelope>;
  failures: EventFailure[];
  hotelCalls: number;
  traps: string[];
  requestsInFlight: number;
  handlersInFlight: number;
};

/** Bundle the exact frozen route. Only the direct dependency bindings differ:
 * real Prisma/Stripe/hotel/ledger, and failing traps for unrelated integrations.
 * No signature, payload, ledger outcome or provider response is simulated. */
export async function registerCertificationReceiver(input: {
  app: Express; root: string; db: PrismaClient; stripe: Stripe;
  observation: ReceiverObservation; onDeliveryFinished: () => void;
  persistVerifiedEnvelope: (event: ReceivedEvent, envelope: CapturedEnvelope) => Promise<void>;
}) {
  const { app, root, db, stripe, observation } = input;
  const captures = new Map<string, Promise<void>>();
  const handlers = new Set<Promise<unknown>>();
  const recordFailure = (eventId: string, eventType: string, stage: string, error: unknown) => {
    const status = (error as { status?: unknown } | null)?.status;
    observation.failures.push({ eventId, eventType, stage, at: new Date().toISOString(), error: safeError(error),
      httpStatus: typeof status === "number" && Number.isInteger(status) ? status : null });
    input.onDeliveryFinished();
  };
  const originalConstruct = stripe.webhooks.constructEvent.bind(stripe.webhooks);
  stripe.webhooks.constructEvent = ((...args: Parameters<typeof originalConstruct>) => {
    const event = originalConstruct(...args);
    assertTestObjects(event);
    check(!event.account, "CERT_CONNECTED_ACCOUNT_EVENT_FORBIDDEN");
    check((FORWARDED_EVENTS as readonly string[]).includes(event.type), "CERT_EVENT_OUTSIDE_LISTENER_SCOPE");
    check((Buffer.isBuffer(args[0]) || typeof args[0] === "string") && typeof args[1] === "string", "CERT_SIGNED_ENVELOPE_NOT_CAPTURED");
    const received = { id: event.id, type: event.type, receivedAt: new Date().toISOString() };
    const envelope = { body: Buffer.from(args[0]), signature: args[1], receivedAt: Date.now() };
    observation.verified.set(event.id, received);
    observation.envelopes.set(event.id, envelope);
    // constructEvent remains synchronous. The real ledger claim waits for this
    // private durable write before it can execute any application mutation.
    const captured = input.persistVerifiedEnvelope(received, envelope);
    captures.set(event.id, captured);
    void captured.catch(() => {}); // The claim wrapper observes/rethrows failure.
    return event;
  }) as typeof stripe.webhooks.constructEvent;

  app.use("/webhooks/stripe", (req, res, next) => {
    observation.requestsInFlight++;
    let settled = false;
    const settleTransport = () => {
      if (settled) return;
      settled = true;
      observation.requestsInFlight--;
      input.onDeliveryFinished();
    };
    res.once("finish", settleTransport);
    res.once("close", settleTransport);
    next();
  });

  const services: Record<string, (...args: any[]) => any> = {
    claimStripeFinancialEvent: async (...args: Parameters<typeof claimStripeFinancialEvent>) => {
      const event = args[1];
      try {
        const capture = captures.get(event.id);
        check(capture, "CERT_SIGNATURE_CAPTURE_REQUIRED");
        await capture; return await claimStripeFinancialEvent(...args);
      }
      catch (error) { recordFailure(event.id, event.type, "ledger_claim", error); throw error; }
    },
    markStripeFinancialEventFailed: async (...args: Parameters<typeof markStripeFinancialEventFailed>) => {
      recordFailure(args[1], observation.verified.get(args[1])?.type ?? "unknown", "ledger_failed", args[2]);
      return markStripeFinancialEventFailed(...args);
    },
    markStripeFinancialEventProcessed,
    isHotelCommercialSubscription,
    handleHotelCommercialStripeEvent: async (...args: Parameters<typeof handleHotelCommercialStripeEvent>) => {
      observation.hotelCalls++;
      try { return await handleHotelCommercialStripeEvent(...args); }
      catch (error) { recordFailure(args[1].id, args[1].type, "hotel_handler", error); throw error; }
    },
  };
  const key = `hotel-sandbox-receiver-${randomUUID()}`;
  const globals = globalThis as unknown as Record<string, unknown>;
  globals[key] = { db, stripe, services, observation, DashboardUserRole, PendingSignupStatus };
  const entry = resolve(root, "src/webhooks/stripe.webhook.ts");
  const source = ts.createSourceFile(entry, await readFile(entry, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const imports = new Map<string, { names: string[]; hasDefault: boolean }>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || statement.importClause?.isTypeOnly) continue;
    const bindings = statement.importClause?.namedBindings;
    imports.set(statement.moduleSpecifier.text, {
      names: bindings && ts.isNamedImports(bindings) ? bindings.elements.filter(item => !item.isTypeOnly).map(item => (item.propertyName ?? item.name).text) : [],
      hasDefault: Boolean(statement.importClause?.name),
    });
  }
  const bundle = await build({ entryPoints: [entry], bundle: true, write: false, platform: "node", format: "esm", logLevel: "silent",
    plugins: [{ name: "frozen-hotel-sandbox-receiver", setup(builder) {
      builder.onResolve({ filter: /.*/ }, args => {
        if (args.importer !== entry) return undefined;
        if (args.path.startsWith(".") || args.path === "@prisma/client") return { path: args.path, namespace: "certification-dependency" };
        return { path: import.meta.resolve(args.path), external: true };
      });
      builder.onLoad({ filter: /.*/, namespace: "certification-dependency" }, args => {
        const state = `const state=globalThis[${JSON.stringify(key)}];`;
        if (args.path === "@prisma/client") return { contents: `${state}export class PrismaClient{constructor(){return state.db;}}export const DashboardUserRole=state.DashboardUserRole;export const PendingSignupStatus=state.PendingSignupStatus;`, loader: "js" };
        if (/^\.\.\/billing\/stripe(?:\.js)?$/.test(args.path)) return { contents: `${state}export default state.stripe;`, loader: "js" };
        const item = imports.get(args.path)!;
        const invoke = (name: string) => `(...args)=>{const fn=state.services[${JSON.stringify(name)}];if(!fn){state.observation.traps.push(${JSON.stringify(name)});throw Error('CERT_UNRELATED_INTEGRATION_CALLED');}return fn(...args);}`;
        return { contents: state + item.names.map(name => `export const ${name}=${invoke(name)};`).join("\n") +
          (item.hasDefault ? `export default ${invoke(`default:${args.path}`)};` : ""), loader: "js" };
      });
    } }],
  });
  const module = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0]!.text).toString("base64")}`);
  // Observe the actual final async handler promise. Socket closure is not
  // evidence that its provider calls or ledger writes have completed.
  const registrationApp = { post(path: string, ...callbacks: any[]) {
    check(path === "/webhooks/stripe" && callbacks.length >= 1, "CERT_UNEXPECTED_WEBHOOK_REGISTRATION");
    const handler = callbacks.pop();
    return app.post(path, ...callbacks, (req, res, next) => {
      observation.handlersInFlight++;
      const work = Promise.resolve().then(() => handler(req, res, next));
      handlers.add(work);
      void work.catch(next).finally(() => {
        handlers.delete(work); observation.handlersInFlight--; input.onDeliveryFinished();
      });
    });
  } };
  module.registerStripeWebhook(registrationApp);
  return async () => {
    while (handlers.size) await Promise.allSettled([...handlers]);
    stripe.webhooks.constructEvent = originalConstruct; delete globals[key];
  };
}
