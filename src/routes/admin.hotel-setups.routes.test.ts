import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import { buildAdminHotelSetupRouter, buildHotelSetupBodyParser } from "./admin.hotel-setups.routes.js";

process.env.CI = "true";
process.env.NODE_ENV = "test";
process.env.FRONTEND_ORIGIN = "https://admin.example.test";
const BASE = "/api/internal/admin/hotel-setups";
type Role = "PLATFORM_ADMIN" | "ADMIN" | "ORG_ADMIN" | "MEMBER" | "CLEANER";
function fakeDb(currentRole = "PLATFORM_ADMIN", active = true) {
  const calls = { actorReads: 0, organizationReads: 0, setupReads: 0 };
  const db = {
    dashboardUser: { findUnique: async () => { calls.actorReads++; return { id: "operator", role: currentRole, isActive: active, fullName: "Pin&Go Operator", email: "operator@example.test" }; } },
    organization: { findMany: async () => { calls.organizationReads++; return [{ id: "org", name: "Example", slug: null }]; } },
    hotelSetup: { findMany: async () => { calls.setupReads++; return []; } },
  } as unknown as PrismaClient;
  return { db, calls };
}
async function request(path: string, options: { role?: Role; db?: PrismaClient; method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const app = express();
  app.use(BASE, buildHotelSetupBodyParser());
  app.use(express.json());
  if (options.role) app.use((req, _res, next) => { (req as any).user = { id: "operator", orgId: "platform-org", role: options.role }; next(); });
  app.use(buildAdminHotelSetupRouter(options.db ?? fakeDb().db));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      method: options.method ?? "GET", headers: { "Content-Type": "application/json", Connection: "close", ...options.headers },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const text = await response.text();
    return { status: response.status, cacheControl: response.headers.get("cache-control"), body: response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text };
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}

test("unauthenticated and organization roles cannot inspect or mutate hotel setups", async () => {
  assert.equal((await request(BASE)).status, 401);
  for (const role of ["ADMIN", "ORG_ADMIN", "MEMBER", "CLEANER"] as const) {
    const stub = fakeDb();
    for (const [path, method] of [[BASE, "GET"], [BASE, "POST"], [`${BASE}/setup`, "PUT"], [`${BASE}/setup/submit-structure`, "POST"]]) {
      assert.equal((await request(path!, { role, db: stub.db, method: method!, body: method === "GET" ? undefined : {} })).status, 403);
    }
    assert.equal(stub.calls.actorReads + stub.calls.organizationReads + stub.calls.setupReads, 0);
  }
});

test("current database actor must still be active PLATFORM_ADMIN", async () => {
  for (const stub of [fakeDb("ORG_ADMIN"), fakeDb("PLATFORM_ADMIN", false)]) {
    const result = await request(BASE, { role: "PLATFORM_ADMIN", db: stub.db });
    assert.equal(result.status, 403);
    assert.equal(result.body.error, "PLATFORM_ADMIN_REQUIRED");
    assert.equal(stub.calls.setupReads, 0);
  }
});

test("active platform operator receives bounded safe list and organization search envelopes", async () => {
  const stub = fakeDb();
  const list = await request(BASE, { role: "PLATFORM_ADMIN", db: stub.db });
  assert.equal(list.status, 200);
  assert.equal(list.cacheControl, "no-store");
  assert.deepEqual(list.body, { ok: true, items: [], nextCursor: null });
  const search = await request(`${BASE}/organizations?query=Example`, { role: "PLATFORM_ADMIN", db: stub.db });
  assert.equal(search.status, 200);
  assert.deepEqual(search.body.items, [{ id: "org", name: "Example", slug: null }]);
  assert.equal((await request(`${BASE}?limit=51`, { role: "PLATFORM_ADMIN", db: stub.db })).status, 400);
});

test("cookie writes require a trusted origin, including requests with a dummy bearer header", async () => {
  for (const [path, method] of [[BASE, "POST"], [`${BASE}/setup`, "PUT"], [`${BASE}/setup/submit-structure`, "POST"]]) {
    for (const origin of [undefined, "https://untrusted.example.test:444"]) {
      const headers: Record<string, string> = { Cookie: "pingo_token=ambient", Authorization: "Bearer dummy" };
      if (origin) headers.Origin = origin;
      const result = await request(path!, { role: "PLATFORM_ADMIN", method: method!, headers, body: {} });
      assert.equal(result.status, 403);
      assert.equal(result.body.error, origin ? "REVIEW_ORIGIN_NOT_ALLOWED" : "REVIEW_ORIGIN_REQUIRED");
    }
  }
  const acceptedOrigin = await request(BASE, { role: "PLATFORM_ADMIN", method: "POST", headers: { Cookie: "pingo_token=ambient", Origin: "https://admin.example.test" }, body: {} });
  assert.equal(acceptedOrigin.status, 400);
  assert.equal(acceptedOrigin.body.error, "HOTEL_SETUP_INPUT_INVALID");
});

test("prefix parser accepts bounded large plans and emits a controlled 413 above its limit", async () => {
  const bounded = await request(BASE, { role: "PLATFORM_ADMIN", method: "POST", body: { unknown: "x".repeat(150_000) } });
  assert.equal(bounded.status, 400); // Reached strict contract validation, not global 100KB rejection.
  assert.equal(bounded.body.error, "HOTEL_SETUP_INPUT_INVALID");
  const oversized = await request(BASE, { role: "PLATFORM_ADMIN", method: "POST", body: { unknown: "x".repeat(270_000) } });
  assert.equal(oversized.status, 413);
  assert.equal(oversized.body.error, "HOTEL_SETUP_PAYLOAD_TOO_LARGE");
});

test("no activation or invitation route exists and unknown update fields cannot change organization", async () => {
  assert.equal((await request(`${BASE}/setup/activate`, { role: "PLATFORM_ADMIN", method: "POST", body: {} })).status, 404);
  assert.equal((await request(`${BASE}/setup/invite`, { role: "PLATFORM_ADMIN", method: "POST", body: {} })).status, 404);
  const result = await request(`${BASE}/setup`, { role: "PLATFORM_ADMIN", method: "PUT", body: { organizationId: "other" } });
  assert.equal(result.status, 400);
  assert.equal(result.body.issues[0].code, "UNKNOWN_FIELD");
});

test("server mounts bounded body parsing before generic parsing and dedicated auth outside dashboard routers", () => {
  const server = readFileSync(new URL("../server.ts", import.meta.url), "utf8");
  assert(server.indexOf('app.use("/api/internal/admin/hotel-setups", buildHotelSetupBodyParser())') < server.indexOf("express.json({"));
  assert(server.indexOf("app.use(buildAdminHotelSetupRouter(prisma))") < server.indexOf("app.use(dashboardRouter)"));
});
