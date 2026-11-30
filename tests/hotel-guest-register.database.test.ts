import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import express from "express";
import { PrismaClient } from "@prisma/client";
import { createHotelSetup, submitHotelSetupStructure, updateHotelSetup } from "../src/services/hotel-setup.service.js";
import {
  createHotelGuestStay, getGuestHotelRegister, submitGuestHotelRegister, getOwnerHotelGuestRegister,
  reviseOwnerHotelGuestRegister, exportOwnerHotelGuestRegister, listOwnerHotelGuestRegister,
  listAdminHotelGuestRegister, lookupAdminHotelGuestReservation, setHotelGuestStayCapture,
  HotelGuestRegisterServiceError,
} from "../src/services/hotel-guest-register.service.js";
import { buildHotelGuestRegisterBodyParser, buildHotelGuestRegisterRouter } from "../src/routes/hotel-guest-register.routes.js";
import { getAuthCookieName } from "../src/lib/auth.js";
import { buildGuestHotelRegisterRouter } from "../src/routes/guest-hotel-register.routes.js";
import { buildHotelGuestRegisterFormBodyParser, withHotelGuestRegisterFormCors } from "../src/middleware/hotel-guest-register-form.js";
import { exportHotelGuestRegisterCsv } from "../src/services/hotel-guest-register.policy.js";

const databaseUrl = process.env.HOTEL_GUEST_REGISTER_TEST_DATABASE_URL;
const NOW = new Date("2030-06-10T16:00:00.000Z");
const options = { now: () => NOW };
const errorCode = (code: string) => (error: unknown) => error instanceof HotelGuestRegisterServiceError && error.code === code;
const databaseError = (code: string) => (error: unknown) => Boolean(error && typeof error === "object" && "code" in error && error.code === code);

test("hotel guest register: persisted scope, immutable history, concurrency and API", { skip: !databaseUrl, timeout: 90_000 }, async t => {
  const parsed = new URL(databaseUrl!);
  assert.ok(["postgres:", "postgresql:"].includes(parsed.protocol));
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname));
  assert.equal(parsed.pathname, "/pingo_hotel_guest_register_test");
  const db = new PrismaClient({ datasources: { db: { url: databaseUrl! } } });
  const marker = `register-${randomUUID()}`;
  const orgs: string[] = [], guestPeople: string[] = [];
  t.after(async () => {
    try {
      // This dedicated, explicitly named disposable DB is the sole target. Truncate
      // does not relax the immutable UPDATE/DELETE triggers in application code.
      await db.$executeRawUnsafe('TRUNCATE TABLE "HotelGuestRegisterRevision", "HotelGuestStayActivity", "HotelGuestStay"');
      await db.guestStayLink.deleteMany({ where: { reservation: { property: { organizationId: { in: orgs } } } } });
      await db.guestPerson.deleteMany({ where: { id: { in: guestPeople } } });
      await db.reservation.deleteMany({ where: { property: { organizationId: { in: orgs } } } });
      await db.hotelSetupActivity.deleteMany({ where: { hotelSetup: { organizationId: { in: orgs } } } });
      await db.hotelSetupRoom.deleteMany({ where: { hotelSetup: { organizationId: { in: orgs } } } });
      await db.hotelSetupCategory.deleteMany({ where: { hotelSetup: { organizationId: { in: orgs } } } });
      await db.hotelSetup.deleteMany({ where: { organizationId: { in: orgs } } });
      await db.property.deleteMany({ where: { organizationId: { in: orgs } } });
      await db.dashboardUser.deleteMany({ where: { organizationId: { in: orgs } } });
      await db.organization.deleteMany({ where: { id: { in: orgs } } });
    } finally { await db.$disconnect(); }
  });
  async function organization(suffix: string) {
    const row = await db.organization.create({ data: { name: `${marker}-${suffix}` } }); orgs.push(row.id); return row;
  }
  const platform = await organization("platform"), customer = await organization("customer"), other = await organization("other");
  const admin = await db.dashboardUser.create({ data: { organizationId: platform.id, email: `${marker}-admin@example.invalid`, passwordHash: "synthetic", role: "PLATFORM_ADMIN" } });
  const owner = await db.dashboardUser.create({ data: { organizationId: customer.id, email: `${marker}-owner@example.invalid`, passwordHash: "synthetic", role: "ORG_ADMIN" } });
  const outsider = await db.dashboardUser.create({ data: { organizationId: other.id, email: `${marker}-other@example.invalid`, passwordHash: "synthetic", role: "ORG_ADMIN" } });
  const adminActor = { id: admin.id, role: "PLATFORM_ADMIN" }, ownerActor = { id: owner.id, role: "ORG_ADMIN", orgId: customer.id };
  const property = await db.property.create({ data: { organizationId: customer.id, name: "Synthetic room source", status: "ACTIVE", maxGuests: 4 } });
  const foreignProperty = await db.property.create({ data: { organizationId: other.id, name: "Other organization source", status: "ACTIVE" } });
  async function hotel(name: string, organizationId = customer.id) {
    const categoryKey = randomUUID(), roomKey = randomUUID();
    const created = await createHotelSetup(db, adminActor, { clientRequestId: randomUUID(), organization: { id: organizationId },
      profile: { name, address1: "1 Synthetic Street", city: "San Juan", region: "PR", country: "Puerto Rico", postalCode: "00901",
        timezone: "America/Puerto_Rico", checkInTime: "15:00", checkOutTime: "11:00", ownerName: "Synthetic owner", ownerEmail: "owner@example.invalid" },
      categories: [{ key: categoryKey, name: "Double", capacity: 2 }], rooms: [{ key: roomKey, label: "101", categoryKey, floor: "1" }] });
    return submitHotelSetupStructure(db, adminActor, created.item.id, { version: created.item.version });
  }
  const firstHotel = await hotel("Synthetic hotel one"), secondHotel = await hotel("Synthetic hotel two"), foreignHotel = await hotel("Synthetic other hotel", other.id);
  let serial = 0;
  async function reservation(propertyId = property.id) {
    serial++;
    return db.reservation.create({ data: { propertyId, reservationNumber: `${marker}-${serial}`, guestName: "Synthetic Guest", adults: 2, children: 0,
      checkIn: new Date("2030-06-11T19:00:00.000Z"), checkOut: new Date("2030-06-14T15:00:00.000Z"),
      guestToken: `${marker}-token-${serial}`, guestTokenExpiresAt: new Date("2030-06-15T00:00:00.000Z"),
      externalProvider: "CHANNEX", externalId: `${marker}-ota-${serial}`, paymentState: "NONE", status: "ACTIVE" } });
  }
  const associationInput = (reservationId: string, setup = firstHotel) => ({ requestId: randomUUID(), setupVersion: setup.version, reservationId,
    roomKey: setup.rooms[0]!.key, jurisdictionCode: "US-PR" });
  const guests = [{ fullName: "Synthetic One", residentialAddress: "123 Example Street, San Juan, PR" },
    { fullName: "Synthetic Two", residentialAddress: "456 Example Street, Ponce, PR" }];
  const capture = (extra = {}) => ({ requestId: randomUUID(), expectedVersion: 0, guests, ...extra });
  const originalReservation = await reservation();
  const originalReservationBefore = await db.reservation.findUniqueOrThrow({ where: { id: originalReservation.id } });
  let stayId: string;
  let firstCapture: ReturnType<typeof capture>;

  await t.test("current database roles and organization scope govern association and lookup", async () => {
    await assert.rejects(createHotelGuestStay(db, { id: owner.id, role: "PLATFORM_ADMIN" }, firstHotel.id, associationInput(originalReservation.id)));
    await assert.rejects(listOwnerHotelGuestRegister(db, { ...ownerActor, orgId: other.id }, firstHotel.id), errorCode("HOTEL_OWNER_REQUIRED"));
    await assert.rejects(listOwnerHotelGuestRegister(db, { id: outsider.id, role: "ORG_ADMIN", orgId: other.id }, firstHotel.id), errorCode("HOTEL_NOT_FOUND"));
    const lookup = await lookupAdminHotelGuestReservation(db, adminActor, firstHotel.id, { reference: originalReservation.reservationNumber });
    assert.equal(lookup.reservation.id, originalReservation.id);
    const foreignReservation = await reservation(foreignProperty.id);
    await assert.rejects(lookupAdminHotelGuestReservation(db, adminActor, firstHotel.id, { reference: foreignReservation.id }), errorCode("REGISTER_RESERVATION_NOT_FOUND"));
    await assert.rejects(createHotelGuestStay(db, adminActor, firstHotel.id, associationInput(foreignReservation.id)), errorCode("REGISTER_RESERVATION_NOT_FOUND"));
  });
  await t.test("same association request converges under concurrency and preserves hotel preparation", async () => {
    const input = associationInput(originalReservation.id);
    const results = await Promise.all([createHotelGuestStay(db, adminActor, firstHotel.id, input), createHotelGuestStay(db, adminActor, firstHotel.id, input)]);
    stayId = results[0]!.item.id;
    assert.equal(results[1]!.item.id, stayId);
    assert.deepEqual(results.map(row => row.replayed).sort(), [false, true]);
    assert.equal(await db.hotelGuestStay.count({ where: { reservationId: originalReservation.id } }), 1);
    assert.equal(await db.hotelGuestStayActivity.count({ where: { stayId } }), 1);
    const savedSetup = await db.hotelSetup.findUniqueOrThrow({ where: { id: firstHotel.id } });
    assert.equal(savedSetup.version, firstHotel.version);
    assert.equal(savedSetup.status, "PENDING_CONNECTIONS");
    await assert.rejects(createHotelGuestStay(db, adminActor, firstHotel.id, { ...input, roomKey: randomUUID() }), errorCode("REGISTER_REQUEST_CONFLICT"));
    await assert.rejects(createHotelGuestStay(db, adminActor, secondHotel.id, associationInput(originalReservation.id, secondHotel)), errorCode("REGISTER_RESERVATION_ALREADY_LINKED"));
  });
  await t.test("scope and room checks reject stale setup, another hotel's room and excess occupancy", async () => {
    const row = await reservation();
    await assert.rejects(createHotelGuestStay(db, adminActor, firstHotel.id, { ...associationInput(row.id), setupVersion: 1 }), errorCode("REGISTER_SETUP_VERSION_CONFLICT"));
    await assert.rejects(createHotelGuestStay(db, adminActor, firstHotel.id, { ...associationInput(row.id), roomKey: secondHotel.rooms[0]!.key }), errorCode("REGISTER_ROOM_NOT_FOUND"));
    await db.reservation.update({ where: { id: row.id }, data: { adults: 3 } });
    await assert.rejects(createHotelGuestStay(db, adminActor, firstHotel.id, associationInput(row.id)), errorCode("REGISTER_ROOM_CAPACITY_EXCEEDED"));
  });
  await t.test("composite FKs reject cross-organization/property/reservation binding even outside service", async () => {
    const row = await reservation(), foreignRow = await reservation(foreignProperty.id);
    const sample = await db.hotelGuestStay.findUniqueOrThrow({ where: { id: stayId! } });
    const fresh = { ...sample, id: randomUUID(), reservationId: row.id, requestId: randomUUID() };
    await assert.rejects(db.hotelGuestStay.create({ data: { ...fresh, organizationId: other.id } }), databaseError("P2003"));
    await assert.rejects(db.hotelGuestStay.create({ data: { ...fresh, hotelSetupId: foreignHotel.id } }), databaseError("P2003"));
    await assert.rejects(db.hotelGuestStay.create({ data: { ...fresh, reservationId: foreignRow.id } }), databaseError("P2003"));
  });
  await t.test("OTA NONE payment can submit concurrently without touching reservation identity/access/payment", async () => {
    const pending = await getGuestHotelRegister(db, originalReservation.guestToken!, options);
    assert.equal(pending.state, "PENDING"); assert.equal(pending.currentStay.occupantCount, 2);
    firstCapture = capture();
    const results = await Promise.all([submitGuestHotelRegister(db, originalReservation.guestToken!, firstCapture, options), submitGuestHotelRegister(db, originalReservation.guestToken!, firstCapture, options)]);
    assert.deepEqual(results.map(row => row.replayed).sort(), [false, true]);
    assert.equal(results[0]!.documentVersion, 1);
    assert.equal(await db.hotelGuestRegisterRevision.count({ where: { stayId: stayId! } }), 1);
    assert.deepEqual(await db.reservation.findUniqueOrThrow({ where: { id: originalReservation.id } }), originalReservationBefore);
  });
  await t.test("corrections are immutable and concurrent stale versions produce one winner", async () => {
    const first = await getOwnerHotelGuestRegister(db, ownerActor, firstHotel.id, stayId!);
    const make = () => capture({ expectedVersion: 1, correctionReason: "Corrected address" });
    const contenders = await Promise.allSettled([submitGuestHotelRegister(db, originalReservation.guestToken!, make(), options), submitGuestHotelRegister(db, originalReservation.guestToken!, make(), options)]);
    assert.equal(contenders.filter(row => row.status === "fulfilled").length, 1);
    const rejected = contenders.find(row => row.status === "rejected") as PromiseRejectedResult;
    assert.ok(errorCode("REGISTER_VERSION_CONFLICT")(rejected.reason));
    const old = await getOwnerHotelGuestRegister(db, ownerActor, firstHotel.id, stayId!, { version: "1" });
    assert.deepEqual(old.item.snapshot, first.item.snapshot);
    const replay = await submitGuestHotelRegister(db, originalReservation.guestToken!, firstCapture!, options);
    assert.equal(replay.replayed, true); assert.equal(replay.savedVersion, 1); assert.equal(replay.documentVersion, 2);
    await assert.rejects(submitGuestHotelRegister(db, originalReservation.guestToken!, { ...firstCapture!, guests: [guests[0]] }, options), errorCode("REGISTER_REQUEST_CONFLICT"));
  });
  await t.test("guest command cannot add client authority, identity files or incomplete occupant coverage", async () => {
    for (const invalid of [capture({ expectedVersion: 2, correctionReason: "Invalid scope", hotelId: secondHotel.id }),
      capture({ expectedVersion: 2, correctionReason: "Missing occupant", guests: [guests[0]] }),
      capture({ expectedVersion: 2, correctionReason: "Identity upload", guests: [{ ...guests[0], passportNumber: "unwanted" }, guests[1]] })]) {
      await assert.rejects(submitGuestHotelRegister(db, originalReservation.guestToken!, invalid, options));
    }
    assert.equal(await db.hotelGuestRegisterRevision.count({ where: { stayId: stayId! } }), 2);
  });
  await t.test("database denies archive or activity mutation and identity reassignment", async () => {
    const revision = await db.hotelGuestRegisterRevision.findFirstOrThrow({ where: { stayId: stayId! } });
    await assert.rejects(db.hotelGuestRegisterRevision.update({ where: { id: revision.id }, data: { snapshot: {} } }));
    await assert.rejects(db.hotelGuestRegisterRevision.delete({ where: { id: revision.id } }));
    const activity = await db.hotelGuestStayActivity.findFirstOrThrow({ where: { stayId: stayId! } });
    await assert.rejects(db.hotelGuestStayActivity.update({ where: { id: activity.id }, data: { action: "CAPTURE_DISABLED" } }));
    await assert.rejects(db.hotelGuestStayActivity.delete({ where: { id: activity.id } }));
    await assert.rejects(db.hotelGuestStay.update({ where: { id: stayId! }, data: { hotelSetupId: secondHotel.id } }));
    await assert.rejects(db.reservation.update({ where: { id: originalReservation.id }, data: { propertyId: foreignProperty.id } }));
    await assert.rejects(db.property.update({ where: { id: property.id }, data: { organizationId: other.id } }));
    await assert.rejects(db.reservation.delete({ where: { id: originalReservation.id } }));
  });
  await t.test("disabled capture remains readable/exportable by owner and config audit is versioned", async () => {
    const off = await setHotelGuestStayCapture(db, adminActor, firstHotel.id, stayId!, { configVersion: 1, isEnabled: false });
    assert.equal(off.item.state, "DISABLED"); assert.equal(off.item.configVersion, 2);
    await assert.rejects(getGuestHotelRegister(db, originalReservation.guestToken!, options), errorCode("REGISTER_NOT_AVAILABLE"));
    await assert.rejects(setHotelGuestStayCapture(db, adminActor, firstHotel.id, stayId!, { configVersion: 1, isEnabled: true }), errorCode("REGISTER_CONFIG_VERSION_CONFLICT"));
    const exported = await exportOwnerHotelGuestRegister(db, ownerActor, firstHotel.id, stayId!, { version: "1" });
    assert.equal(exported.version, 1); assert.ok(exported.csv.includes('"Synthetic One"'));
    await setHotelGuestStayCapture(db, adminActor, firstHotel.id, stayId!, { configVersion: 2, isEnabled: true });
    const audit = await db.hotelGuestStayActivity.findMany({ where: { stayId: stayId! }, orderBy: { version: "asc" } });
    assert.deepEqual(audit.map(row => row.action), ["CREATED", "CAPTURE_DISABLED", "CAPTURE_ENABLED"]);
  });
  await t.test("same-organization other hotel and revoked owner cannot inspect or export", async () => {
    await assert.rejects(getOwnerHotelGuestRegister(db, ownerActor, secondHotel.id, stayId!), errorCode("REGISTER_NOT_FOUND"));
    await assert.rejects(exportOwnerHotelGuestRegister(db, ownerActor, secondHotel.id, stayId!), errorCode("REGISTER_NOT_FOUND"));
    await db.dashboardUser.update({ where: { id: owner.id }, data: { isActive: false } });
    await assert.rejects(getOwnerHotelGuestRegister(db, ownerActor, firstHotel.id, stayId!), errorCode("HOTEL_OWNER_REQUIRED"));
    await db.dashboardUser.update({ where: { id: owner.id }, data: { isActive: true } });
  });
  await t.test("invalid, expired, inactive, ended and revoked-link tokens disclose no register", async () => {
    await assert.rejects(getGuestHotelRegister(db, "unknown-token", options), errorCode("REGISTER_NOT_AVAILABLE"));
    for (const patch of [{ guestTokenExpiresAt: NOW }, { cancelledAt: NOW }, { status: "CANCELLED" as const }, { checkOut: NOW }]) {
      await db.reservation.update({ where: { id: originalReservation.id }, data: patch });
      await assert.rejects(getGuestHotelRegister(db, originalReservation.guestToken!, options), errorCode("REGISTER_NOT_AVAILABLE"));
      await db.reservation.update({ where: { id: originalReservation.id }, data: { guestTokenExpiresAt: originalReservation.guestTokenExpiresAt, cancelledAt: null, status: "ACTIVE", checkOut: originalReservation.checkOut } });
    }
    const person = await db.guestPerson.create({ data: { displayName: "Synthetic guest" } }); guestPeople.push(person.id);
    const link = await db.guestStayLink.create({ data: { guestPersonId: person.id, reservationId: originalReservation.id, revokedAt: NOW } });
    await assert.rejects(getGuestHotelRegister(db, originalReservation.guestToken!, options), errorCode("REGISTER_NOT_AVAILABLE"));
    await db.guestStayLink.update({ where: { id: link.id }, data: { revokedAt: null } });
    await db.property.update({ where: { id: property.id }, data: { status: "INACTIVE" } });
    await assert.rejects(getGuestHotelRegister(db, originalReservation.guestToken!, options), errorCode("REGISTER_NOT_AVAILABLE"));
    await db.property.update({ where: { id: property.id }, data: { status: "ACTIVE" } });
  });
  await t.test("reservation date/count changes flag a pending update while prior export is stable", async () => {
    const old = await exportOwnerHotelGuestRegister(db, ownerActor, firstHotel.id, stayId!, { version: "1" });
    await db.reservation.update({ where: { id: originalReservation.id }, data: { adults: 1, checkOut: new Date("2030-06-15T15:00:00.000Z") } });
    const view = await getGuestHotelRegister(db, originalReservation.guestToken!, options);
    assert.equal(view.state, "NEEDS_UPDATE"); assert.equal(view.needsUpdate, true);
    assert.equal((await exportOwnerHotelGuestRegister(db, ownerActor, firstHotel.id, stayId!, { version: "1" })).csv, old.csv);
    await db.reservation.update({ where: { id: originalReservation.id }, data: { adults: 2, checkOut: originalReservation.checkOut } });
  });
  await t.test("invalid later occupancy preserves archive and configuration while blocking new capture", async () => {
    const before = await getOwnerHotelGuestRegister(db, ownerActor, firstHotel.id, stayId!);
    const originalCsv = await exportOwnerHotelGuestRegister(db, ownerActor, firstHotel.id, stayId!, { version: "1" });
    try {
      for (const adults of [0, 51]) {
        await db.reservation.update({ where: { id: originalReservation.id }, data: { adults } });
        const retained = await getOwnerHotelGuestRegister(db, ownerActor, firstHotel.id, stayId!);
        assert.equal(retained.item.currentStay, null); assert.equal(retained.item.sourceIssue, "REGISTER_OCCUPANT_COUNT_INVALID");
        assert.equal(retained.item.needsUpdate, true); assert.equal(retained.item.state, "NEEDS_UPDATE");
        assert.equal(retained.item.canRevise, false); assert.equal(retained.item.canConfirmDates, false);
        assert.deepEqual(retained.item.snapshot, before.item.snapshot); assert.deepEqual(retained.item.history, before.item.history);
        for (const listed of [await listOwnerHotelGuestRegister(db, ownerActor, firstHotel.id),
          await listAdminHotelGuestRegister(db, adminActor, firstHotel.id)]) {
          const item = listed.items.find(row => row.id === stayId!);
          assert.ok(item); assert.equal(item.currentStay, null); assert.equal(item.sourceIssue, "REGISTER_OCCUPANT_COUNT_INVALID");
        }
        assert.equal((await exportOwnerHotelGuestRegister(db, ownerActor, firstHotel.id, stayId!, { version: "1" })).csv, originalCsv.csv);
        const disabled = await setHotelGuestStayCapture(db, adminActor, firstHotel.id, stayId!, {
          configVersion: retained.item.configVersion, isEnabled: false,
        });
        assert.equal(disabled.item.state, "DISABLED"); assert.equal(disabled.item.sourceIssue, "REGISTER_OCCUPANT_COUNT_INVALID");
        const persisted = await db.hotelGuestStay.findUniqueOrThrow({ where: { id: stayId! } });
        assert.equal(persisted.isEnabled, false); assert.equal(persisted.configVersion, retained.item.configVersion + 1);
        assert.equal((await db.hotelGuestStayActivity.findUniqueOrThrow({ where: { stayId_version: {
          stayId: stayId!, version: persisted.configVersion,
        } } })).action, "CAPTURE_DISABLED");
        const enabled = await setHotelGuestStayCapture(db, adminActor, firstHotel.id, stayId!, {
          configVersion: disabled.item.configVersion, isEnabled: true,
        });
        assert.equal(enabled.item.state, "NEEDS_UPDATE"); assert.equal(enabled.item.canRevise, false);
        await assert.rejects(getGuestHotelRegister(db, originalReservation.guestToken!, options), errorCode("REGISTER_OCCUPANT_COUNT_INVALID"));
        const command = capture({ expectedVersion: before.item.documentVersion, correctionReason: "Invalid current occupancy" });
        await assert.rejects(submitGuestHotelRegister(db, originalReservation.guestToken!, command, options), errorCode("REGISTER_OCCUPANT_COUNT_INVALID"));
        await assert.rejects(reviseOwnerHotelGuestRegister(db, ownerActor, firstHotel.id, stayId!, command, options), errorCode("REGISTER_OCCUPANT_COUNT_INVALID"));
        assert.equal(await db.hotelGuestRegisterRevision.count({ where: { stayId: stayId! } }), before.item.documentVersion);
      }
    } finally {
      await db.reservation.update({ where: { id: originalReservation.id }, data: { adults: originalReservation.adults } });
    }
  });
  await t.test("owner actual dates are independent, cannot be future, and participate in idempotency", async () => {
    const base = { requestId: randomUUID(), expectedVersion: 2, correctionReason: "Confirmed actual arrival", arrival: { localDate: "2030-06-10", basis: "CONFIRMED" } };
    await assert.rejects(reviseOwnerHotelGuestRegister(db, ownerActor, firstHotel.id, stayId!, { ...base, arrival: { localDate: "2030-06-11", basis: "CONFIRMED" } }, options), errorCode("REGISTER_CONFIRMED_DATE_INVALID"));
    const { arrival: _arrival, ...departureOnly } = base;
    await assert.rejects(reviseOwnerHotelGuestRegister(db, ownerActor, firstHotel.id, stayId!, { ...departureOnly, departure: { localDate: "2030-06-10", basis: "CONFIRMED" } }, options), errorCode("REGISTER_ARRIVAL_CONFIRMATION_REQUIRED"));
    const saved = await reviseOwnerHotelGuestRegister(db, ownerActor, firstHotel.id, stayId!, base, options);
    assert.equal(saved.item.canConfirmDates, true);
    assert.equal(saved.item.snapshot!.stay.arrival.basis, "CONFIRMED");
    assert.equal((await reviseOwnerHotelGuestRegister(db, ownerActor, firstHotel.id, stayId!, base, options)).replayed, true);
    await assert.rejects(reviseOwnerHotelGuestRegister(db, ownerActor, firstHotel.id, stayId!, { ...base, arrival: { localDate: "2030-06-09", basis: "CONFIRMED" } }, options), errorCode("REGISTER_REQUEST_CONFLICT"));
    assert.equal((await db.reservation.findUniqueOrThrow({ where: { id: originalReservation.id } })).checkIn.toISOString(), originalReservation.checkIn.toISOString());
  });
  await t.test("canceled stays retain archive and allow corrections without fabricating arrival", async () => {
    await db.reservation.update({ where: { id: originalReservation.id }, data: { status: "CANCELLED", cancelledAt: NOW } });
    const saved = await reviseOwnerHotelGuestRegister(db, ownerActor, firstHotel.id, stayId!, capture({ expectedVersion: 3, correctionReason: "Corrected archived spelling" }), options);
    assert.equal(saved.item.documentVersion, 4);
    assert.equal(saved.item.canRevise, true); assert.equal(saved.item.canConfirmDates, false);
    await assert.rejects(reviseOwnerHotelGuestRegister(db, ownerActor, firstHotel.id, stayId!, capture({ expectedVersion: 4, correctionReason: "Invalid new arrival", arrival: { localDate: "2030-06-10", basis: "CONFIRMED" } }), options), errorCode("REGISTER_RESERVATION_INACTIVE"));
    assert.equal((await exportOwnerHotelGuestRegister(db, ownerActor, firstHotel.id, stayId!, { version: "1" })).version, 1);
    await db.reservation.update({ where: { id: originalReservation.id }, data: { status: "ACTIVE", cancelledAt: null } });
  });
  await t.test("editing/removing the draft room cannot delete its captured documentary evidence", async () => {
    const secondRoom = { key: randomUUID(), label: "202", categoryKey: firstHotel.categories[0]!.key, floor: "2" };
    await updateHotelSetup(db, adminActor, firstHotel.id, { version: firstHotel.version, profile: firstHotel.profile, categories: firstHotel.categories, rooms: [secondRoom] });
    assert.equal(await db.hotelSetupRoom.count({ where: { hotelSetupId: firstHotel.id, key: firstHotel.rooms[0]!.key } }), 0);
    const retained = await getOwnerHotelGuestRegister(db, ownerActor, firstHotel.id, stayId!);
    assert.equal(retained.item.roomLabel, "101"); assert.equal(retained.item.documentVersion, 4);
    assert.equal(retained.item.history.length, 4);
  });
  await t.test("revision cap rejects new writes while original idempotent retries remain available", async () => {
    const row = await reservation();
    const bound = await createHotelGuestStay(db, adminActor, secondHotel.id, associationInput(row.id, secondHotel));
    const first = capture();
    await submitGuestHotelRegister(db, row.guestToken!, first, options);
    for (let expectedVersion = 1; expectedVersion < 100; expectedVersion++) {
      await reviseOwnerHotelGuestRegister(db, ownerActor, secondHotel.id, bound.item.id,
        { requestId: randomUUID(), expectedVersion, correctionReason: "Synthetic bounded-history exercise" }, options);
    }
    const full = await getOwnerHotelGuestRegister(db, ownerActor, secondHotel.id, bound.item.id);
    assert.equal(full.item.documentVersion, 100); assert.equal(full.item.canRevise, false);
    await assert.rejects(submitGuestHotelRegister(db, row.guestToken!, capture({ expectedVersion: 100, correctionReason: "Over limit" }), options), errorCode("REGISTER_REVISION_LIMIT_REACHED"));
    const replay = await submitGuestHotelRegister(db, row.guestToken!, first, options);
    assert.equal(replay.replayed, true); assert.equal(replay.documentVersion, 100); assert.equal(replay.savedVersion, 1);
  });
  await t.test("real OTA HTML form persists through null-origin CSRF flow and owner exports that revision", async () => {
    const row = await reservation();
    const bound = await createHotelGuestStay(db, adminActor, secondHotel.id, associationInput(row.id, secondHotel));
    const before = await db.reservation.findUniqueOrThrow({ where: { id: row.id } });
    const previousCi = process.env.CI, previousNodeEnv = process.env.NODE_ENV;
    process.env.CI = "true"; process.env.NODE_ENV = "test";
    let normalCorsCalls = 0;
    const app = express();
    app.use(withHotelGuestRegisterFormCors((req, res, next) => {
      normalCorsCalls++;
      if (req.get("origin") === "null") { res.status(403).end(); return; }
      next();
    }));
    app.use(buildHotelGuestRegisterFormBodyParser());
    app.use(buildHotelGuestRegisterBodyParser());
    // The actual guest router calls actual Prisma-backed services; no load/save override.
    app.use(buildGuestHotelRegisterRouter(db));
    app.use("/api/dashboard", (req, _res, next) => { (req as express.Request & { user: unknown }).user = ownerActor; next(); });
    app.use(buildHotelGuestRegisterRouter(db));
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const path = `/guest/hotel-register/${row.guestToken!}?lang=es`;
      const opened = await fetch(base + path), html = await opened.text();
      assert.equal(opened.status, 200); assert.match(opened.headers.get("cache-control")!, /no-store/);
      const setCookie = opened.headers.get("set-cookie")!;
      assert.match(setCookie, /^__Host-pingo-hotel-register=/); assert.match(setCookie, /HttpOnly/);
      assert.match(setCookie, /Secure/); assert.match(setCookie, /SameSite=Strict/);
      const cookie = setCookie.split(";")[0]!;
      const hidden = (name: string) => {
        const value = new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1];
        assert.ok(value, `Missing hidden ${name}`); return value;
      };
      const entered = [{ fullName: "Form Guest One", residentialAddress: "10 Calle Ejemplo, San Juan, PR" },
        { fullName: "Form Guest Two", residentialAddress: "20 Calle Ñ, Apt. 2\nPonce, PR" }];
      const body = new URLSearchParams({ csrf: hidden("csrf"), requestId: hidden("requestId"), expectedVersion: hidden("expectedVersion"),
        fullName_0: entered[0]!.fullName, residentialAddress_0: entered[0]!.residentialAddress,
        fullName_1: entered[1]!.fullName, residentialAddress_1: entered[1]!.residentialAddress });
      const beforeCors = normalCorsCalls;
      const submitted = await fetch(base + path, { method: "POST", redirect: "manual", headers: {
        "content-type": "application/x-www-form-urlencoded", origin: "null", cookie,
      }, body });
      assert.equal(submitted.status, 303); assert.equal(normalCorsCalls, beforeCors);
      const redirect = submitted.headers.get("location")!; assert.match(redirect, /saved=1/);
      const completed = await fetch(base + redirect, { headers: { cookie } });
      assert.equal(completed.status, 200); assert.match(await completed.text(), /Los datos del registro se guardaron/);
      const saved = await getGuestHotelRegister(db, row.guestToken!, options);
      assert.equal(saved.documentVersion, 1); assert.deepEqual(saved.latestSnapshot!.guests, entered);
      assert.equal(saved.latestSnapshot!.actor.kind, "GUEST"); assert.equal(saved.latestSnapshot!.actor.reference, row.id);
      const exported = await fetch(`${base}/api/dashboard/hotels/${secondHotel.id}/guest-register/${bound.item.id}/export.csv?version=1`);
      assert.equal(exported.status, 200); assert.equal(exported.headers.get("x-guest-stay-id"), bound.item.id);
      assert.equal(exported.headers.get("x-guest-register-version"), "1");
      assert.equal(await exported.text(), exportHotelGuestRegisterCsv(saved.latestSnapshot!));
      assert.deepEqual(await db.reservation.findUniqueOrThrow({ where: { id: row.id } }), before);
      assert.equal(before.paymentState, "NONE"); assert.equal(before.externalProvider, "CHANNEX");
    } finally {
      server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      if (previousCi === undefined) delete process.env.CI; else process.env.CI = previousCi;
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousNodeEnv;
    }
  });
  await t.test("owner/admin HTTP routes preserve scope headers, no-store and JSON-only mutations", async () => {
    const previousCi = process.env.CI, previousNodeEnv = process.env.NODE_ENV;
    process.env.CI = "true"; process.env.NODE_ENV = "test";
    const app = express();
    app.use(buildHotelGuestRegisterBodyParser());
    app.use((req, _res, next) => { (req as express.Request & { user: unknown }).user = req.get("x-fixture-admin") === "yes"
      ? { ...adminActor, orgId: platform.id } : ownerActor; next(); });
    app.use(buildHotelGuestRegisterRouter(db));
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    try {
      const port = (server.address() as { port: number }).port, base = `http://127.0.0.1:${port}`;
      const prefix = `/api/dashboard/hotels/${firstHotel.id}/guest-register`;
      const response = await fetch(`${base}${prefix}/${stayId!}/export.csv?version=1`);
      assert.equal(response.status, 200); assert.match(response.headers.get("content-type")!, /^text\/csv/);
      assert.equal(response.headers.get("x-hotel-id"), firstHotel.id); assert.equal(response.headers.get("x-organization-id"), customer.id);
      assert.equal(response.headers.get("x-guest-stay-id"), stayId!); assert.equal(response.headers.get("x-guest-register-version"), "1");
      assert.match(response.headers.get("cache-control")!, /no-store/);
      assert.match(response.headers.get("access-control-expose-headers")!, /X-Guest-Register-Version/);
      assert.equal((await fetch(`${base}${prefix}/${stayId!}/revisions`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" })).status, 415);
      const csrf = await fetch(`${base}${prefix}/${stayId!}/revisions`, { method: "POST", headers: { "content-type": "application/json", cookie: `${getAuthCookieName()}=synthetic-fixture` }, body: "{}" });
      assert.equal(csrf.status, 403); assert.equal((await csrf.json()).error, "REVIEW_ORIGIN_REQUIRED");
      assert.equal((await fetch(`${base}/api/dashboard/hotels/${secondHotel.id}/guest-register/${stayId!}`)).status, 404);
      assert.equal((await fetch(`${base}/api/internal/admin/hotel-setups/${firstHotel.id}/guest-register`)).status, 403);
      const listed = await fetch(`${base}/api/internal/admin/hotel-setups/${firstHotel.id}/guest-register`, { headers: { "x-fixture-admin": "yes" } });
      assert.equal(listed.status, 200); assert.equal((await listed.json()).organizationId, customer.id);
      const oversized = await fetch(`${base}${prefix}/${stayId!}/revisions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ data: "x".repeat(530_000) }) });
      assert.equal(oversized.status, 413);
    } finally {
      server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      if (previousCi === undefined) delete process.env.CI; else process.env.CI = previousCi;
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousNodeEnv;
    }
  });
  await t.test("pagination never imports a cursor from another hotel", async () => {
    const rows = await listOwnerHotelGuestRegister(db, ownerActor, firstHotel.id, { limit: "1" });
    assert.equal(rows.items[0]!.id, stayId!);
    await assert.rejects(listOwnerHotelGuestRegister(db, ownerActor, secondHotel.id, { cursor: stayId! }), errorCode("REGISTER_CURSOR_NOT_FOUND"));
    assert.equal((await listAdminHotelGuestRegister(db, adminActor, firstHotel.id)).hotelId, firstHotel.id);
  });
});
