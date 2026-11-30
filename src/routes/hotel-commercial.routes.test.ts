import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import { buildAdminHotelCommercialRouter, buildDashboardHotelCommercialRouter } from "./hotel-commercial.routes.js";
import { HotelCommercialError } from "../services/hotel-commercial.policy.js";

process.env.CI = "true";
process.env.NODE_ENV = "test";
process.env.FRONTEND_ORIGIN = "https://admin.example.test";
const ADMIN = "/api/internal/admin/hotel-setups/hotel/commercial";
const OWNER = "/api/dashboard/hotels/hotel/commercial";
type Role = "PLATFORM_ADMIN" | "ADMIN" | "ORG_ADMIN" | "MEMBER" | "CLEANER";
const now = new Date("2026-11-30T12:00:00Z");

function offer(status = "PUBLISHED") {
  return { id: "offer", organizationId: "org", hotelSetupId: "hotel", revision: 1, version: 2, status,
    currency: "USD", interval: "MONTH", pricingModel: "FIXED", fixedAmountMinor: 10000, baseAmountMinor: 0, roomUnitAmountMinor: 0,
    roomAllowance: 10, recurringDiscountMinor: 0, services: ["Platform"], oneTimeCharges: [], termsText: status === "DRAFT" ? "INTERNAL-DRAFT-TERMS" : "Published terms",
    validFrom: null, expiresAt: null, taxMode: "NONE", taxBehavior: "EXCLUSIVE", snapshotHash: status === "DRAFT" ? null : "a".repeat(64),
    recurringSubtotalMinor: 10000, recurringAmountMinor: 10000, oneTimeTotalMinor: 0, initialSubtotalMinor: 10000,
    createdByUserId: "secret-admin-id", updatedByUserId: "secret-admin-id", publishedByUserId: "secret-admin-id", acceptedByUserId: null,
    acceptedAt: null, publishedAt: status === "DRAFT" ? null : now, createdAt: now, updatedAt: now,
  };
}
function fakeDb(options: { currentRole?: Role; active?: boolean; currentOrg?: string; offers?: unknown[]; contract?: unknown } = {}) {
  const calls = { users: 0, hotels: 0, offers: 0 };
  const db = {
    dashboardUser: { findUnique: async () => { calls.users++; return { id: "actor", role: options.currentRole ?? "ORG_ADMIN", isActive: options.active ?? true,
      organizationId: options.currentOrg ?? "org", fullName: "Operator", email: "operator@example.invalid" }; } },
    hotelSetup: {
      findUnique: async ({ where }: any) => { calls.hotels++; return where.id === "hotel" ? { id: "hotel", name: "Hotel", organizationId: "org", status: "PENDING_CONNECTIONS" } : null; },
      findFirst: async ({ where }: any) => { calls.hotels++; return where.id === "hotel" && where.organizationId === "org" ? { id: "hotel", name: "Hotel", organizationId: "org", status: "PENDING_CONNECTIONS" } : null; },
    },
    hotelCommercialOffer: { findMany: async () => { calls.offers++; return options.offers ?? []; } },
    hotelBillingContract: { findUnique: async () => options.contract ?? null },
  } as unknown as PrismaClient;
  return { db, calls };
}
async function request(path: string, options: {
  role?: Role; orgId?: string; db?: PrismaClient; method?: string; body?: unknown; headers?: Record<string, string>;
  billingEnabled?: boolean;
  provider?: Parameters<typeof buildDashboardHotelCommercialRouter>[2];
} = {}) {
  const app = express(); app.use(express.json());
  if (options.role) app.use((req, _res, next) => { (req as any).user = { id: "actor", orgId: options.orgId ?? "org", role: options.role }; next(); });
  const db = options.db ?? fakeDb({ currentRole: options.role ?? "ORG_ADMIN" }).db;
  const settings = { now: () => now, billingEnabled: options.billingEnabled ?? false, automaticTaxReady: false, portalConfigured: false };
  app.use(buildAdminHotelCommercialRouter(db, settings));
  app.use(buildDashboardHotelCommercialRouter(db, settings, options.provider));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      method: options.method ?? "GET", headers: { "Content-Type": "application/json", Connection: "close", ...options.headers },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    return { status: response.status, cacheControl: response.headers.get("cache-control"), body: await response.json() as any };
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}

test("commercial routes authenticate, distinguish owner/platform roles, and recheck current active account", async () => {
  for (const path of [ADMIN, OWNER]) assert.equal((await request(path)).status, 401);
  for (const role of ["ADMIN", "ORG_ADMIN", "MEMBER", "CLEANER"] as const) {
    const stub = fakeDb({ currentRole: role });
    assert.equal((await request(ADMIN, { role, db: stub.db })).status, 403);
    assert.equal(stub.calls.users, 0);
  }
  for (const role of ["PLATFORM_ADMIN", "MEMBER", "CLEANER"] as const) assert.equal((await request(OWNER, { role })).status, 403);
  for (const path of [ADMIN, OWNER]) {
    const role = path === ADMIN ? "PLATFORM_ADMIN" : "ORG_ADMIN";
    const inactive = fakeDb({ currentRole: role, active: false });
    assert.equal((await request(path, { role, db: inactive.db })).status, 403);
    assert.equal(inactive.calls.hotels, 0);
    assert.equal((await request(path, { role, db: fakeDb({ currentRole: "MEMBER" }).db })).status, 403);
  }
});

test("owner tenant lookup hides other hotels and stale organization claims", async () => {
  const otherOrg = fakeDb({ currentOrg: "other" });
  assert.equal((await request(OWNER, { role: "ORG_ADMIN", orgId: "other", db: otherOrg.db })).status, 404);
  assert.equal(otherOrg.calls.offers, 0);
  const changedOrg = fakeDb({ currentOrg: "other" });
  assert.equal((await request(OWNER, { role: "ORG_ADMIN", db: changedOrg.db })).status, 403);
  assert.equal(changedOrg.calls.hotels, 0);
});

test("owner response excludes unpublished drafts, audit IDs and payment-provider identities", async () => {
  const accepted = { ...offer("ACCEPTED"), acceptedAt: now, acceptedByUserId: "actor" };
  const stub = fakeDb({ offers: [{ ...offer("DRAFT"), id: "draft", revision: 2 }, accepted], contract: {
    id: "contract", acceptedOffer: accepted, status: "AWAITING_PAYMENT", stripeStatus: null,
    stripeCustomerId: "cus_PRIVATE", stripeSubscriptionId: null, reviewReason: null,
    currentPeriodStart: null, currentPeriodEnd: null, cancelAtPeriodEnd: false, lastInvoiceStatus: null,
    checkoutAttempts: [{ id: "attempt", requestId: "request", status: "CREATING", expiresAt: null,
      stripeCheckoutSessionId: "cs_PRIVATE", checkoutUrl: "https://private.example.invalid/secret" }],
  } });
  const response = await request(OWNER, { role: "ORG_ADMIN", db: stub.db });
  assert.equal(response.status, 200); assert.equal(response.cacheControl, "no-store");
  assert.equal(response.body.commercial.acceptedOffer.id, "offer");
  assert.equal(response.body.commercial.draftOffer, undefined); assert.equal(response.body.commercial.history, undefined);
  for (const secret of ["INTERNAL-DRAFT-TERMS", "secret-admin-id", "cus_PRIVATE", "cs_PRIVATE", "private.example.invalid"]) assert(!JSON.stringify(response.body).includes(secret));
  assert.equal(response.body.commercial.capabilities.canCheckout, false);
  assert.equal(response.body.commercial.capabilities.blockReason, "BILLING_DISABLED");
});

test("admin can review a draft but an accepted contract disables initial-plan replacement", async () => {
  const accepted = { ...offer("ACCEPTED"), acceptedAt: now, acceptedByUserId: "owner" };
  const response = await request(ADMIN, { role: "PLATFORM_ADMIN", db: fakeDb({ currentRole: "PLATFORM_ADMIN", offers: [offer("DRAFT")], contract: {
    id: "contract", acceptedOffer: accepted, status: "ACTIVE", stripeStatus: "active", stripeCustomerId: "cus_PRIVATE", stripeSubscriptionId: "sub_PRIVATE",
    currentPeriodStart: now, currentPeriodEnd: now, cancelAtPeriodEnd: false, lastInvoiceStatus: "paid", checkoutAttempts: [],
  } }).db });
  assert.equal(response.status, 200); assert.equal(response.body.commercial.draftOffer.status, "DRAFT");
  assert.equal(response.body.commercial.capabilities.canEditDraft, true);
  assert.equal(response.body.commercial.capabilities.canPublish, false);
  assert.equal(response.body.commercial.capabilities.blockReason, "AMENDMENT_REQUIRED");
});

test("a completed Checkout without a subscription binding only permits reconciliation", async () => {
  const accepted = { ...offer("ACCEPTED"), acceptedAt: now, acceptedByUserId: "actor" };
  const response = await request(OWNER, { role: "ORG_ADMIN", billingEnabled: true, db: fakeDb({ contract: {
    id: "contract", acceptedOffer: accepted, status: "AWAITING_PAYMENT", stripeStatus: null,
    stripeCustomerId: "cus_synthetic", stripeSubscriptionId: null, reviewReason: null,
    currentPeriodStart: null, currentPeriodEnd: null, cancelAtPeriodEnd: false, lastInvoiceStatus: null,
    checkoutAttempts: [{ id: "completed", requestId: "request", status: "COMPLETED", expiresAt: now }],
  } }).db });
  assert.equal(response.status, 200);
  assert.equal(response.body.commercial.capabilities.canCheckout, false);
  assert.equal(response.body.commercial.capabilities.canReconcile, true);
  assert.equal(response.body.commercial.capabilities.blockReason, "CHECKOUT_RECONCILIATION_REQUIRED");
});

test("every cookie mutation requires a trusted origin before invoking commercial/provider work", async () => {
  const commands = [
    [ADMIN + "/offers", "POST", "PLATFORM_ADMIN"], [ADMIN + "/offers/offer", "PUT", "PLATFORM_ADMIN"],
    [ADMIN + "/offers/offer/publish", "POST", "PLATFORM_ADMIN"], [ADMIN + "/offers/offer/withdraw", "POST", "PLATFORM_ADMIN"],
    ...["accept", "checkout", "portal", "reconcile"].map(command => [OWNER + "/" + command, "POST", "ORG_ADMIN"]),
  ];
  for (const [path, method, rawRole] of commands) for (const origin of [undefined, "https://untrusted.example.invalid"]) {
    const headers: Record<string, string> = { Cookie: "pingo_token=ambient", Authorization: "Bearer dummy" };
    if (origin) headers.Origin = origin;
    const stub = fakeDb({ currentRole: rawRole as Role });
    const response = await request(path!, { method: method!, role: rawRole as Role, headers, body: {}, db: stub.db });
    assert.equal(response.status, 403); assert.equal(stub.calls.users, 0);
  }
});

test("reconcile is an explicit authenticated POST with no caller-selected Stripe object", async () => {
  let reconciliations = 0;
  const provider = {
    checkout: async () => ({ url: "https://checkout.stripe.com/synthetic", attemptId: "attempt", replayed: false }),
    portal: async () => ({ url: "https://billing.stripe.com/synthetic" }),
    reconcile: async () => { reconciliations++; return { reconciled: true }; },
  };
  const headers = { Cookie: "pingo_token=ambient", Origin: "https://admin.example.test" };
  assert.equal((await request(OWNER + "/reconcile", { method: "POST", role: "ORG_ADMIN", headers, body: { stripeSubscriptionId: "sub_other" }, provider })).status, 400);
  assert.equal(reconciliations, 0);
  const response = await request(OWNER + "/reconcile", { method: "POST", role: "ORG_ADMIN", headers, body: {}, provider });
  assert.equal(response.status, 200); assert.equal(response.body.ok, true); assert.equal(response.body.commercial.hotel.id, "hotel"); assert.equal(reconciliations, 1);
  assert.equal((await request(OWNER, { role: "ORG_ADMIN", provider })).status, 200); assert.equal(reconciliations, 1);
});

test("financial errors preserve controlled messages and do not expose unexpected provider details", async () => {
  const provider = {
    checkout: async () => { throw new HotelCommercialError(409, "HOTEL_CHECKOUT_RECONCILIATION_REQUIRED", "Revisa el intento existente."); },
    portal: async () => { throw new Error("secret payment provider detail"); },
    reconcile: async () => ({ reconciled: true }),
  };
  const typed = await request(OWNER + "/checkout", { method: "POST", role: "ORG_ADMIN", body: {}, provider });
  assert.equal(typed.status, 409); assert.equal(typed.body.error, "HOTEL_CHECKOUT_RECONCILIATION_REQUIRED");
  const unavailable = await request(OWNER + "/portal", { method: "POST", role: "ORG_ADMIN", body: {}, provider });
  assert.equal(unavailable.status, 503); assert.equal(unavailable.body.error, "HOTEL_COMMERCIAL_UNAVAILABLE");
  assert(!JSON.stringify(unavailable.body).includes("secret"));
});
