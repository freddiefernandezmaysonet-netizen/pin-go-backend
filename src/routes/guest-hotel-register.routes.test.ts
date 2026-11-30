import assert from "node:assert/strict";
import test from "node:test";
import express, { type RequestHandler } from "express";
import bodyParser from "body-parser";
import { once } from "node:events";
import { buildGuestHotelRegisterRouter, renderHotelGuestRegisterEntry } from "./guest-hotel-register.routes.js";
import { buildHotelGuestRegisterFormBodyParser, withHotelGuestRegisterFormCors } from "../middleware/hotel-guest-register-form.js";
import { withGuestAppFormCors } from "../middleware/guest-app-form-cors.js";
import { HotelGuestRegisterServiceError, getGuestHotelRegister } from "../services/hotel-guest-register.service.js";
import { planHotelGuestRegisterRevision } from "../services/hotel-guest-register.policy.js";

type View = Awaited<ReturnType<typeof getGuestHotelRegister>>;
type Options = NonNullable<Parameters<typeof buildGuestHotelRegisterRouter>[1]>;
const token = "hotel-guest-token-synthetic-0001";
const path = `/guest/hotel-register/${token}`;
const requestId = "bcefa10a-c358-49da-976d-911111111111";
function view(overrides: Partial<View> = {}): View {
  return { organizationId: "org-one", hotelId: "hotel-one", stayId: "binding-one", hotelName: "Hotel Ejemplo",
    roomLabel: "101", reservationId: "reservation-one", reservationReference: "PG-SYNTHETIC", preferredLanguage: "es",
    guestName: "Guest Example", documentVersion: 0, configVersion: 1,
    currentStay: { arrival: { localDate: "2026-12-01", basis: "SCHEDULED" }, departure: { localDate: "2026-12-03", basis: "SCHEDULED" },
      timezone: "America/Puerto_Rico", occupantCount: 2 }, latestSnapshot: null, needsUpdate: false, state: "PENDING", canSubmit: true, ...overrides };
}
function capturedView(): View {
  const base = view(), scope = { organizationId: base.organizationId, hotelId: base.hotelId, reservationId: base.reservationId };
  const result = planHotelGuestRegisterRevision({ scope, stay: { ...base.currentStay, organizationId: scope.organizationId,
    reservationId: scope.reservationId, hotelBinding: scope, jurisdictionCode: "US-PR" }, command: {
    requestId, expectedVersion: 0, guests: [{ fullName: "Guest One", residentialAddress: "Address One" }, { fullName: "Guest Two", residentialAddress: "Address Two" }],
  }, history: [], actor: { kind: "GUEST", reference: base.reservationId }, recordedAt: "2026-11-30T17:00:00.000Z" });
  assert.notEqual(result.outcome, "NOT_APPLICABLE");
  if (result.outcome === "NOT_APPLICABLE") throw new Error("Fixture must apply");
  return view({ documentVersion: 1, latestSnapshot: result.snapshot, state: "COMPLETE" });
}
async function harness(t: { after: (fn: () => Promise<void>) => void }, options: Options = {}) {
  let loads = 0, saves = 0, corsCalls = 0;
  const commands: unknown[] = [];
  const app = express();
  const normalCors: RequestHandler = (req, res, next) => {
    corsCalls++;
    if (req.get("origin") === "null" || req.get("origin") === "https://other.example") { res.status(418).send("Normal CORS rejected"); return; }
    next();
  };
  app.use(withHotelGuestRegisterFormCors(withGuestAppFormCors(normalCors)));
  app.use(buildHotelGuestRegisterFormBodyParser());
  app.use(express.json());
  app.use(bodyParser.urlencoded({ extended: true }));
  app.use(buildGuestHotelRegisterRouter({} as never, {
    load: async value => { loads++; assert.equal(value, token); return options.load ? options.load(value) : view(); },
    save: async (value, command) => { saves++; assert.equal(value, token); commands.push(command); return options.save ? options.save(value, command) : { ...view(), replayed: false }; },
  }));
  app.post("/api/example", (_req, res) => res.send("Other API"));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const open = async (suffix = "") => {
    const response = await fetch(base + path + suffix);
    const html = await response.text(), cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
    const csrf = html.match(/name="csrf" value="([A-Za-z0-9_-]{43})"/)?.[1] ?? "";
    return { response, html, cookie, csrf };
  };
  const post = async (cookie: string, csrf: string, overrides: Record<string, string> = {}, headers: Record<string, string> = {}, suffix = "") => {
    const body = new URLSearchParams({ csrf, requestId, expectedVersion: "0", fullName_0: "Guest One", residentialAddress_0: "Address One",
      fullName_1: "Guest Two", residentialAddress_1: "Address Two", ...overrides });
    return fetch(base + path + suffix, { method: "POST", redirect: "manual", headers: {
      "content-type": "application/x-www-form-urlencoded", Origin: "null", Cookie: cookie, ...headers,
    }, body });
  };
  return { base, open, post, commands, calls: () => ({ loads, saves, corsCalls }) };
}

test("linked guest form is bilingual, private and independent of payment or identity fields", async t => {
  const h = await harness(t), opened = await h.open();
  assert.equal(opened.response.status, 200);
  assert.match(opened.html, /<html lang="es">/);
  assert.match(opened.html, /Registro de huéspedes/);
  assert.match(opened.html, /name="fullName_1"/);
  assert.match(opened.html, /name="residentialAddress_1"/);
  assert.doesNotMatch(opened.html, /name="(?:identityConsentAccepted|agreementAccepted|paymentState|passportNumber|hotelId|organizationId)"/);
  assert.match(opened.response.headers.get("cache-control") ?? "", /private, no-store/);
  assert.equal(opened.response.headers.get("referrer-policy"), "no-referrer");
  assert.match(opened.response.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'.*form-action 'self'/);
  assert.match(opened.response.headers.get("set-cookie") ?? "", /HttpOnly/);
  assert.match(opened.response.headers.get("set-cookie") ?? "", /Secure/);
  assert.match(opened.response.headers.get("set-cookie") ?? "", /SameSite=Strict/);
  const english = await h.open("?lang=en");
  assert.match(english.html, /<html lang="en">/);
  assert.match(english.html, /Guest register/);
  assert.doesNotMatch(english.html, /Dirección residencial|Guardar datos del registro/);
  const result = await h.post(opened.cookie, opened.csrf);
  assert.equal(result.status, 303);
  assert.match(result.headers.get("location") ?? "", /saved=1$/);
  assert.equal(h.calls().saves, 1);
  assert.deepEqual(h.commands[0], { requestId, expectedVersion: 0, guests: [
    { fullName: "Guest One", residentialAddress: "Address One" }, { fullName: "Guest Two", residentialAddress: "Address Two" },
  ] });
});

test("cookie/CSRF and cross-site guards reject before eligibility reads or writes", async t => {
  const h = await harness(t), opened = await h.open();
  for (const [cookie, csrf, headers] of [
    ["", opened.csrf, {}], [opened.cookie, "wrong", {}], [opened.cookie, opened.csrf, { "sec-fetch-site": "cross-site" }],
  ] as const) assert.equal((await h.post(cookie, csrf, {}, headers)).status, 403);
  assert.equal(h.calls().loads, 1);
  assert.equal(h.calls().saves, 0);
});

test("invalid or expired/unbound stays expose no personal information", async t => {
  const h = await harness(t, { load: async () => { throw new HotelGuestRegisterServiceError(404, "REGISTER_UNAVAILABLE"); } });
  const opened = await h.open();
  assert.equal(opened.response.status, 404);
  assert.equal(opened.cookie, "");
  assert.doesNotMatch(opened.html, /Guest Example|Hotel Ejemplo|PG-SYNTHETIC|<form/);
  const invalid = await fetch(h.base + "/guest/hotel-register/short");
  assert.equal(invalid.status, 404);
  assert.equal(h.calls().loads, 1);
});

test("new form security does not broadly exempt JSON, preflights or other paths from CORS", async t => {
  const h = await harness(t), opened = await h.open();
  const calls = h.calls().corsCalls;
  assert.equal((await h.post(opened.cookie, "invalid")).status, 403);
  assert.equal(h.calls().corsCalls, calls);
  for (const [method, url, contentType, body] of [
    ["POST", path, "application/json", "{}"],
    ["OPTIONS", path, "application/x-www-form-urlencoded", undefined],
    ["POST", "/api/example", "application/x-www-form-urlencoded", "csrf=x"],
  ] as const) {
    const response = await fetch(h.base + url, { method, headers: { Origin: "null", "content-type": contentType }, ...(body === undefined ? {} : { body }) });
    assert.equal(response.status, 418);
  }
  const unsupported = await fetch(h.base + path, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(unsupported.status, 415);
  assert.equal(h.calls().saves, 0);
});

test("template escapes hotel data and guest values instead of creating executable HTML", async t => {
  const unsafe = '\"><script>alert(1)</script><img src=x onerror=alert(2)>';
  const h = await harness(t, { load: async () => view({ hotelName: unsafe, roomLabel: unsafe, guestName: unsafe }) });
  const opened = await h.open();
  assert.doesNotMatch(opened.html, /<script>|<img /);
  assert.match(opened.html, /&lt;script&gt;/);
  const response = await h.post(opened.cookie, opened.csrf, { hotelId: "another-hotel", fullName_0: unsafe, residentialAddress_0: "</textarea><script>bad</script>" });
  assert.equal(response.status, 400);
  const html = await response.text();
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;\/textarea&gt;&lt;script&gt;/);
  assert.equal(h.calls().saves, 0);
});

test("stale corrections preserve bounded entries and their original expected version", async t => {
  let current = capturedView();
  const h = await harness(t, { load: async () => current, save: async () => { throw new HotelGuestRegisterServiceError(409, "REGISTER_VERSION_CONFLICT"); } });
  const opened = await h.open("?lang=en&return=verify");
  current = { ...current, documentVersion: 2 };
  const response = await h.post(opened.cookie, opened.csrf, { expectedVersion: "1", fullName_0: "My unsaved correction",
    correctionReason: "Corrected spelling", residentialAddress_0: "Preserve this address" }, {}, "?lang=en&return=verify");
  assert.equal(response.status, 409);
  const html = await response.text();
  assert.match(html, /My unsaved correction/);
  assert.match(html, /Preserve this address/);
  assert.match(html, /name="expectedVersion" value="1"/);
  assert.doesNotMatch(html, /name="expectedVersion" value="2"/);
  assert.match(html, /Load the current register/);
  assert.match(html, new RegExp(`/guest/verify/${token}`));
});

test("an occupancy reduction preserves submitted guest rows until an explicit reload", async t => {
  let current = view();
  const h = await harness(t, { load: async () => current });
  const opened = await h.open("?lang=en");
  current = view({ currentStay: { ...view().currentStay, occupantCount: 1 } });
  const result = await h.post(opened.cookie, opened.csrf, { fullName_1: "Keep this second guest", residentialAddress_1: "Keep this second address" }, {}, "?lang=en");
  assert.equal(result.status, 400);
  const html = await result.text();
  assert.match(html, /Keep this second guest/);
  assert.match(html, /Keep this second address/);
  assert.match(html, /number of guests must match/);
  assert.match(html, /Load the current register/);
  assert.equal(h.calls().saves, 0);
});

test("canonical return paths cannot become external redirects", async t => {
  const h = await harness(t), opened = await h.open("?return=https://untrusted.example&lang=en");
  assert.match(opened.html, new RegExp(`href="/guest/${token}"`));
  assert.doesNotMatch(opened.html, /https:\/\/untrusted.example/);
  const result = await h.post(opened.cookie, opened.csrf, {}, {}, "?lang=en&return=verify");
  assert.equal(result.headers.get("location"), `${path}?lang=en&return=verify&saved=1`);
});

test("dedicated form parser accepts bounded 50-guest Unicode data beyond the general parser limit", async t => {
  const h = await harness(t, { load: async () => view({ currentStay: { ...view().currentStay, occupantCount: 50 } }) });
  const opened = await h.open(), values: Record<string, string> = { csrf: opened.csrf, requestId, expectedVersion: "0" };
  for (let index = 0; index < 50; index++) { values[`fullName_${index}`] = "名".repeat(200); values[`residentialAddress_${index}`] = "住".repeat(1000); }
  const body = new URLSearchParams(values);
  assert.ok(body.toString().length > 100_000);
  const result = await fetch(h.base + path, { method: "POST", redirect: "manual", headers: {
    "content-type": "application/x-www-form-urlencoded", Origin: "null", Cookie: opened.cookie,
  }, body });
  assert.equal(result.status, 303);
  assert.equal((h.commands[0] as { guests: unknown[] }).guests.length, 50);
});

test("oversized bodies and excess parameter counts fail without service work", async t => {
  const h = await harness(t);
  const oversized = await fetch(h.base + path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", Origin: "null" },
    body: new URLSearchParams({ residentialAddress_0: "x".repeat(1_048_577) }) });
  assert.equal(oversized.status, 413);
  const many = new URLSearchParams(Array.from({ length: 161 }, (_, index) => [`extra${index}`, "value"]));
  const excessive = await fetch(h.base + path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", Origin: "null" }, body: many });
  assert.equal(excessive.status, 413);
  assert.equal(h.calls().loads, 0);
  assert.equal(h.calls().saves, 0);
});

test("entry card is absent for ordinary properties and only links enabled US-PR associations", () => {
  assert.equal(renderHotelGuestRegisterEntry(token, "es", undefined), "");
  assert.equal(renderHotelGuestRegisterEntry(token, "es", null), "");
  assert.equal(renderHotelGuestRegisterEntry(token, "es", { id: "binding-one", isEnabled: false, jurisdictionCode: "US-PR" }), "");
  assert.equal(renderHotelGuestRegisterEntry(token, "es", { id: "binding-one", isEnabled: true, jurisdictionCode: "US-FL" }), "");
  const card = renderHotelGuestRegisterEntry(token, "en", { id: "binding-one", isEnabled: true, jurisdictionCode: "US-PR" }, "verify");
  assert.match(card, /Guest register/);
  assert.match(card, /return=verify/);
  assert.doesNotMatch(card, /identity|payment/);
});
