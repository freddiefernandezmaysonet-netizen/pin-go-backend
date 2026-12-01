import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { PrismaClient } from "@prisma/client";
import express, { type Request } from "express";
import { buildHotelStayProposalsRouter, type HotelStayProposalRouteServices } from "./hotel-stay-proposals.routes.js";
import { HotelStayProposalError } from "../hotel-stay-proposals/model.js";
import { parseHotelStayProposalCommand } from "../hotel-stay-proposals/policy.js";

process.env.CI = "true";
process.env.NODE_ENV = "test";
process.env.FRONTEND_ORIGIN = "https://hotel-dashboard.synthetic.invalid";

const BASE = "/api/dashboard/hotels/hotel-synthetic/stay-proposals";
type Actor = { id: string; orgId: string; role: string };
type Call = { operation: "workspace" | "preview" | "command"; actor: unknown; scope: unknown; input: unknown };
const owner: Actor = { id: "staff-synthetic", orgId: "org-synthetic", role: "ORG_ADMIN" };
const creation = { commandId: "command-create", proposalId: "proposal-one", note: "Synthetic request",
  change: { kind: "EXTEND_STAY", bookingId: "booking-one", expectedBookingVersion: 2,
    logicalStayId: "stay-one", departureDate: "2030-06-05" } };
const quote = { commandId: "command-quote", expectedVersion: 1,
  lines: [{ id: "night", description: "One added night", kind: "CHARGE", amountMinor: 12500 }],
  validForMinutes: 60, terms: "Hotel quote only." };

function stub(failure?: Error) {
  const calls: Call[] = [];
  const invoke = (operation: Call["operation"], actor: unknown, scope: unknown, input: unknown) => {
    if (failure) throw failure;
    if (operation !== "workspace") parseHotelStayProposalCommand(input);
    calls.push({ operation, actor: structuredClone(actor), scope: structuredClone(scope), input: structuredClone(input) });
    return { scope, marker: "synthetic-staff-proposal" };
  };
  const services: HotelStayProposalRouteServices = {
    workspace: async (_db, actor, scope, input) => invoke("workspace", actor, scope, input) as unknown as Awaited<ReturnType<HotelStayProposalRouteServices["workspace"]>>,
    preview: async (_db, actor, scope, input) => invoke("preview", actor, scope, input) as unknown as Awaited<ReturnType<HotelStayProposalRouteServices["preview"]>>,
    command: async (_db, actor, scope, input) => invoke("command", actor, scope, input) as unknown as Awaited<ReturnType<HotelStayProposalRouteServices["command"]>>,
  };
  return { calls, services };
}

async function request(path: string, services: HotelStayProposalRouteServices, options: {
  actor?: Actor; method?: string; body?: unknown; contentType?: string; headers?: Record<string, string>;
} = {}) {
  const app = express(); app.use(express.json());
  if (options.actor) app.use((req, _res, next) => {
    (req as Request & { user: Actor }).user = options.actor!; next();
  });
  app.use(buildHotelStayProposalsRouter({} as PrismaClient, services));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      method: options.method ?? "GET",
      headers: { "Content-Type": options.contentType ?? "application/json", Connection: "close", ...options.headers },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const raw = await response.text();
    let body: Record<string, unknown> | null = null;
    try { body = JSON.parse(raw) as Record<string, unknown>; } catch { /* Express's unmounted-route response is HTML. */ }
    return { status: response.status, headers: response.headers, body, raw };
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}

test("staff proposal routes authenticate and limit the workspace to existing hotel-owner roles", async () => {
  const provider = stub();
  for (const [path, method, body] of [[BASE, "GET", undefined], [BASE, "POST", creation], [`${BASE}/preview`, "POST", creation]] as const) {
    assert.equal((await request(path, provider.services, { method, ...(body ? { body } : {}) })).status, 401);
    for (const role of ["PLATFORM_ADMIN", "MEMBER", "CLEANER"]) {
      assert.equal((await request(path, provider.services, { actor: { ...owner, role }, method, ...(body ? { body } : {}) })).status, 403);
    }
  }
  assert.equal(provider.calls.length, 0);
  for (const role of ["ORG_ADMIN", "ADMIN"]) {
    assert.equal((await request(BASE, provider.services, { actor: { ...owner, role } })).status, 200);
  }
});

test("workspace forwards the authenticated organization, URL hotel and independent cursors with private no-store headers", async () => {
  const provider = stub();
  const result = await request(`${BASE}?bookingCursor=booking-next&proposalCursor=proposal-next`, provider.services, { actor: owner });
  assert.equal(result.status, 200); assert.equal(result.body?.ok, true);
  assert.equal(result.headers.get("cache-control"), "private, no-store");
  assert.equal(result.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(provider.calls, [{ operation: "workspace", actor: owner,
    scope: { organizationId: owner.orgId, hotelId: "hotel-synthetic" },
    input: { bookingCursor: "booking-next", proposalCursor: "proposal-next" } }]);
});

test("preview, creation, quotation, approval and withdrawal derive operation and identity at the route boundary", async () => {
  const provider = stub();
  const cases = [
    { path: `${BASE}/preview`, input: creation, kind: "CREATE", operation: "preview" },
    { path: BASE, input: creation, kind: "CREATE", operation: "command" },
    { path: `${BASE}/proposal-one/quote`, input: quote, kind: "QUOTE", operation: "command" },
    { path: `${BASE}/proposal-one/approve`, input: { commandId: "command-approve", expectedVersion: 2, quoteFingerprint: "a".repeat(64) }, kind: "APPROVE", operation: "command" },
    { path: `${BASE}/proposal-one/withdraw`, input: { commandId: "command-withdraw", expectedVersion: 2, reason: "Request withdrawn." }, kind: "WITHDRAW", operation: "command" },
  ];
  for (const item of cases) {
    const result = await request(item.path, provider.services, { actor: owner, method: "POST", body: item.input,
      headers: { Cookie: "pingo_token=synthetic-session", Origin: "https://hotel-dashboard.synthetic.invalid" } });
    assert.equal(result.status, 200); assert.equal(result.body?.ok, true);
    assert.deepEqual(provider.calls.at(-1), { operation: item.operation, actor: owner,
      scope: { organizationId: owner.orgId, hotelId: "hotel-synthetic" },
      input: { ...item.input, kind: item.kind, proposalId: "proposal-one" } });
  }
});

test("cookie mutations require a trusted origin and JSON before any proposal work", async () => {
  const provider = stub();
  for (const [path, body] of [[BASE, creation], [`${BASE}/preview`, creation], [`${BASE}/proposal-one/quote`, quote],
    [`${BASE}/proposal-one/approve`, { commandId: "approve", expectedVersion: 2, quoteFingerprint: "a".repeat(64) }],
    [`${BASE}/proposal-one/withdraw`, { commandId: "withdraw", expectedVersion: 2, reason: "No longer needed." }]] as const) {
    const missing = await request(path, provider.services, { actor: owner, method: "POST", body,
      headers: { Cookie: "pingo_token=synthetic-session", Authorization: "Bearer synthetic-does-not-bypass-cookie" } });
    assert.equal(missing.status, 403); assert.equal(missing.body?.error, "REVIEW_ORIGIN_REQUIRED");
    const denied = await request(path, provider.services, { actor: owner, method: "POST", body,
      headers: { Cookie: "pingo_token=synthetic-session", Origin: "https://untrusted.synthetic.invalid:444" } });
    assert.equal(denied.status, 403); assert.equal(denied.body?.error, "REVIEW_ORIGIN_NOT_ALLOWED");
    const text = await request(path, provider.services, { actor: owner, method: "POST", body, contentType: "text/plain" });
    assert.equal(text.status, 415); assert.equal(text.body?.error, "HOTEL_STAY_PROPOSAL_JSON_REQUIRED");
  }
  assert.equal(provider.calls.length, 0);
});

test("client-supplied authority, guest tokens and conflicting URL identities cannot enter a proposal command", async () => {
  const provider = stub();
  const invalid = [
    { path: BASE, body: { ...creation, kind: "APPROVE" } },
    { path: BASE, body: { ...creation, organizationId: "foreign-organization" } },
    { path: BASE, body: { ...creation, guestToken: "not-a-staff-identity" } },
    { path: BASE, body: { ...creation, now: "2030-01-01T00:00:00Z" } },
    { path: `${BASE}/proposal-one/quote`, body: { ...quote, proposalId: "foreign-proposal" } },
    { path: `${BASE}/proposal-one/quote`, body: { ...quote, kind: "WITHDRAW" } },
  ];
  for (const item of invalid) {
    const result = await request(item.path, provider.services, { actor: owner, method: "POST", body: item.body });
    assert.equal(result.status, 400); assert.equal(result.body?.error, "HOTEL_STAY_PROPOSAL_INPUT_INVALID");
  }
  assert.equal(provider.calls.length, 0);
});

test("business errors keep their status while unexpected failures expose no internal details", async t => {
  const unavailable = stub(new HotelStayProposalError(409, "HOTEL_ROOM_UNAVAILABLE"));
  const conflict = await request(BASE, unavailable.services, { actor: owner, method: "POST", body: creation });
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.body, { ok: false, error: "HOTEL_ROOM_UNAVAILABLE" });
  const original = console.error, logs: unknown[][] = [];
  console.error = (...values: unknown[]) => { logs.push(values); };
  t.after(() => { console.error = original; });
  const failure = stub(new Error("SYNTHETIC_PRIVATE_DATABASE_OR_REQUEST_DETAILS"));
  const result = await request(BASE, failure.services, { actor: owner });
  assert.equal(result.status, 503);
  assert.deepEqual(result.body, { ok: false, error: "HOTEL_STAY_PROPOSAL_UNAVAILABLE" });
  assert.doesNotMatch(result.raw, /PRIVATE|DATABASE|REQUEST_DETAILS/);
  assert.deepEqual(logs, [["[HOTEL_STAY_PROPOSAL_ERROR]", { name: "Error" }]]);
});

test("the staff proposal router has no application, guest acceptance or payment endpoint", async () => {
  const provider = stub();
  for (const operation of ["apply", "accept", "checkout", "payment", "issue-access"]) {
    const result = await request(`${BASE}/proposal-one/${operation}`, provider.services,
      { actor: owner, method: "POST", body: { commandId: "must-not-execute" } });
    assert.equal(result.status, 404);
  }
  assert.equal(provider.calls.length, 0);
});
