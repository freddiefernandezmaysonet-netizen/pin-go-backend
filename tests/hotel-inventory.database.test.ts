import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, before, type TestContext } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { Prisma, PrismaClient } from "@prisma/client";
import {
  createHotelSetup, getHotelSetup, submitHotelSetupStructure, updateHotelSetup,
} from "../src/services/hotel-setup.service.js";
import { promoteHotelInventory } from "../src/hotel-inventory-persistence/promotion.js";
import {
  applyHotelInventoryBooking, getHotelInventory, getHotelInventoryAvailability,
} from "../src/hotel-inventory-persistence/repository.js";
import {
  type HotelInventoryActor, type HotelInventoryPromotionInput, type PersistedHotelBookingTransition,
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
const tag = `inventory-${randomUUID()}`;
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
      assert.deepEqual(await protectedCounts(), countsBefore, "inventory operations preserve existing product/provider domains");
    }
    for (const table of ["HotelInventoryIntent", "HotelInventoryCommand", "HotelInventoryStayIdentity",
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
  for (const table of ["HotelInventory", "HotelInventoryBooking", "HotelInventoryCommand", "HotelInventoryStayIdentity", "HotelInventoryIntent"] as const) {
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

test("promotion persists one complete hotel configuration and survives a fresh client", async () => {
  const f = await promoted();
  assert.equal(f.initial.replayed, false); assert.equal(f.initial.inventoryRevision, 0);
  assert.equal(f.initial.sourceSetupVersion, f.setup.version);
  const config = f.initial.state.configuration;
  assert.deepEqual(config.scope, f.scope); assert.equal(config.rooms.length, 8); assert.equal(config.categories.length, 2);
  assert.equal(config.ratePlans.length, 4); assert.equal(config.currency, "USD"); assert.equal(config.timezone, "America/Puerto_Rico");
  assert.deepEqual(new Set(config.rooms.map(room => room.id)), new Set(f.setup.rooms.map(room => room.key)));
  assert.deepEqual(await getHotelSetup(db, admin, f.setup.id), f.setup, "promotion does not edit the preparation draft");
  const fresh = await isolatedClient(`inventory-reconnect-${randomUUID()}`);
  try { assert.deepEqual(await getHotelInventory(fresh, owner, f.scope),
    { sourceSetupVersion: f.initial.sourceSetupVersion, inventoryRevision: 0, state: f.initial.state }); }
  finally { await fresh.$disconnect(); }
  assert.deepEqual(await evidence(f.scope), { HotelInventory: 1, HotelInventoryBooking: 0,
    HotelInventoryCommand: 0, HotelInventoryStayIdentity: 0, HotelInventoryIntent: 0 });
});

test("promotion rejects stale or incomplete drafts and forged, inactive or non-platform actors", async () => {
  const f = await fixture();
  for (const actor of [owner, member, inactive, { ...owner, role: "PLATFORM_ADMIN" }, { ...admin, role: "ORG_ADMIN" },
    { ...admin, orgId: customerId }, { id: "missing-admin", role: "PLATFORM_ADMIN" }]) {
    await assert.rejects(promoteHotelInventory(db, actor, f.setup.id, f.input), code("HOTEL_INVENTORY_FORBIDDEN"));
  }
  await assert.rejects(promoteHotelInventory(db, admin, f.setup.id, { ...f.input, expectedSetupVersion: 1 }),
    code("HOTEL_INVENTORY_SETUP_VERSION_CONFLICT"));
  const draft = await fixture({ submitted: false });
  await assert.rejects(promoteHotelInventory(db, admin, draft.setup.id, draft.input), code("HOTEL_INVENTORY_SETUP_INCOMPLETE"));
  await assert.rejects(promoteHotelInventory(db, admin, f.setup.id, { ...f.input, currency: "usd" }),
    code("HOTEL_INVENTORY_PROMOTION_INPUT_INVALID"));
  await assert.rejects(promoteHotelInventory(db, admin, f.setup.id, { ...f.input,
    ratePlans: f.input.ratePlans.map(plan => ({ ...plan, categoryId: randomUUID() })) }), code("HOTEL_CONFIGURATION_INVALID"));
  assert.equal((await evidence(f.scope)).HotelInventory, 0);
  assert.equal((await evidence(draft.scope)).HotelInventory, 0);
});

test("concurrent identical promotion converges, while reused input or another promoter conflicts", { timeout: 25_000 }, async t => {
  const f = await fixture();
  const results = await blockedRace(t, f, "setup", client => promoteHotelInventory(client, admin, f.setup.id, f.input),
    client => promoteHotelInventory(client, admin, f.setup.id, { ...f.input, ratePlans: [...f.input.ratePlans].reverse(),
      channexMapping: { ...f.input.channexMapping!, roomTypes: [...f.input.channexMapping!.roomTypes].reverse(),
        ratePlans: [...f.input.channexMapping!.ratePlans].reverse() } }));
  assert.ok(results.every(result => result.status === "fulfilled"));
  assert.deepEqual(results.map(result => result.status === "fulfilled" && (result.value as { replayed: boolean }).replayed).sort(), [false, true]);
  assert.equal((await evidence(f.scope)).HotelInventory, 1);
  await assert.rejects(promoteHotelInventory(db, admin, f.setup.id, { ...f.input, currency: "EUR" }),
    code("HOTEL_INVENTORY_PROMOTION_REQUEST_CONFLICT"));
  await assert.rejects(promoteHotelInventory(db, secondAdmin, f.setup.id, f.input), code("HOTEL_INVENTORY_PROMOTION_REQUEST_CONFLICT"));
  await assert.rejects(promoteHotelInventory(db, admin, f.setup.id, { ...f.input, requestId: randomUUID() }),
    code("HOTEL_INVENTORY_ALREADY_PROMOTED"));
});

test("an edit that obtains the draft lock first fences a stale concurrent promotion", { timeout: 25_000 }, async t => {
  const f = await fixture();
  const edit = { version: f.setup.version, profile: { ...f.setup.profile, name: "Edited before promotion" },
    categories: f.setup.categories, rooms: f.setup.rooms.slice(1) };
  const results = await blockedRace(t, f, "setup", client => updateHotelSetup(client, admin, f.setup.id, edit),
    client => promoteHotelInventory(client, admin, f.setup.id, f.input));
  assert.equal(results[0]!.status, "fulfilled");
  assert.equal(results[1]!.status, "rejected");
  if (results[1]!.status === "rejected") assert.ok(code("HOTEL_INVENTORY_SETUP_VERSION_CONFLICT")(results[1]!.reason));
  assert.equal((await evidence(f.scope)).HotelInventory, 0);
  assert.equal((await getHotelSetup(db, admin, f.setup.id)).rooms.length, 7);
});

test("editing a promoted draft cannot replace its configuration, reservations or replay result", async () => {
  const f = await promoted();
  const booking = await applyHotelInventoryBooking(db, owner, f.scope, command(f, "edit-proof"));
  await updateHotelSetup(db, admin, f.setup.id, { version: f.setup.version,
    profile: { ...f.setup.profile, name: "Later preparation draft" }, categories: f.setup.categories, rooms: f.setup.rooms.slice(1) });
  const replay = await promoteHotelInventory(db, admin, f.setup.id, f.input);
  assert.equal(replay.replayed, true); assert.equal(replay.inventoryRevision, 1);
  assert.deepEqual(replay.state.configuration, f.initial.state.configuration);
  assert.deepEqual(replay.state.bookings, [booking.booking]);
  assert.equal(replay.sourceSetupVersion, f.setup.version);
});

test("one external Channex property cannot be assigned to two operational hotels", async () => {
  const a = await promoted(), b = await fixture({ organizationId: otherCustomerId });
  await assert.rejects(promoteHotelInventory(db, admin, b.setup.id,
    { ...b.input, channexMapping: a.input.channexMapping }), code("HOTEL_INVENTORY_CHANNEX_PROPERTY_CONFLICT"));
  assert.equal((await evidence(b.scope)).HotelInventory, 0);
  assert.deepEqual((await getHotelInventory(db, admin, a.scope)).state.configuration, a.initial.state.configuration);
});

test("two independent database clients cannot both reserve the last unit", { timeout: 25_000 }, async t => {
  const f = await promoted({ doubles: 1, suites: 1 });
  const inputs = [command(f, "last-left"), command(f, "last-right")];
  const results = await blockedRace(t, f, "inventory", client => applyHotelInventoryBooking(client, owner, f.scope, inputs[0]!),
    client => applyHotelInventoryBooking(client, owner, f.scope, inputs[1]!));
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  const failed = results.find(result => result.status === "rejected");
  assert.ok(failed && failed.status === "rejected" && code("HOTEL_INVENTORY_EXHAUSTED")(failed.reason));
  const snapshot = await getHotelInventory(db, owner, f.scope);
  assert.equal(snapshot.inventoryRevision, 1); assert.equal(snapshot.state.bookings.length, 1);
  assert.deepEqual(await evidence(f.scope), { HotelInventory: 1, HotelInventoryBooking: 1,
    HotelInventoryCommand: 1, HotelInventoryStayIdentity: 1, HotelInventoryIntent: 1 });
  const preview = await getHotelInventoryAvailability(db, owner, f.scope, { fromDate: ARRIVAL, toDate: DEPARTURE });
  assert.equal(preview.payload.values.find(value => value.room_type_id === f.externalDouble)?.availability, 0);
  assert.equal(preview.payload.values.find(value => value.room_type_id === f.externalSuite)?.availability, 1);
});

test("concurrent identical booking retries persist one journal and one reconciliation intent", { timeout: 25_000 }, async t => {
  const f = await promoted(), input = command(f, "retry", [stay("retry-a"), stay("retry-b")]);
  const results = await blockedRace(t, f, "inventory", client => applyHotelInventoryBooking(client, owner, f.scope, input),
    client => applyHotelInventoryBooking(client, owner, f.scope, { ...input, rooms: [...input.rooms].reverse() }));
  assert.ok(results.every(result => result.status === "fulfilled"));
  const transitions = results.map(result => (result as PromiseFulfilledResult<unknown>).value as PersistedHotelBookingTransition);
  assert.deepEqual(transitions.map(value => value.outcome).sort(), ["APPLIED", "REPLAYED"]);
  assert.ok(transitions.every(value => value.inventoryRevision === 1));
  assert.deepEqual(await evidence(f.scope), { HotelInventory: 1, HotelInventoryBooking: 1,
    HotelInventoryCommand: 1, HotelInventoryStayIdentity: 2, HotelInventoryIntent: 1 });
  await assert.rejects(applyHotelInventoryBooking(db, owner, f.scope, { ...input, rooms: [input.rooms[0]!] }), code("HOTEL_COMMAND_CONFLICT"));
  await assert.rejects(applyHotelInventoryBooking(db, owner, f.scope, { ...input, commandId: "retry-stale" }), code("HOTEL_VERSION_CONFLICT"));
  assert.equal((await getHotelInventory(db, owner, f.scope)).inventoryRevision, 1);
});

test("mutating command, scope and actor while waiting cannot change authorized source or hotel", { timeout: 25_000 }, async t => {
  const a = await promoted({ doubles: 1, suites: 1 }), b = await promoted({ organizationId: otherCustomerId });
  await applyHotelInventoryBooking(db, owner, a.scope, command(a, "mutation-existing"));
  const mutableScope = { ...a.scope }, mutableActor = { ...owner };
  const mutableCommand = { ...command(a, "mutation-overflow"), scope: mutableScope };
  const initialA = await evidence(a.scope), initialB = await evidence(b.scope);
  const results = await blockedRace(t, a, "inventory",
    client => applyHotelInventoryBooking(client, mutableActor, mutableScope, mutableCommand),
    client => getHotelInventory(client, owner, a.scope),
    () => {
      mutableCommand.source = "OTA";
      mutableScope.organizationId = b.scope.organizationId; mutableScope.hotelId = b.scope.hotelId;
      mutableActor.id = admin.id; mutableActor.role = admin.role; mutableActor.orgId = admin.orgId;
    });
  assert.equal(results[0]!.status, "rejected");
  if (results[0]!.status === "rejected") assert.ok(code("HOTEL_INVENTORY_EXHAUSTED")(results[0]!.reason));
  assert.equal(results[1]!.status, "fulfilled");
  assert.deepEqual(await evidence(a.scope), initialA);
  assert.deepEqual(await evidence(b.scope), initialB);
  assert.equal((await getHotelInventory(db, owner, a.scope)).state.bookings[0]!.source, "DIRECT");
});

test("cancellation, historical stay ownership and old replay remain durable after reconnect", async () => {
  const f = await promoted(), original = command(f, "durable", [stay("durable-a"), stay("durable-b")]);
  await applyHotelInventoryBooking(db, owner, f.scope, original);
  await applyHotelInventoryBooking(db, owner, f.scope, { ...original, commandId: "durable-reduce", expectedVersion: 1, rooms: [original.rooms[0]!] });
  const reduced = await getHotelInventoryAvailability(db, owner, f.scope, { fromDate: ARRIVAL, toDate: DEPARTURE });
  assert.equal(reduced.payload.values.find(value => value.room_type_id === f.externalDouble)?.availability, 5);
  await applyHotelInventoryBooking(db, owner, f.scope, { ...original, commandId: "durable-cancel", expectedVersion: 2, status: "CANCELLED", rooms: [] });
  const fresh = await isolatedClient(`inventory-replay-${randomUUID()}`);
  try {
    const replay = await applyHotelInventoryBooking(fresh, owner, f.scope, original);
    assert.equal(replay.outcome, "REPLAYED"); assert.equal(replay.inventoryRevision, 3);
    assert.equal(replay.booking.status, "CANCELLED"); assert.equal(replay.booking.version, 3);
    assert.deepEqual(replay.availabilityChanges, []); assert.deepEqual(replay.changedStayIds, []);
    await assert.rejects(applyHotelInventoryBooking(fresh, owner, f.scope, command(f, "thief", [stay("durable-b")])), code("HOTEL_STAY_ID_COLLISION"));
    const preview = await getHotelInventoryAvailability(fresh, owner, f.scope, { fromDate: ARRIVAL, toDate: DEPARTURE });
    assert.equal(preview.payload.values.find(value => value.room_type_id === f.externalDouble)?.availability, 6);
  } finally { await fresh.$disconnect(); }
  assert.deepEqual(await evidence(f.scope), { HotelInventory: 1, HotelInventoryBooking: 1,
    HotelInventoryCommand: 3, HotelInventoryStayIdentity: 2, HotelInventoryIntent: 3 });
});

test("inventory revision fences obsolete previews independently from configuration version", async () => {
  const f = await promoted();
  const initial = await getHotelInventoryAvailability(db, owner, f.scope,
    { fromDate: ARRIVAL, toDate: DEPARTURE, expectedInventoryRevision: 0 });
  assert.equal(initial.inventoryRevision, 0); assert.equal(initial.configurationVersion, 1);
  await applyHotelInventoryBooking(db, owner, f.scope, command(f, "revision"));
  await assert.rejects(getHotelInventoryAvailability(db, owner, f.scope,
    { fromDate: ARRIVAL, toDate: DEPARTURE, expectedInventoryRevision: 0 }), code("HOTEL_INVENTORY_REVISION_CONFLICT"));
  const current = await getHotelInventoryAvailability(db, owner, f.scope,
    { fromDate: ARRIVAL, toDate: DEPARTURE, expectedInventoryRevision: 1 });
  assert.equal(current.configurationVersion, 1); assert.equal(current.inventoryRevision, 1);
});

test("scope and current database permissions govern reads, writes and OTA admission", async () => {
  const a = await promoted(), b = await promoted({ organizationId: otherCustomerId });
  assert.deepEqual(a.initial.state.configuration.categories, b.initial.state.configuration.categories);
  assert.deepEqual(a.initial.state.configuration.rooms, b.initial.state.configuration.rooms);
  for (const actor of [outsider, inactive, member, { ...owner, role: "PLATFORM_ADMIN" }, { ...owner, orgId: otherCustomerId }]) {
    await assert.rejects(getHotelInventory(db, actor, a.scope), code("HOTEL_INVENTORY_FORBIDDEN"));
    await assert.rejects(applyHotelInventoryBooking(db, actor, a.scope, command(a, "forbidden")), code("HOTEL_INVENTORY_FORBIDDEN"));
  }
  await assert.rejects(getHotelInventory(db, admin, { ...a.scope, organizationId: otherCustomerId }), code("HOTEL_INVENTORY_NOT_FOUND"));
  await assert.rejects(applyHotelInventoryBooking(db, admin, b.scope, command(a, "scope-cross")), code("HOTEL_SCOPE_MISMATCH"));
  await assert.rejects(applyHotelInventoryBooking(db, owner, a.scope, command(a, "owner-ota", undefined, { source: "OTA" })), code("HOTEL_INVENTORY_FORBIDDEN"));
  await db.dashboardUser.update({ where: { id: owner.id }, data: { isActive: false } });
  try { await assert.rejects(getHotelInventory(db, owner, a.scope), code("HOTEL_INVENTORY_FORBIDDEN")); }
  finally { await db.dashboardUser.update({ where: { id: owner.id }, data: { isActive: true } }); }
  const sameIdA = command(a, "same-booking", [stay("same-stay")]), sameIdB = command(b, "same-booking", [stay("same-stay")]);
  await applyHotelInventoryBooking(db, owner, a.scope, sameIdA);
  await applyHotelInventoryBooking(db, outsider, b.scope, sameIdB);
  assert.equal((await getHotelInventory(db, owner, a.scope)).inventoryRevision, 1);
  assert.equal((await getHotelInventory(db, outsider, b.scope)).inventoryRevision, 1);
});

test("an accepted OTA overflow is stored with its deficit and owner cannot impersonate that source", async () => {
  const f = await promoted({ doubles: 1, suites: 1 });
  await applyHotelInventoryBooking(db, owner, f.scope, command(f, "direct-last"));
  const ota = command(f, "ota-overflow", undefined, { source: "OTA" });
  await assert.rejects(applyHotelInventoryBooking(db, owner, f.scope, ota), code("HOTEL_INVENTORY_FORBIDDEN"));
  const accepted = await applyHotelInventoryBooking(db, admin, f.scope, ota);
  assert.equal(accepted.inventoryRevision, 2); assert.equal(accepted.booking.source, "OTA");
  const preview = await getHotelInventoryAvailability(db, owner, f.scope, { fromDate: ARRIVAL, toDate: DEPARTURE });
  assert.equal(preview.payload.values.find(value => value.room_type_id === f.externalDouble)?.availability, 0);
  assert.deepEqual(preview.overbookings, [
    { categoryId: categoryDouble, date: ARRIVAL, overbookedUnits: 1 },
    { categoryId: categoryDouble, date: "2030-06-02", overbookedUnits: 1 },
  ]);
  assert.equal((await getHotelInventory(db, owner, f.scope)).state.bookings.length, 2);
});

test("an intent insertion failure rolls back the booking, journal, identities and revision atomically", async () => {
  const f = await promoted(), input = command(f, "atomic"), failing = await isolatedClient(`inventory-failure-${randomUUID()}`);
  try {
    await db.$executeRawUnsafe(`CREATE FUNCTION hotel_inventory_test_reject_intent() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW."hotelId" = current_setting('pingo_inventory_test.fail_hotel', true) THEN
          RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'SYNTHETIC_INVENTORY_INTENT_FAILURE';
        END IF;
        RETURN NEW;
      END $$`);
    await db.$executeRawUnsafe(`CREATE TRIGGER hotel_inventory_test_reject_intent BEFORE INSERT ON "HotelInventoryIntent"
      FOR EACH ROW EXECUTE FUNCTION hotel_inventory_test_reject_intent()`);
    await failing.$queryRaw`SELECT set_config('pingo_inventory_test.fail_hotel', ${f.scope.hotelId}, false)`;
    const baseline = await evidence(f.scope);
    await assert.rejects(applyHotelInventoryBooking(failing, owner, f.scope, input), sqlError("P0001"));
    assert.deepEqual(await evidence(f.scope), baseline);
    assert.equal((await getHotelInventory(db, owner, f.scope)).inventoryRevision, 0);
    await failing.$queryRaw`SELECT set_config('pingo_inventory_test.fail_hotel', '', false)`;
    await applyHotelInventoryBooking(failing, owner, f.scope, input);
    const saved = await getHotelInventory(db, owner, f.scope), savedEvidence = await evidence(f.scope);
    await failing.$queryRaw`SELECT set_config('pingo_inventory_test.fail_hotel', ${f.scope.hotelId}, false)`;
    await assert.rejects(applyHotelInventoryBooking(failing, owner, f.scope,
      { ...input, commandId: "atomic-cancel", expectedVersion: 1, status: "CANCELLED", rooms: [] }), sqlError("P0001"));
    assert.deepEqual(await getHotelInventory(db, owner, f.scope), saved);
    assert.deepEqual(await evidence(f.scope), savedEvidence);
  } finally {
    await failing.$disconnect();
    await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS hotel_inventory_test_reject_intent ON "HotelInventoryIntent"');
    await db.$executeRawUnsafe("DROP FUNCTION IF EXISTS hotel_inventory_test_reject_intent()");
  }
});

test("composite database relations reject hotel and booking references from another scope", async () => {
  const a = await promoted(), b = await promoted({ organizationId: otherCustomerId });
  await applyHotelInventoryBooking(db, owner, a.scope, command(a, "fk-booking"));
  await assert.rejects(db.$executeRaw`INSERT INTO "HotelInventoryBooking"
    ("organizationId", "hotelId", "bookingId", "version", "source", "status", "rooms", "updatedAt")
    VALUES (${b.scope.organizationId}, ${a.scope.hotelId}, 'cross-hotel', 1, 'DIRECT', 'CANCELLED', '[]'::jsonb, CURRENT_TIMESTAMP)`, sqlError("23503"));
  await assert.rejects(db.$executeRaw`INSERT INTO "HotelInventoryStayIdentity"
    ("organizationId", "hotelId", "stayId", "bookingId")
    VALUES (${b.scope.organizationId}, ${b.scope.hotelId}, 'foreign-stay', 'fk-booking')`, sqlError("23503"));
  assert.equal((await evidence(b.scope)).HotelInventoryBooking, 0);
  assert.equal((await evidence(b.scope)).HotelInventoryStayIdentity, 0);
});

test("an unmapped hotel persists internally but cannot produce externally addressed availability", async () => {
  const f = await promoted({ mapped: false });
  await applyHotelInventoryBooking(db, owner, f.scope, command(f, "unmapped"));
  assert.equal((await getHotelInventory(db, owner, f.scope)).state.bookings.length, 1);
  await assert.rejects(getHotelInventoryAvailability(db, owner, f.scope,
    { fromDate: ARRIVAL, toDate: DEPARTURE }), code("HOTEL_MAPPING_INCOMPLETE"));
});
