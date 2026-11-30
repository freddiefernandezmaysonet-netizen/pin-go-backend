import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import { buildAdminHotelSetupRouter, buildHotelSetupBodyParser } from "./admin.hotel-setups.routes.js";
import { buildDashboardHotelsRouter } from "./dashboard.hotels.routes.js";

process.env.CI = "true";
process.env.NODE_ENV = "test";
process.env.FRONTEND_ORIGIN = "https://admin.example.test";

const ADMIN_BASE = "/api/internal/admin/hotel-setups";
const OWNER_BASE = "/api/dashboard/hotels";
type Role = "PLATFORM_ADMIN" | "ADMIN" | "ORG_ADMIN" | "MEMBER" | "CLEANER";
type Actor = { id: string; orgId: string; role: Role };
const platformActor: Actor = { id: "operator", orgId: "platform-org", role: "PLATFORM_ADMIN" };
const ownerActor: Actor = { id: "owner", orgId: "hotel-org", role: "ORG_ADMIN" };

function fakeDb(actor: Actor = platformActor, options: { role?: Role; organizationId?: string; active?: boolean } = {}) {
  const calls = { actorReads: 0, setupReads: 0, writes: 0 };
  const stub = {
    dashboardUser: { findUnique: async () => {
      calls.actorReads++;
      return { id: actor.id, organizationId: options.organizationId ?? actor.orgId, role: options.role ?? actor.role,
        isActive: options.active ?? true, fullName: "Synthetic Operator", email: "synthetic@example.test" };
    } },
    hotelSetup: {
      findUnique: async () => { calls.setupReads++; return null; },
      findFirst: async () => { calls.setupReads++; return null; },
      findMany: async () => { calls.setupReads++; return []; },
      updateMany: async () => { calls.writes++; throw new Error("No mutation expected in this boundary fixture"); },
    },
    $transaction: async (work: (transaction: unknown) => Promise<unknown>) => work(stub),
  };
  return { db: stub as unknown as PrismaClient, calls };
}

async function request(path: string, options: { actor?: Actor; db?: PrismaClient; method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const app = express();
  app.use(ADMIN_BASE, buildHotelSetupBodyParser());
  app.use(express.json());
  // Exercise the actual routers and their fresh service authorization. This CI
  // identity injection intentionally does not claim to test session/MFA issuance.
  if (options.actor) app.use((req, _res, next) => { (req as any).user = options.actor; next(); });
  const db = options.db ?? fakeDb(options.actor ?? platformActor).db;
  app.use(buildAdminHotelSetupRouter(db));
  app.use(buildDashboardHotelsRouter(db));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      method: options.method ?? "GET",
      headers: { "Content-Type": "application/json", Connection: "close", ...options.headers },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const text = await response.text();
    return { status: response.status, cacheControl: response.headers.get("cache-control"),
      setCookie: response.headers.get("set-cookie"),
      body: response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text };
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}

const adminOperations = [
  { path: `${ADMIN_BASE}/hotel/owner-access`, method: "GET" },
  { path: `${ADMIN_BASE}/hotel/owner-invitations`, method: "POST" },
  { path: `${ADMIN_BASE}/hotel/owner-invitations/invitation/revoke`, method: "POST" },
];

test("hotel owner admin endpoints require authentication and the platform role before data access", async () => {
  for (const operation of adminOperations) {
    assert.equal((await request(operation.path, { method: operation.method, ...(operation.method === "POST" ? { body: { version: 2 } } : {}) })).status, 401);
    for (const role of ["ADMIN", "ORG_ADMIN", "MEMBER", "CLEANER"] as const) {
      const stub = fakeDb();
      const response = await request(operation.path, { actor: { ...ownerActor, role }, db: stub.db,
        method: operation.method, ...(operation.method === "POST" ? { body: { version: 2 } } : {}) });
      assert.equal(response.status, 403);
      assert.equal(stub.calls.actorReads + stub.calls.setupReads + stub.calls.writes, 0);
    }
  }
});

test("hotel owner admin endpoints recheck an inactive or demoted platform account", async () => {
  for (const options of [{ role: "MEMBER" as const }, { active: false }]) {
    for (const operation of adminOperations) {
      const stub = fakeDb(platformActor, options);
      const response = await request(operation.path, { actor: platformActor, db: stub.db,
        method: operation.method, ...(operation.method === "POST" ? { body: { version: 2 } } : {}) });
      assert.equal(response.status, 403);
      assert.equal(response.body.error, "PLATFORM_ADMIN_REQUIRED");
      assert.equal(response.cacheControl, "no-store");
      assert.equal(stub.calls.setupReads + stub.calls.writes, 0);
    }
  }
});

test("both cookie-authenticated invitation mutations enforce origin even with a dummy bearer header", async () => {
  for (const operation of adminOperations.filter(row => row.method === "POST")) {
    for (const origin of [undefined, "https://untrusted.example.test:444"]) {
      const stub = fakeDb();
      const headers: Record<string, string> = { Cookie: "pingo_token=ambient", Authorization: "Bearer dummy" };
      if (origin) headers.Origin = origin;
      const response = await request(operation.path, { actor: platformActor, db: stub.db, method: "POST", body: { version: 2 }, headers });
      assert.equal(response.status, 403);
      assert.equal(response.body.error, origin ? "REVIEW_ORIGIN_NOT_ALLOWED" : "REVIEW_ORIGIN_REQUIRED");
      assert.equal(stub.calls.actorReads + stub.calls.setupReads + stub.calls.writes, 0);
    }
    const response = await request(operation.path, { actor: platformActor, method: "POST", body: { version: 2 },
      headers: { Cookie: "pingo_token=ambient", Origin: "https://admin.example.test" } });
    assert.equal(response.status, 404);
    assert.equal(response.body.error, "HOTEL_SETUP_NOT_FOUND");
    assert.equal(response.setCookie, null);
  }
});

test("invitation commands reject recipient, organization and role injection before loading a hotel", async () => {
  for (const operation of adminOperations.filter(row => row.method === "POST")) {
    const stub = fakeDb();
    const response = await request(operation.path, { actor: platformActor, db: stub.db, method: "POST", body: {
      version: 2, email: "other@example.test", organizationId: "foreign", role: "PLATFORM_ADMIN",
    } });
    assert.equal(response.status, 400);
    assert.equal(response.body.error, "HOTEL_SETUP_INPUT_INVALID");
    assert.equal(stub.calls.setupReads + stub.calls.writes, 0);
    assert.ok(!JSON.stringify(response.body).includes("other@example.test"));
  }
});

test("owner workspace denies anonymous users, members, cleaners and platform sessions", async () => {
  for (const path of [OWNER_BASE, `${OWNER_BASE}/hotel`]) {
    assert.equal((await request(path)).status, 401);
    for (const role of ["MEMBER", "CLEANER", "PLATFORM_ADMIN"] as const) {
      const actor = { ...ownerActor, role };
      const stub = fakeDb(actor);
      const response = await request(path, { actor, db: stub.db });
      assert.equal(response.status, 403);
      assert.equal(response.cacheControl, "no-store");
      assert.equal(stub.calls.actorReads + stub.calls.setupReads, 0);
    }
  }
});

test("owner workspace rechecks current role, activation and organization on every read", async () => {
  for (const options of [{ role: "MEMBER" as const }, { active: false }, { organizationId: "foreign-org" }, { role: "ADMIN" as const }]) {
    for (const path of [OWNER_BASE, `${OWNER_BASE}/hotel`]) {
      const stub = fakeDb(ownerActor, options);
      const response = await request(path, { actor: ownerActor, db: stub.db });
      assert.equal(response.status, 403);
      assert.equal(response.body.error, "HOTEL_OWNER_REQUIRED");
      assert.equal(stub.calls.setupReads, 0);
      assert.equal(response.setCookie, null);
    }
  }
});

test("eligible owners receive safe cached-disabled envelopes and uniform missing-hotel responses", async () => {
  for (const role of ["ORG_ADMIN", "ADMIN"] as const) {
    const actor = { ...ownerActor, role };
    const response = await request(OWNER_BASE, { actor });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { ok: true, items: [], nextCursor: null });
    assert.equal(response.cacheControl, "no-store");
    assert.equal(response.setCookie, null);
    const missing = await request(`${OWNER_BASE}/foreign-or-missing`, { actor });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error, "HOTEL_NOT_FOUND");
    assert.ok(!JSON.stringify(missing.body).includes("foreign-or-missing"));
  }
  for (const query of ["organizationId=foreign", "limit=51", "limit=1.5"]) {
    const response = await request(`${OWNER_BASE}?${query}`, { actor: ownerActor });
    assert.equal(response.status, 400);
    assert.equal(response.body.error, "HOTEL_WORKSPACE_INPUT_INVALID");
  }
  const cursor = await request(`${OWNER_BASE}?cursor=foreign`, { actor: ownerActor });
  assert.equal(cursor.status, 404);
  assert.equal(cursor.body.error, "HOTEL_CURSOR_NOT_FOUND");
});
