import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import {
  createHotelSetup,
  getHotelSetup,
  HotelSetupError,
  listHotelSetups,
  searchHotelSetupOrganizations,
  submitHotelSetupStructure,
  updateHotelSetup,
} from "../src/services/hotel-setup.service.js";

const databaseUrl = process.env.HOTEL_SETUP_TEST_DATABASE_URL;
type Setup = Awaited<ReturnType<typeof getHotelSetup>>;

function editOf(item: Setup) {
  return { version: item.version, profile: item.profile, categories: item.categories, rooms: item.rooms };
}

function errorWith(status: number, code?: string) {
  return (error: unknown) => error instanceof HotelSetupError && error.status === status && (!code || error.code === code);
}

function databaseError(code: string) {
  return (error: unknown) => Boolean(error && typeof error === "object" && "code" in error && error.code === code);
}

test("managed hotel setup: real PostgreSQL isolation, atomic preparation and concurrency", {
  skip: !databaseUrl,
  timeout: 60_000,
}, async t => {
  // Never fall back to DATABASE_URL: this suite writes only to an explicitly
  // selected disposable localhost database with the exact test name.
  const url = new URL(databaseUrl!);
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol));
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
  assert.equal(url.pathname, "/pingo_hotel_setup_test");
  const db = new PrismaClient({ datasources: { db: { url: databaseUrl! } } });
  const marker = `hotel-test-${randomUUID()}`;
  const organizationIds = new Set<string>();
  t.after(async () => {
    try {
      const fixtureOrganizations = await db.organization.findMany({
        where: { name: { startsWith: marker } }, select: { id: true },
      });
      fixtureOrganizations.forEach(row => organizationIds.add(row.id));
      const ids = [...organizationIds];
      const setups = await db.hotelSetup.findMany({ where: { organizationId: { in: ids } }, select: { id: true } });
      const setupIds = setups.map(row => row.id);
      await db.hotelSetupActivity.deleteMany({ where: { hotelSetupId: { in: setupIds } } });
      await db.hotelSetupRoom.deleteMany({ where: { hotelSetupId: { in: setupIds } } });
      await db.hotelSetupCategory.deleteMany({ where: { hotelSetupId: { in: setupIds } } });
      await db.hotelSetup.deleteMany({ where: { organizationId: { in: ids } } });
      await db.property.deleteMany({ where: { organizationId: { in: ids } } });
      await db.dashboardUser.deleteMany({ where: { organizationId: { in: ids } } });
      await db.organization.deleteMany({ where: { id: { in: ids } } });
    } finally { await db.$disconnect(); }
  });

  const organization = async (suffix: string) => {
    const row = await db.organization.create({ data: { name: `${marker}-${suffix}` } });
    organizationIds.add(row.id);
    return row;
  };
  const platform = await organization("platform");
  const customer = await organization("customer");
  const otherCustomer = await organization("other-customer");
  const admin = await db.dashboardUser.create({ data: {
    organizationId: platform.id, email: `${marker}-admin@example.invalid`,
    passwordHash: "synthetic-hash-never-a-login", fullName: "Synthetic Pin&Go admin", role: "PLATFORM_ADMIN",
  } });
  const host = await db.dashboardUser.create({ data: {
    organizationId: customer.id, email: `${marker}-host@example.invalid`,
    passwordHash: "synthetic-hash-never-a-login", role: "ORG_ADMIN",
  } });
  const inactive = await db.dashboardUser.create({ data: {
    organizationId: platform.id, email: `${marker}-inactive@example.invalid`,
    passwordHash: "synthetic-hash-never-a-login", role: "PLATFORM_ADMIN", isActive: false,
  } });
  const actor = { id: admin.id, role: "PLATFORM_ADMIN" };
  const sentinel = await db.property.create({ data: {
    organizationId: customer.id, name: "Existing property must remain unchanged", status: "ACTIVE",
  } });
  const baselineProperty = await db.property.findUniqueOrThrow({ where: { id: sentinel.id } });
  const operationalCounts = async () => ({
    properties: await db.property.count(), reservations: await db.reservation.count(),
    locks: await db.lock.count(), access: await db.accessGrant.count(),
    subscriptions: await db.subscription.count(), invitations: await db.organizationInvitation.count(),
    cards: await db.nfcCard.count(), assignments: await db.nfcAssignment.count(),
    connections: await db.pmsConnection.count(), distribution: await db.distributionProperty.count(),
  });
  const baselineCounts = await operationalCounts();
  const inputFor = <T extends { id: string } | { name: string }>(org: T) => {
    const categoryKey = randomUUID();
    return {
      clientRequestId: randomUUID(), organization: org,
      profile: {
        name: `${marker}-hotel`, address1: "1 Synthetic Street", city: "San Juan", region: "PR",
        country: "Puerto Rico", postalCode: "00901", timezone: "America/Puerto_Rico",
        checkInTime: "15:00", checkOutTime: "11:00", ownerName: "Synthetic Hotel Owner",
        ownerEmail: "synthetic-owner@example.invalid",
      },
      categories: [{ key: categoryKey, name: "Standard", capacity: 2 }],
      rooms: [
        { key: randomUUID(), label: "101", categoryKey, floor: "1" },
        { key: randomUUID(), label: "102", categoryKey, floor: "1" },
      ],
    };
  };
  let item!: Setup;

  await t.test("current database role and active status govern every admin operation", async () => {
    const request = inputFor({ id: customer.id });
    for (const denied of [
      { id: host.id, role: "PLATFORM_ADMIN" },
      { id: inactive.id, role: "PLATFORM_ADMIN" },
      { id: "missing-user", role: "PLATFORM_ADMIN" },
      { id: admin.id, role: "ORG_ADMIN" },
    ]) {
      await assert.rejects(createHotelSetup(db, denied, request), errorWith(403));
      await assert.rejects(listHotelSetups(db, denied, {}), errorWith(403));
      await assert.rejects(searchHotelSetupOrganizations(db, denied, { query: marker }), errorWith(403));
      await assert.rejects(getHotelSetup(db, denied, "unreachable-id"), errorWith(403));
      await assert.rejects(updateHotelSetup(db, denied, "unreachable-id", {}), errorWith(403));
      await assert.rejects(submitHotelSetupStructure(db, denied, "unreachable-id", {}), errorWith(403));
    }
    await db.dashboardUser.update({ where: { id: admin.id }, data: { role: "MEMBER" } });
    await assert.rejects(listHotelSetups(db, actor, {}), errorWith(403));
    await db.dashboardUser.update({ where: { id: admin.id }, data: { role: "PLATFORM_ADMIN" } });
    assert.equal(await db.hotelSetup.count({ where: { organizationId: customer.id } }), 0);
  });

  await t.test("concurrent creation retries create one organization, setup and audit event", async () => {
    const request = inputFor({ name: `${marker}-new-customer` });
    const attempts = await Promise.all([
      createHotelSetup(db, actor, request), createHotelSetup(db, actor, request),
    ]);
    assert.equal(attempts[0].item.id, attempts[1].item.id);
    assert.deepEqual(attempts.map(attempt => attempt.replayed).sort(), [false, true]);
    item = attempts[0].item;
    organizationIds.add(item.organization.id);
    assert.equal(item.status, "PREPARING");
    assert.equal(item.version, 1);
    assert.equal(item.activity.length, 1);
    assert.equal(item.activity[0].action, "CREATED");
    assert.equal(item.activity[0].actorUserId, admin.id);
    assert.equal(item.validationIssues.length, 0);
    assert.equal(await db.organization.count({ where: { name: request.organization.name } }), 1);
    const newOrganization = await db.organization.findUniqueOrThrow({ where: { id: item.organization.id } });
    assert.equal(newOrganization.publicBookingEnabled, false);
    assert.equal(newOrganization.pinAIEnabled, false);
    assert.equal(newOrganization.stripeCustomerId, null);
    assert.equal(newOrganization.stripeConnectAccountId, null);
    assert.equal(await db.dashboardUser.count({ where: { organizationId: item.organization.id } }), 0);
    assert.equal("requestFingerprint" in item, false);
    await assert.rejects(createHotelSetup(db, actor, {
      ...request, profile: { ...request.profile, name: "A different request" },
    }), errorWith(409, "HOTEL_SETUP_REQUEST_CONFLICT"));
    assert.equal(await db.hotelSetupActivity.count({ where: { hotelSetupId: item.id } }), 1);
  });

  await t.test("ordinary existing organizations retain identity and missing organizations cannot be invented", async () => {
    const existing = await createHotelSetup(db, actor, inputFor({ id: customer.id }));
    assert.equal(existing.item.organization.id, customer.id);
    assert.equal((await db.organization.findUniqueOrThrow({ where: { id: customer.id } })).name, customer.name);
    await assert.rejects(createHotelSetup(db, actor, inputFor({ id: "does-not-exist" })),
      errorWith(404, "HOTEL_SETUP_ORGANIZATION_NOT_FOUND"));
    const organizations = await searchHotelSetupOrganizations(db, actor, { query: marker });
    assert.ok(organizations.some(row => row.id === customer.id));
    assert.ok(organizations.every(row => Object.keys(row).sort().join() === "id,name,slug"));
  });

  await t.test("an incomplete plan saves as preparation and cannot advance", async () => {
    const request = inputFor({ id: customer.id });
    const incomplete = await createHotelSetup(db, actor, {
      ...request, profile: { name: "Incomplete hotel" }, rooms: [],
    });
    assert.equal(incomplete.item.status, "PREPARING");
    assert.ok(incomplete.item.validationIssues.length > 0);
    await assert.rejects(submitHotelSetupStructure(db, actor, incomplete.item.id, { version: 1 }),
      errorWith(409, "HOTEL_SETUP_STRUCTURE_INCOMPLETE"));
    const persisted = await getHotelSetup(db, actor, incomplete.item.id);
    assert.equal(persisted.version, 1);
    assert.equal(persisted.activity.length, 1);
  });

  await t.test("duplicate labels normalize case, Unicode and whitespace before any write", async () => {
    const before = await getHotelSetup(db, actor, item.id);
    await assert.rejects(updateHotelSetup(db, actor, item.id, {
      ...editOf(before), rooms: [
        { ...before.rooms[0], label: "Room  A" },
        { ...before.rooms[1], label: " room a " },
      ],
    }), errorWith(400, "HOTEL_SETUP_INPUT_INVALID"));
    await assert.rejects(updateHotelSetup(db, actor, item.id, {
      ...editOf(before), rooms: [
        { ...before.rooms[0], label: "101" },
        { ...before.rooms[1], label: "１０１" },
      ],
    }), errorWith(400, "HOTEL_SETUP_INPUT_INVALID"));
    assert.deepEqual(await getHotelSetup(db, actor, item.id), before);
  });

  await t.test("valid maximum-length names survive Unicode lowercase expansion in stored uniqueness keys", async () => {
    const request = inputFor({ id: customer.id });
    request.categories[0].name = "İ".repeat(120);
    request.rooms[0].label = "İ".repeat(40);
    const created = await createHotelSetup(db, actor, request);
    const category = await db.hotelSetupCategory.findFirstOrThrow({ where: { hotelSetupId: created.item.id } });
    const room = await db.hotelSetupRoom.findFirstOrThrow({ where: { hotelSetupId: created.item.id, key: request.rooms[0].key } });
    assert.equal(category.name.length, 120);
    assert.equal(category.nameKey.length, 240);
    assert.equal(room.label.length, 40);
    assert.equal(room.labelKey.length, 80);
  });

  await t.test("rooms cannot reference a category belonging to another setup, including direct SQL writes", async () => {
    const foreign = await createHotelSetup(db, actor, inputFor({ id: otherCustomer.id }));
    const before = await getHotelSetup(db, actor, item.id);
    await assert.rejects(updateHotelSetup(db, actor, item.id, {
      ...editOf(before), rooms: [{ ...before.rooms[0], categoryKey: foreign.item.categories[0].key }],
    }), errorWith(400, "HOTEL_SETUP_INPUT_INVALID"));
    await assert.rejects(db.hotelSetupRoom.create({ data: {
      hotelSetupId: item.id, key: randomUUID(), label: "Foreign room", labelKey: "foreign room",
      categoryKey: foreign.item.categories[0].key, position: 2,
    } }), databaseError("P2003"));
    await assert.rejects(db.hotelSetupRoom.create({ data: {
      hotelSetupId: item.id, key: randomUUID(), label: "101", labelKey: "101",
      categoryKey: before.categories[0].key, position: 2,
    } }), databaseError("P2002"));
    assert.deepEqual(await getHotelSetup(db, actor, item.id), before);
    assert.equal(await db.hotelSetupRoom.count({ where: { hotelSetupId: foreign.item.id } }), 2);
  });

  await t.test("organization ownership and activation cannot be changed through preparation payloads", async () => {
    const before = await getHotelSetup(db, actor, item.id);
    for (const extra of [{ organizationId: otherCustomer.id }, { organization: { id: otherCustomer.id } }, { status: "ACTIVE" }]) {
      await assert.rejects(updateHotelSetup(db, actor, item.id, { ...editOf(before), ...extra }),
        errorWith(400, "HOTEL_SETUP_INPUT_INVALID"));
    }
    await assert.rejects(submitHotelSetupStructure(db, actor, item.id, { version: before.version, status: "ACTIVE" }),
      errorWith(400, "HOTEL_SETUP_INPUT_INVALID"));
    assert.deepEqual(await getHotelSetup(db, actor, item.id), before);
  });

  await t.test("submission records structural readiness; a later edit returns to preparation", async () => {
    const initialIds = await db.hotelSetupRoom.findMany({ where: { hotelSetupId: item.id }, select: { id: true, key: true }, orderBy: { key: "asc" } });
    item = await submitHotelSetupStructure(db, actor, item.id, { version: item.version });
    assert.equal(item.status, "PENDING_CONNECTIONS");
    assert.equal(item.version, 2);
    assert.equal(item.activity[0].action, "STRUCTURE_SUBMITTED");
    const retry = await submitHotelSetupStructure(db, actor, item.id, { version: item.version });
    assert.equal(retry.version, item.version);
    assert.equal(retry.activity.length, item.activity.length);
    const rooms = [{ ...item.rooms[0], label: "102" }, { ...item.rooms[1], label: "101" }];
    item = await updateHotelSetup(db, actor, item.id, { ...editOf(item), rooms });
    assert.equal(item.status, "PREPARING");
    assert.equal(item.version, 3);
    assert.equal(item.activity[0].action, "UPDATED");
    assert.deepEqual(await db.hotelSetupRoom.findMany({ where: { hotelSetupId: item.id }, select: { id: true, key: true }, orderBy: { key: "asc" } }), initialIds);
    assert.deepEqual(item.rooms.map(room => room.label), ["102", "101"]);
  });

  await t.test("concurrent saves allow one version winner with a complete atomic room plan", async () => {
    const before = await getHotelSetup(db, actor, item.id);
    const writes = ["Alpha", "Beta"].map(name => updateHotelSetup(db, actor, item.id, {
      ...editOf(before), profile: { ...before.profile, name },
      rooms: before.rooms.map(room => ({ ...room, floor: name })),
    }));
    const results = await Promise.allSettled(writes);
    const successes = results.filter((result): result is PromiseFulfilledResult<Setup> => result.status === "fulfilled");
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    assert.equal(successes.length, 1);
    assert.equal(failures.length, 1);
    assert.ok(errorWith(409, "HOTEL_SETUP_VERSION_CONFLICT")(failures[0].reason));
    item = await getHotelSetup(db, actor, item.id);
    assert.equal(item.version, before.version + 1);
    assert.equal(item.profile.name, successes[0].value.profile.name);
    assert.ok(item.rooms.every(room => room.floor === item.profile.name));
    assert.equal(item.activity.length, before.activity.length + 1);
    assert.equal(await db.hotelSetupActivity.count({ where: { hotelSetupId: item.id, version: item.version } }), 1);
  });

  await t.test("a database failure rolls back a new organization and the whole setup transaction", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const fn = `hotel_test_failure_${suffix}`;
    const rejectedName = `${marker}-rejected`;
    const request = inputFor({ name: `${marker}-rollback-customer` });
    request.profile.name = rejectedName;
    await db.$executeRawUnsafe(`CREATE FUNCTION "${fn}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."name" = '${rejectedName}' THEN RAISE EXCEPTION 'Synthetic transaction rollback verification'; END IF; RETURN NEW; END; $$`);
    await db.$executeRawUnsafe(`CREATE TRIGGER "${fn}" AFTER INSERT ON "HotelSetup" FOR EACH ROW EXECUTE FUNCTION "${fn}"()`);
    try {
      await assert.rejects(createHotelSetup(db, actor, request));
      assert.equal(await db.organization.count({ where: { name: request.organization.name } }), 0);
      assert.equal(await db.hotelSetup.count({ where: { clientRequestId: request.clientRequestId } }), 0);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER "${fn}" ON "HotelSetup"`);
      await db.$executeRawUnsafe(`DROP FUNCTION "${fn}"()`);
    }
    const retried = await createHotelSetup(db, actor, request);
    organizationIds.add(retried.item.organization.id);
    assert.equal(retried.replayed, false);
    assert.equal(retried.item.activity.length, 1);
  });

  await t.test("paginated listings do not duplicate hotels and preparation creates no operational records", async () => {
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const page = await listHotelSetups(db, actor, { limit: "2", ...(cursor ? { cursor } : {}) });
      for (const row of page.items) { assert.equal(seen.has(row.id), false); seen.add(row.id); }
      cursor = page.nextCursor;
    } while (cursor);
    assert.ok(seen.has(item.id));
    assert.deepEqual(await operationalCounts(), baselineCounts);
    assert.deepEqual(await db.property.findUniqueOrThrow({ where: { id: sentinel.id } }), baselineProperty);
  });
});
