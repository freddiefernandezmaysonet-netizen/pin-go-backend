import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, type TestContext } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { Prisma, PrismaClient } from "@prisma/client";
import {
  createHotelSetup, submitHotelSetupStructure,
} from "../src/services/hotel-setup.service.js";
import { promoteHotelInventory } from "../src/hotel-inventory-persistence/promotion.js";
import {
  applyHotelInventoryBooking, getHotelInventory,
} from "../src/hotel-inventory-persistence/repository.js";
import {
  type HotelInventoryActor, type HotelInventoryPromotionInput,
} from "../src/hotel-inventory-persistence/model.js";
import { type HotelBookedRoom, type HotelBookingCommand, type HotelScope } from "../src/hotel-inventory/model.js";
import { assertHotelInventoryTestConnection, assertHotelInventoryTestEnvironment } from "./hotel-inventory-test-guard.js";

// No skip and no production fallback: this suite must be launched explicitly by
// its disposable PostgreSQL runner or with the same guarded local environment.
const databaseUrl = assertHotelInventoryTestEnvironment(process.env);
const db = new PrismaClient({ datasources: { db: { url: databaseUrl } }, log: [] });
const ARRIVAL = "2030-06-01", DEPARTURE = "2030-06-03";
const categoryDouble = randomUUID(), categorySuite = randomUUID();
const doubleKeys = Array.from({ length: 6 }, () => randomUUID());
const suiteKeys = Array.from({ length: 2 }, () => randomUUID());
const tag = `stay-proposals-${randomUUID()}`;
const organizationIds: string[] = [];
let platformId: string, customerId: string, otherCustomerId: string;
let admin: HotelInventoryActor, secondAdmin: HotelInventoryActor, owner: HotelInventoryActor;
let outsider: HotelInventoryActor, inactive: HotelInventoryActor, member: HotelInventoryActor;
let sentinelId: string, sentinelBefore: unknown, countsBefore: Record<string, number>;
const code = (expected: string) => (error: unknown) => Boolean(error && typeof error === "object" &&
  "code" in error && error.code === expected);
const sqlError = (expected: string) => (error: unknown) => error instanceof Prisma.PrismaClientKnownRequestError &&
  error.code === "P2010" && error.meta?.code === expected;

async function protectedCounts() {
  return { properties: await db.property.count(), reservations: await db.reservation.count(),
    locks: await db.lock.count(), grants: await db.accessGrant.count(), cards: await db.nfcCard.count(),
    subscriptions: await db.subscription.count(), distribution: await db.distributionProperty.count(),
    messages: await db.messageDeliveryReceipt.count() };
}

before(async () => {
  await assertHotelInventoryTestConnection(db);
  async function org(suffix: string) {
    const row = await db.organization.create({ data: { name: `${tag}-${suffix}` } });
    organizationIds.push(row.id); return row.id;
  }
  platformId = await org("platform"); customerId = await org("customer"); otherCustomerId = await org("other-customer");
  async function actor(organizationId: string, suffix: string, role: "PLATFORM_ADMIN" | "ORG_ADMIN" | "MEMBER", isActive = true) {
    const row = await db.dashboardUser.create({ data: { organizationId, role, isActive,
      email: `${tag}-${suffix}@example.invalid`, passwordHash: "synthetic-not-a-login" } });
    return { id: row.id, role, orgId: organizationId };
  }
  admin = await actor(platformId, "admin", "PLATFORM_ADMIN");
  secondAdmin = await actor(platformId, "admin-two", "PLATFORM_ADMIN");
  owner = await actor(customerId, "owner", "ORG_ADMIN");
  outsider = await actor(otherCustomerId, "other-owner", "ORG_ADMIN");
  inactive = await actor(platformId, "inactive", "PLATFORM_ADMIN", false);
  member = await actor(customerId, "member", "MEMBER");
  const sentinel = await db.property.create({ data: { organizationId: customerId,
    name: "Synthetic existing STR sentinel", status: "ACTIVE" } });
  sentinelId = sentinel.id;
  sentinelBefore = await db.property.findUniqueOrThrow({ where: { id: sentinelId } });
  countsBefore = await protectedCounts();
});

after(async () => {
  try {
    if (!organizationIds.length) return;
    await assertHotelInventoryTestConnection(db);
    if (sentinelId) {
      assert.deepEqual(await db.property.findUniqueOrThrow({ where: { id: sentinelId } }), sentinelBefore);
      assert.deepEqual(await protectedCounts(), countsBefore, "staff proposals preserve existing product/provider domains");
    }
    for (const table of ["HotelStayProposalCommand", "HotelStayProposal", "HotelStayPlan", "HotelStayChange", "HotelInventoryIntent", "HotelInventoryCommand", "HotelInventoryStayIdentity",
      "HotelInventoryBooking", "HotelInventory"] as const) {
      await db.$executeRaw(Prisma.sql`DELETE FROM ${Prisma.raw(`"${table}"`)} WHERE "organizationId" IN (${Prisma.join(organizationIds)})`);
    }
    const hotelIds = (await db.hotelSetup.findMany({ where: { organizationId: { in: organizationIds } }, select: { id: true } })).map(row => row.id);
    await db.hotelSetupActivity.deleteMany({ where: { hotelSetupId: { in: hotelIds } } });
    await db.hotelSetupRoom.deleteMany({ where: { hotelSetupId: { in: hotelIds } } });
    await db.hotelSetupCategory.deleteMany({ where: { hotelSetupId: { in: hotelIds } } });
    await db.hotelSetup.deleteMany({ where: { organizationId: { in: organizationIds } } });
    await db.property.deleteMany({ where: { organizationId: { in: organizationIds } } });
    await db.dashboardUser.deleteMany({ where: { organizationId: { in: organizationIds } } });
    await db.organization.deleteMany({ where: { id: { in: organizationIds } } });
  } finally { await db.$disconnect(); }
});

async function fixture(options: { doubles?: number; suites?: number; organizationId?: string; submitted?: boolean; mapped?: boolean } = {}) {
  const organizationId = options.organizationId ?? customerId;
  const created = await createHotelSetup(db, admin, { clientRequestId: randomUUID(), organization: { id: organizationId },
    profile: { name: `Synthetic hotel ${randomUUID()}`, address1: "1 Synthetic Street", city: "San Juan", region: "PR",
      country: "Puerto Rico", postalCode: "00901", timezone: "America/Puerto_Rico", checkInTime: "15:00", checkOutTime: "11:00",
      ownerName: "Synthetic Owner", ownerEmail: "synthetic-owner@example.invalid" },
    categories: [{ key: categoryDouble, name: "Doble", capacity: 2 }, { key: categorySuite, name: "Suite", capacity: 4 }],
    rooms: [
      ...doubleKeys.slice(0, options.doubles ?? 6).map((key, index) => ({ key, categoryKey: categoryDouble, label: String(101 + index), floor: "1" })),
      ...suiteKeys.slice(0, options.suites ?? 2).map((key, index) => ({ key, categoryKey: categorySuite, label: String(201 + index), floor: "2" })),
    ],
  });
  const setup = options.submitted === false ? created.item :
    await submitHotelSetupStructure(db, admin, created.item.id, { version: created.item.version });
  const scope: HotelScope = { organizationId, hotelId: setup.id };
  const propertyId = randomUUID(), externalDouble = randomUUID(), externalSuite = randomUUID();
  const input: HotelInventoryPromotionInput = { requestId: randomUUID(), expectedSetupVersion: setup.version, currency: "USD",
    ratePlans: [
      { id: "double-flexible", categoryId: categoryDouble, title: "Doble — Flexible", sellMode: "per_room", occupancy: 2 },
      { id: "double-non-refundable", categoryId: categoryDouble, title: "Doble — No reembolsable", sellMode: "per_room", occupancy: 2 },
      { id: "suite-flexible", categoryId: categorySuite, title: "Suite — Flexible", sellMode: "per_room", occupancy: 4 },
      { id: "suite-non-refundable", categoryId: categorySuite, title: "Suite — No reembolsable", sellMode: "per_room", occupancy: 4 },
    ],
    ...(options.mapped === false ? {} : { channexMapping: {
      propertyId,
      roomTypes: [{ categoryId: categoryDouble, propertyId, roomTypeId: externalDouble },
        { categoryId: categorySuite, propertyId, roomTypeId: externalSuite }],
      ratePlans: [
        { ratePlanId: "double-flexible", propertyId, roomTypeId: externalDouble, externalRatePlanId: randomUUID() },
        { ratePlanId: "double-non-refundable", propertyId, roomTypeId: externalDouble, externalRatePlanId: randomUUID() },
        { ratePlanId: "suite-flexible", propertyId, roomTypeId: externalSuite, externalRatePlanId: randomUUID() },
        { ratePlanId: "suite-non-refundable", propertyId, roomTypeId: externalSuite, externalRatePlanId: randomUUID() },
      ],
    } }),
  };
  return { setup, scope, input, externalDouble, externalSuite };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function promoted(options: Parameters<typeof fixture>[0] = {}) {
  const f = await fixture(options);
  const initial = await promoteHotelInventory(db, admin, f.setup.id, f.input);
  return { ...f, initial };
}
function stay(id: string, overrides: Partial<HotelBookedRoom> = {}): HotelBookedRoom {
  return { id, categoryId: categoryDouble, ratePlanId: "double-flexible", arrivalDate: ARRIVAL,
    departureDate: DEPARTURE, occupants: 2, ...overrides };
}
function command(f: Fixture, bookingId: string, rooms = [stay(`${bookingId}-stay`)], overrides: Partial<HotelBookingCommand> = {}): HotelBookingCommand {
  return { commandId: `${bookingId}-create`, scope: f.scope, expectedVersion: 0, bookingId,
    source: "DIRECT", status: "CONFIRMED", rooms, ...overrides };
}
async function evidence(scope: HotelScope) {
  const result: Record<string, number> = {};
  for (const table of ["HotelInventory", "HotelInventoryBooking", "HotelInventoryCommand", "HotelInventoryStayIdentity", "HotelInventoryIntent", "HotelStayPlan", "HotelStayChange"] as const) {
    const [row] = await db.$queryRaw<Array<{ count: number }>>(Prisma.sql`SELECT count(*)::integer AS count FROM ${Prisma.raw(`"${table}"`)}
      WHERE "organizationId" = ${scope.organizationId} AND "hotelId" = ${scope.hotelId}`);
    result[table] = row!.count;
  }
  return result;
}
async function isolatedClient(name: string) {
  const url = new URL(databaseUrl); url.searchParams.set("connection_limit", "1");
  const client = new PrismaClient({ datasources: { db: { url: url.toString() } }, log: [] });
  await assertHotelInventoryTestConnection(client);
  await client.$queryRaw`SELECT set_config('application_name', ${name}, false)`;
  return client;
}
function deferred() {
  let resolve!: () => void, reject!: (error: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** Hold the actual PostgreSQL parent row; observe both separate backend PIDs
 * waiting before release. The race does not depend on a Promise.all timing guess. */
async function blockedRace(t: TestContext, f: Fixture, kind: "inventory" | "setup",
  first: (client: PrismaClient) => Promise<unknown>, second: (client: PrismaClient) => Promise<unknown>,
  beforeRelease?: () => void) {
  const marker = randomUUID();
  const names = [`inventory-left-${marker}`, `inventory-right-${marker}`];
  const blocker = await isolatedClient(`inventory-blocker-${marker}`);
  const left = await isolatedClient(names[0]!), right = await isolatedClient(names[1]!);
  const acquired = deferred(), release = deferred();
  const held = blocker.$transaction(async tx => {
    if (kind === "inventory") await tx.$queryRaw`SELECT "hotelId" FROM "HotelInventory"
      WHERE "organizationId" = ${f.scope.organizationId} AND "hotelId" = ${f.scope.hotelId} FOR UPDATE`;
    else await tx.$queryRaw`SELECT "id" FROM "HotelSetup" WHERE "id" = ${f.scope.hotelId} FOR UPDATE`;
    acquired.resolve(); await release.promise;
  }, { timeout: 15_000 });
  held.catch(acquired.reject);
  const operations: Array<Promise<PromiseSettledResult<unknown>>> = [];
  const settle = (work: () => Promise<unknown>) => work().then(
    value => ({ status: "fulfilled" as const, value }), reason => ({ status: "rejected" as const, reason }));
  async function waitForBlocked(expected: number) {
    const limit = Date.now() + 5_000;
    while (Date.now() < limit) {
      const rows = await db.$queryRaw<Array<{ pid: number }>>(Prisma.sql`SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND application_name IN (${Prisma.join(names)}) AND wait_event_type = 'Lock'`);
      if (rows.length === expected) {
        assert.equal(new Set(rows.map(row => row.pid)).size, expected);
        return rows.map(row => row.pid);
      }
      await pause(10);
    }
    throw new Error(`Expected ${expected} independent PostgreSQL backends waiting on the ${kind} row`);
  }
  try {
    await acquired.promise;
    operations.push(settle(() => first(left)));
    await waitForBlocked(1);
    operations.push(settle(() => second(right)));
    const waitingPids = await waitForBlocked(2);
    t.diagnostic(JSON.stringify({ barrier: kind, independentBlockedBackends: waitingPids.length }));
    beforeRelease?.();
    release.resolve(); await held;
    return await Promise.all(operations);
  } finally {
    release.resolve();
    await Promise.allSettled([held, ...operations]);
    await Promise.all([blocker.$disconnect(), left.$disconnect(), right.$disconnect()]);
  }
}

// Separate fixtures preserve inventory and stay-change regression suites.
// Neither setup nor cleanup touches a provider or a non-disposable database.
export { db, ARRIVAL, DEPARTURE, categoryDouble, categorySuite, doubleKeys, suiteKeys,
  admin, secondAdmin, owner, outsider, inactive, member, customerId, otherCustomerId,
  fixture, promoted, stay, command, evidence, isolatedClient, blockedRace, code, sqlError };
export type { Fixture };
