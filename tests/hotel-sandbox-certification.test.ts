import assert from "node:assert/strict";
import test from "node:test";
import { chmod, lstat, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import express from "express";
import Stripe from "stripe";
import type { PrismaClient } from "@prisma/client";
import { registerCertificationReceiver, type ReceiverObservation } from "../scripts/hotel-sandbox-certification/receiver.js";
import { persistVerifiedEnvelope, restoreFreshEnvelopes } from "../scripts/hotel-sandbox-certification/envelopes.js";
import { assertFreshReplaySignature, assertFrozenProduct, assertTestObjects, CertificationError, ensurePrivateDirectory, FROZEN_PRODUCT_COMMIT,
  readPrivateJson, safeError, validateSandboxEnvironment, writePrivateJson } from "../scripts/hotel-sandbox-certification/guards.js";

// These are literal synthetic inputs. No process credential, provider or DB is read.
const valid = (): NodeJS.ProcessEnv => ({
  NODE_ENV: "test", STRIPE_SECRET_KEY: "rkcs_test_synthetic_guard_only",
  STRIPE_WEBHOOK_SECRET: "whsec_synthetic_guard_only",
  HOTEL_COMMERCIAL_SANDBOX_ACCOUNT_ID: "acct_syntheticGuardOnly",
  HOTEL_COMMERCIAL_SANDBOX_DATABASE_URL: "postgresql://synthetic:local@127.0.0.1:55438/pingo_hotel_sandbox_certification",
  DATABASE_URL: "postgresql://synthetic:local@127.0.0.1:55438/pingo_hotel_sandbox_certification",
  HOTEL_COMMERCIAL_SANDBOX_RUN_DIR: "/tmp/synthetic-hotel-certification",
  HOTEL_COMMERCIAL_PORTAL_CONFIGURATION_ID: "bpc_syntheticGuardOnly",
});

test("sandbox guard accepts only explicit test credentials and local certification scope", () => {
  const result = validateSandboxEnvironment(valid());
  assert.equal(result.temporaryClaimableCredential, true);
  assert.equal(result.appOrigin, "http://127.0.0.1:4243");
  for (const key of ["sk_test_synthetic", "rk_test_synthetic"]) {
    assert.equal(validateSandboxEnvironment({ ...valid(), STRIPE_SECRET_KEY: key }).temporaryClaimableCredential, false);
  }
  for (const key of ["sk_live_synthetic", "rk_live_synthetic", "rkcs_live_synthetic", "", "pk_test_synthetic"]) {
    assert.throws(() => validateSandboxEnvironment({ ...valid(), STRIPE_SECRET_KEY: key }), { code: "CERT_TEST_CREDENTIAL_REQUIRED" });
  }
});

test("sandbox guard rejects production, Connect context, and TLS bypass", () => {
  for (const extra of [
    { NODE_ENV: "production" }, { HOTEL_COMMERCIAL_STRIPE_MODE: "live" },
    { STRIPE_ACCOUNT: "acct_synthetic" }, { STRIPE_CONNECT_WEBHOOK_SECRET: "whsec_other" },
    { NODE_TLS_REJECT_UNAUTHORIZED: "0" },
  ]) assert.throws(() => validateSandboxEnvironment({ ...valid(), ...extra }));
});

test("database guard prevents remote hosts, wrong DBs and query-string host redirection", () => {
  for (const databaseUrl of [
    "postgresql://synthetic@remote.example/pingo_hotel_sandbox_certification",
    "postgresql://synthetic@127.0.0.1/pingo_production",
    "postgresql://synthetic@127.0.0.1/pingo_hotel_sandbox_certification?host=remote.example",
    "postgresql://synthetic@127.0.0.1/pingo_hotel_sandbox_certification?schema=private",
    "postgresql://synthetic@localhost.evil.invalid/pingo_hotel_sandbox_certification",
  ]) assert.throws(() => validateSandboxEnvironment({ ...valid(), DATABASE_URL: databaseUrl, HOTEL_COMMERCIAL_SANDBOX_DATABASE_URL: databaseUrl }));
  assert.throws(() => validateSandboxEnvironment({ ...valid(), DATABASE_URL: "postgresql://different" }), { code: "CERT_DATABASE_URLS_MUST_MATCH" });
});

test("account, portal, private output directory and proxy must be explicit and valid", () => {
  for (const extra of [
    { HOTEL_COMMERCIAL_SANDBOX_ACCOUNT_ID: "" }, { HOTEL_COMMERCIAL_PORTAL_CONFIGURATION_ID: "" },
    { HOTEL_COMMERCIAL_SANDBOX_RUN_DIR: "relative" }, { STRIPE_WEBHOOK_SECRET: "" },
    { HOTEL_COMMERCIAL_SANDBOX_PORT: "80" }, { HTTPS_PROXY: "file:///tmp/proxy" },
  ]) assert.throws(() => validateSandboxEnvironment({ ...valid(), ...extra }));
  assert.equal(validateSandboxEnvironment({ ...valid(), HTTPS_PROXY: "http://proxy.invalid:8080" }).proxyUrl, "http://proxy.invalid:8080");
});

test("every financial object, including nested expanded objects, must be test mode", () => {
  assert.doesNotThrow(() => assertTestObjects({ object: "list", data: [
    { object: "invoice", livemode: false, payment_intent: { object: "payment_intent", livemode: false } },
  ] }));
  for (const value of [
    { object: "checkout.session", livemode: true }, { object: "customer" },
    { object: "invoice", livemode: false, payment_intent: { object: "payment_intent", livemode: true } },
    { object: "list", data: [{ object: "subscription", livemode: true }] },
  ]) assert.throws(() => assertTestObjects(value), { code: "CERT_LIVE_OR_UNVERIFIABLE_PROVIDER_OBJECT" });
});

test("error output never emits messages, secrets, or provider URLs", () => {
  const result = safeError({ name: "StripePermissionError", code: "rkcs_test_synthetic_secret", message: "https://checkout.stripe.com/synthetic" });
  assert.deepEqual(result, { name: "StripePermissionError", code: "UNSPECIFIED", type: "UNSPECIFIED" });
  assert.equal(JSON.stringify(result).includes("synthetic"), false);
});

test("private launch/evidence files use 0600 and reject symlinks or permissive directories", async () => {
  const outer = await mkdtemp(join(tmpdir(), "hotel-certification-guard-"));
  try {
    const run = join(outer, "run"); await ensurePrivateDirectory(run);
    const file = join(run, "launch-state.json");
    await writePrivateJson(file, { synthetic: true });
    assert.equal((await lstat(run)).mode & 0o777, 0o700);
    assert.equal((await lstat(file)).mode & 0o777, 0o600);
    assert.deepEqual(await readPrivateJson(file), { synthetic: true });
    assert.equal((await readFile(file, "utf8")).includes("synthetic"), true);
    const link = join(run, "link.json"); await symlink(file, link);
    await assert.rejects(readPrivateJson(link), { code: "CERT_STATE_FILE_NOT_PRIVATE" });
    await chmod(run, 0o755);
    await assert.rejects(writePrivateJson(file, {}), { code: "CERT_RUN_DIRECTORY_NOT_PRIVATE" });
  } finally { await rm(outer, { recursive: true, force: true }); }
});

test("certification leaves the frozen product tree unchanged", async () => {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  assert.equal(await assertFrozenProduct(root), FROZEN_PRODUCT_COMMIT);
});

test("real receiver wiring rejects missing/invalid signatures and live or Connect events before DB access", async t => {
  // Negative guard smoke test only. Its synthetic signatures are never used as
  // evidence by the opt-in real-provider certification runner.
  const secret = "whsec_synthetic_receiver_guard_only";
  const previousSecret = process.env.STRIPE_WEBHOOK_SECRET;
  process.env.STRIPE_WEBHOOK_SECRET = secret;
  t.after(() => { if (previousSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET; else process.env.STRIPE_WEBHOOK_SECRET = previousSecret; });
  const stripe = new Stripe("sk_test_synthetic_receiver_guard_only", { apiVersion: "2023-10-16" });
  let databaseTouches = 0;
  const db = new Proxy({}, { get() { databaseTouches++; throw new Error("Unexpected DB access"); } }) as PrismaClient;
  const observation: ReceiverObservation = { verified: new Map(), envelopes: new Map(), failures: [], hotelCalls: 0, traps: [], requestsInFlight: 0, handlersInFlight: 0 };
  const app = express();
  const dispose = await registerCertificationReceiver({ app, db, stripe, observation,
    root: resolve(fileURLToPath(new URL("..", import.meta.url))), onDeliveryFinished: () => {},
    persistVerifiedEnvelope: async () => { throw new Error("Invalid events must never be captured"); } });
  t.after(dispose);
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => new Promise<void>((ok, fail) => server.close(error => error ? fail(error) : ok())));
  const address = server.address(); assert(address && typeof address !== "string");
  const base = { id: "evt_synthetic_guard", object: "event", type: "invoice.paid", livemode: false,
    data: { object: { id: "in_synthetic_guard", object: "invoice", livemode: false } } };
  for (const input of [
    { payload: base, signature: "missing" }, { payload: base, signature: "invalid" },
    { payload: { ...base, livemode: true }, signature: "signed" },
    { payload: { ...base, account: "acct_syntheticConnected" }, signature: "signed" },
    { payload: { ...base, type: "payment_intent.succeeded" }, signature: "signed" },
  ]) {
    const body = JSON.stringify(input.payload);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (input.signature !== "missing") headers["stripe-signature"] = input.signature === "invalid" ? "invalid" : stripe.webhooks.generateTestHeaderString({ payload: body, secret });
    const response: Response = await fetch(`http://127.0.0.1:${address.port}/webhooks/stripe`, { method: "POST", headers, body });
    assert.equal(response.status, 400); await response.text();
  }
  assert.equal(databaseTouches, 0); assert.equal(observation.hotelCalls, 0);
  assert.equal(observation.verified.size, 0); assert.deepEqual(observation.traps, []);
});

test("aborted HTTP delivery keeps real handler tracked and durably captures native-verified bytes before ledger work", { timeout: 5000 }, async t => {
  const secret = "whsec_synthetic_abort_guard_only";
  const previousSecret = process.env.STRIPE_WEBHOOK_SECRET; process.env.STRIPE_WEBHOOK_SECRET = secret;
  t.after(() => { if (previousSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET; else process.env.STRIPE_WEBHOOK_SECRET = previousSecret; });
  const directory = await mkdtemp(join(tmpdir(), "hotel-certified-envelope-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const scope = { runId: "synthetic-abort-only", accountId: "acct_syntheticGuard", privateLaunchUrl: "synthetic-omitted-field" };
  const stripe = new Stripe("sk_test_synthetic_abort_guard_only", { apiVersion: "2023-10-16" });
  const observation: ReceiverObservation = { verified: new Map(), envelopes: new Map(), failures: [], hotelCalls: 0, traps: [], requestsInFlight: 0, handlersInFlight: 0 };
  let release!: () => void, entered!: () => void, transportClosed!: () => void, handlerFinished!: () => void;
  const gate = new Promise<void>(ok => { release = ok; });
  const ledgerEntered = new Promise<void>(ok => { entered = ok; });
  const closed = new Promise<void>(ok => { transportClosed = ok; });
  const finished = new Promise<void>(ok => { handlerFinished = ok; });
  let ledgerCalls = 0;
  const db = { stripeEventLog: { create: async () => {
    ledgerCalls++;
    // Capture must already be durable before the real ledger function enters.
    await lstat(join(directory, "signed-evt_synthetic_abort.json"));
    entered(); await gate; throw new CertificationError("CERT_SYNTHETIC_LEDGER_FAILURE");
  } } } as unknown as PrismaClient;
  const app = express();
  const dispose = await registerCertificationReceiver({ app, db, stripe, observation,
    root: resolve(fileURLToPath(new URL("..", import.meta.url))),
    persistVerifiedEnvelope: (event, envelope) => persistVerifiedEnvelope(directory, scope, event, envelope),
    onDeliveryFinished: () => {
      if (observation.requestsInFlight === 0 && observation.handlersInFlight === 1) transportClosed();
      if (observation.handlersInFlight === 0) handlerFinished();
    } });
  t.after(async () => { release(); await dispose(); });
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => new Promise<void>((ok, fail) => server.close(error => error ? fail(error) : ok())));
  const address = server.address(); assert(address && typeof address !== "string");
  const body = JSON.stringify({ id: "evt_synthetic_abort", object: "event", type: "invoice.paid", livemode: false,
    data: { object: { id: "in_synthetic_abort", object: "invoice", livemode: false } } });
  const signature = stripe.webhooks.generateTestHeaderString({ payload: body, secret });
  const request = httpRequest({ host: "127.0.0.1", port: address.port, path: "/webhooks/stripe", method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": signature } });
  request.on("error", () => {}); request.end(body);
  await ledgerEntered; request.destroy(); await closed;
  assert.equal(observation.requestsInFlight, 0); assert.equal(observation.handlersInFlight, 1);
  const stored = await readPrivateJson<{ bodyBase64: string; signature: string }>(join(directory, "signed-evt_synthetic_abort.json"));
  assert.equal(Buffer.from(stored.bodyBase64, "base64").toString(), body); assert.equal(stored.signature, signature);
  assert.equal("privateLaunchUrl" in stored, false);
  assert.equal((await lstat(join(directory, "signed-evt_synthetic_abort.json"))).mode & 0o777, 0o600);
  const restored = await restoreFreshEnvelopes(directory, scope,
    new Stripe("sk_test_synthetic_restore_only", { apiVersion: "2023-10-16" }), secret);
  assert.equal(restored.get("evt_synthetic_abort")?.signature, signature);
  assert.equal((await restoreFreshEnvelopes(directory, scope,
    new Stripe("sk_test_synthetic_new_listener_only", { apiVersion: "2023-10-16" }), "whsec_different_listener")).size, 0);
  release(); await finished;
  assert.equal(observation.handlersInFlight, 0); assert.equal(observation.requestsInFlight, 0); assert.equal(ledgerCalls, 1);
  assert.equal(observation.failures.at(-1)?.error.code, "CERT_SYNTHETIC_LEDGER_FAILURE");
  assert.equal(observation.failures.at(-1)?.stage, "ledger_claim");
  assert.throws(() => assertFreshReplaySignature(signature, Date.now() + 300_000), { code: "CERT_FRESH_SIGNED_DELIVERY_REQUIRED_FOR_REPLAY" });
});
