import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { calculateHotelAvailability } from "../src/hotel-inventory/availability.js";
import type { HotelBookedRoom, HotelBookingCommand } from "../src/hotel-inventory/model.js";
import { applyHotelInventoryBooking, getHotelInventory } from "../src/hotel-inventory-persistence/repository.js";
import {
  applyHotelStayChange, getHotelStayPlan, previewHotelStayChange,
} from "../src/hotel-stay-changes/service.js";
import type {
  HotelStayChangeRequest, HotelStayPlanView, HotelStayChangeOptions,
} from "../src/hotel-stay-changes/model.js";
import {
  db, ARRIVAL, DEPARTURE, categoryDouble, categorySuite, doubleKeys, suiteKeys,
  admin, owner, outsider, inactive, member, otherCustomerId,
  promoted, stay, command, evidence, isolatedClient, blockedRace, code, sqlError,
  type Fixture,
} from "./hotel-stay-changes.support.js";

// Inject hotel-local dates. None of these admission decisions depends on the
// machine's real calendar, a provider, a room lock or a payment processor.
const beforeArrival = clock("2030-05-30");
function clock(date: string): HotelStayChangeOptions {
  return { now: () => new Date(`${date}T16:00:00.000Z`) };
}
function base(view: HotelStayPlanView) {
  return { requestId: randomUUID(), bookingId: view.booking.id, expectedBookingVersion: view.booking.version };
}
function logical(view: HotelStayPlanView, id: string) {
  const found = view.plan.logicalStays.find(item => item.id === id);
  assert.ok(found, `logical stay ${id} exists`);
  return found;
}
function assertProjection(view: HotelStayPlanView) {
  const projected = view.plan.logicalStays.flatMap(item => item.segments.map(({ roomId: _roomId, ...segment }) => segment));
  assert.deepEqual([...projected].sort((a, b) => a.id.localeCompare(b.id)),
    [...view.booking.rooms].sort((a, b) => a.id.localeCompare(b.id)));
  assert.equal(view.plan.bookingVersion, view.booking.version);
  assert.equal(view.plan.bookingId, view.booking.id);
}
async function book(f: Fixture, id: string, rooms: HotelBookedRoom[] = [stay(`${id}-stay`)], source: HotelBookingCommand["source"] = "DIRECT") {
  const input = command(f, id, rooms, { source });
  await applyHotelInventoryBooking(db, source === "OTA" ? admin : owner, f.scope, input);
  return getHotelStayPlan(db, owner, f.scope, id);
}
async function assign(f: Fixture, bookingId: string, logicalStayId = `${bookingId}-stay`, roomId = doubleKeys[0]!) {
  const current = await getHotelStayPlan(db, owner, f.scope, bookingId);
  return applyHotelStayChange(db, current.booking.source === "OTA" ? admin : owner, f.scope,
    { ...base(current), kind: "ASSIGN_ROOM", logicalStayId, roomId }, beforeArrival);
}
async function availability(f: Fixture, fromDate = ARRIVAL, toDate = "2030-06-07") {
  const { state } = await getHotelInventory(db, owner, f.scope);
  return calculateHotelAvailability({ configuration: state.configuration, bookings: state.bookings,
    blocks: state.blocks, fromDate, toDate });
}
async function snapshot(f: Fixture) {
  return {
    inventory: await getHotelInventory(db, admin, f.scope),
    counts: await evidence(f.scope),
    plans: await db.$queryRaw(Prisma.sql`SELECT to_jsonb(p) AS row FROM "HotelStayPlan" p
      WHERE "organizationId" = ${f.scope.organizationId} AND "hotelId" = ${f.scope.hotelId} ORDER BY "bookingId"`),
    changes: await db.$queryRaw(Prisma.sql`SELECT to_jsonb(c) AS row FROM "HotelStayChange" c
      WHERE "organizationId" = ${f.scope.organizationId} AND "hotelId" = ${f.scope.hotelId} ORDER BY "inventoryRevision"`),
  };
}

test("unmanaged booking derives stable stays; preview does not write and first assignment survives reconnect", async () => {
  const f = await promoted();
  const initial = await book(f, "derive", [stay("derive-a"), stay("derive-b")]);
  assert.equal(initial.kind, "HOTEL_STAY_PLAN_ONLY");
  assert.equal(initial.managed, false);
  assert.deepEqual(initial.plan.logicalStays.map(item => item.id), ["derive-a", "derive-b"]);
  for (const item of initial.plan.logicalStays) {
    assert.deepEqual(item.segments, [{ ...initial.booking.rooms.find(room => room.id === item.id), roomId: null }]);
  }
  assertProjection(initial);
  const input: HotelStayChangeRequest = { ...base(initial), kind: "ASSIGN_ROOM", logicalStayId: "derive-a", roomId: doubleKeys[0]! };
  const saved = await snapshot(f);
  const preview = await previewHotelStayChange(db, owner, f.scope, input, beforeArrival);
  assert.equal(preview.outcome, "PREVIEW");
  assert.deepEqual(preview.current, initial);
  assert.equal(preview.proposedPlan.logicalStays[0]!.segments[0]!.roomId, doubleKeys[0]);
  assert.deepEqual(preview.availabilityChanges, [], "assigning a physical room does not consume an extra unit");
  assert.equal(preview.appliedInventoryRevision, null);
  assert.deepEqual(await snapshot(f), saved);
  const applied = await applyHotelStayChange(db, owner, f.scope, input, beforeArrival);
  assert.equal(applied.outcome, "APPLIED");
  assert.equal(applied.managed, true);
  assert.equal(applied.inventoryRevision, initial.inventoryRevision + 1);
  assert.equal(applied.appliedInventoryRevision, applied.inventoryRevision);
  assert.deepEqual(applied.plan, preview.proposedPlan);
  assertProjection(applied);
  const fresh = await isolatedClient(`stay-reconnect-${randomUUID()}`);
  try {
    const view = await getHotelStayPlan(fresh, owner, f.scope, "derive");
    assert.deepEqual(view.plan, applied.plan);
    assert.equal(view.managed, true);
  } finally { await fresh.$disconnect(); }
});

test("extending June 1–3 to June 1–5 retains arrival and original nights and adds only June 3–5", async () => {
  const f = await promoted();
  await book(f, "extend");
  const current = await assign(f, "extend"), original = logical(current, "extend-stay");
  const before = await availability(f);
  const input: HotelStayChangeRequest = { ...base(current), kind: "EXTEND_STAY", logicalStayId: original.id, departureDate: "2030-06-05" };
  const result = await applyHotelStayChange(db, owner, f.scope, input, clock("2030-06-02"));
  const next = logical(result, original.id);
  assert.equal(result.plan.logicalStays.length, 1);
  assert.equal(next.segments.length, 2);
  assert.deepEqual(next.segments[0], original.segments[0], "the original segment remains byte-for-byte intact");
  assert.notEqual(next.segments[1]!.id, next.segments[0]!.id);
  assert.deepEqual(next.segments[1], { ...stay(next.segments[1]!.id,
    { arrivalDate: DEPARTURE, departureDate: "2030-06-05" }), roomId: doubleKeys[0] });
  assertProjection(result);
  const after = await availability(f);
  assert.deepEqual(after.filter(day => day.date < DEPARTURE), before.filter(day => day.date < DEPARTURE));
  assert.deepEqual(after.filter(day => day.categoryId === categoryDouble && day.date >= DEPARTURE).map(day => [day.date, day.reservedUnits]),
    [["2030-06-03", 1], ["2030-06-04", 1], ["2030-06-05", 0], ["2030-06-06", 0]]);
});

test("extension changes only the selected room within a two-room booking", async () => {
  const f = await promoted();
  await book(f, "two-room", [stay("room-a"), stay("room-b")]);
  await assign(f, "two-room", "room-a", doubleKeys[0]);
  const current = await assign(f, "two-room", "room-b", doubleKeys[1]);
  const unchanged = logical(current, "room-b");
  const result = await applyHotelStayChange(db, owner, f.scope,
    { ...base(current), kind: "EXTEND_STAY", logicalStayId: "room-a", departureDate: "2030-06-05" }, clock("2030-06-02"));
  assert.deepEqual(logical(result, "room-b"), unchanged);
  assert.equal(result.plan.logicalStays.length, 2);
  assertProjection(result);
  const days = await availability(f);
  assert.equal(days.find(day => day.categoryId === categoryDouble && day.date === ARRIVAL)!.reservedUnits, 2);
  assert.equal(days.find(day => day.categoryId === categoryDouble && day.date === DEPARTURE)!.reservedUnits, 1);
});

test("an obsolete extension preview cannot consume a last unit booked on an added night", async () => {
  const f = await promoted({ doubles: 1, suites: 1 });
  await book(f, "exhaustion");
  const current = await assign(f, "exhaustion");
  const input: HotelStayChangeRequest = { ...base(current), kind: "EXTEND_STAY", logicalStayId: "exhaustion-stay", departureDate: "2030-06-05" };
  const preview = await previewHotelStayChange(db, owner, f.scope, input, clock("2030-06-02"));
  assert.equal(preview.outcome, "PREVIEW");
  await book(f, "later-reservation", [stay("later-reservation-stay", { arrivalDate: "2030-06-04", departureDate: "2030-06-05" })]);
  const saved = await snapshot(f);
  await assert.rejects(applyHotelStayChange(db, owner, f.scope, input, clock("2030-06-02")), code("HOTEL_INVENTORY_EXHAUSTED"));
  assert.deepEqual(await snapshot(f), saved, "the free added night and old departure must not change on a partial failure");
});

test("category availability cannot substitute for continuity of the assigned physical room", async () => {
  const f = await promoted({ doubles: 2, suites: 1 });
  await book(f, "continuity");
  const current = await assign(f, "continuity");
  await book(f, "next-occupant", [stay("next-occupant-stay", { arrivalDate: DEPARTURE, departureDate: "2030-06-05" })]);
  await assign(f, "next-occupant", "next-occupant-stay", doubleKeys[0]);
  const days = await availability(f);
  assert.equal(days.find(day => day.categoryId === categoryDouble && day.date === DEPARTURE)!.sellableUnits, 1);
  const input: HotelStayChangeRequest = { ...base(current), kind: "EXTEND_STAY", logicalStayId: "continuity-stay", departureDate: "2030-06-05" };
  const saved = await snapshot(f);
  await assert.rejects(applyHotelStayChange(db, owner, f.scope, input, clock("2030-06-02")), code("HOTEL_ROOM_UNAVAILABLE"));
  assert.deepEqual(await snapshot(f), saved);
  const result = await applyHotelStayChange(db, owner, f.scope,
    { ...input, requestId: randomUUID(), roomId: doubleKeys[1]! }, clock("2030-06-02"));
  const segments = logical(result, "continuity-stay").segments;
  assert.deepEqual(segments[0], logical(current, "continuity-stay").segments[0]);
  assert.equal(segments[1]!.roomId, doubleKeys[1]);
  assert.equal(segments[1]!.arrivalDate, DEPARTURE);
  assertProjection(result);
});

test("same-category move preserves previous nights and category quantities", async () => {
  const f = await promoted();
  await book(f, "move", [stay("move-stay", { departureDate: "2030-06-05" })]);
  const current = await assign(f, "move"), before = await availability(f);
  const input: HotelStayChangeRequest = { ...base(current), kind: "MOVE_ROOM", logicalStayId: "move-stay",
    effectiveDate: "2030-06-03", roomId: doubleKeys[1]!, ratePlanId: "double-flexible" };
  const preview = await previewHotelStayChange(db, owner, f.scope, input, clock("2030-06-03"));
  assert.deepEqual(preview.availabilityChanges, []);
  const result = await applyHotelStayChange(db, owner, f.scope, input, clock("2030-06-03"));
  const [prefix, moved] = logical(result, "move-stay").segments;
  assert.deepEqual(prefix, { ...logical(current, "move-stay").segments[0], departureDate: "2030-06-03" });
  assert.deepEqual(moved, { ...stay(moved!.id, { arrivalDate: "2030-06-03", departureDate: "2030-06-05" }), roomId: doubleKeys[1] });
  assert.notEqual(prefix!.id, moved!.id);
  assert.deepEqual(await availability(f), before);
  assertProjection(result);
});

test("a move effective on arrival retires the original segment but preserves logical identity through reconnect and extension", async () => {
  const f = await promoted();
  await book(f, "arrival-move");
  const assigned = await assign(f, "arrival-move"), original = logical(assigned, "arrival-move-stay");
  const moved = await applyHotelStayChange(db, owner, f.scope,
    { ...base(assigned), kind: "MOVE_ROOM", logicalStayId: original.id, effectiveDate: ARRIVAL,
      roomId: doubleKeys[1]!, ratePlanId: "double-flexible" }, clock(ARRIVAL));
  const movedStay = logical(moved, original.id);
  assert.equal(moved.plan.logicalStays.length, 1);
  assert.equal(movedStay.segments.length, 1);
  assert.notEqual(movedStay.segments[0]!.id, original.segments[0]!.id);
  assert.equal(movedStay.segments[0]!.roomId, doubleKeys[1]);
  assert.equal(movedStay.segments[0]!.arrivalDate, ARRIVAL);
  assert.equal(movedStay.segments[0]!.departureDate, DEPARTURE);
  assert.ok(moved.booking.rooms.every(room => room.id !== original.segments[0]!.id));
  assertProjection(moved);
  const fresh = await isolatedClient(`stay-arrival-move-${randomUUID()}`);
  try {
    const reconnected = await getHotelStayPlan(fresh, owner, f.scope, moved.booking.id);
    assert.deepEqual(reconnected.plan, moved.plan);
    const extended = await applyHotelStayChange(fresh, owner, f.scope,
      { ...base(reconnected), kind: "EXTEND_STAY", logicalStayId: original.id, departureDate: "2030-06-05" }, clock("2030-06-02"));
    const segments = logical(extended, original.id).segments;
    assert.deepEqual(segments[0], movedStay.segments[0]);
    assert.equal(segments[1]!.arrivalDate, DEPARTURE);
    assert.equal(segments[1]!.roomId, doubleKeys[1]);
    assertProjection(extended);
    assert.deepEqual((await getHotelStayPlan(fresh, owner, f.scope, moved.booking.id)).plan, extended.plan);
  } finally { await fresh.$disconnect(); }
});

test("moving Double to Suite affects only nights from the effective date", async () => {
  const f = await promoted();
  await book(f, "upgrade", [stay("upgrade-stay", { departureDate: "2030-06-05" })]);
  const current = await assign(f, "upgrade"), before = await availability(f);
  const result = await applyHotelStayChange(db, owner, f.scope,
    { ...base(current), kind: "MOVE_ROOM", logicalStayId: "upgrade-stay", effectiveDate: "2030-06-03",
      roomId: suiteKeys[0]!, ratePlanId: "suite-flexible" }, clock("2030-06-03"));
  const [prefix, moved] = logical(result, "upgrade-stay").segments;
  assert.deepEqual(prefix, { ...logical(current, "upgrade-stay").segments[0], departureDate: "2030-06-03" });
  assert.equal(moved!.categoryId, categorySuite);
  assert.equal(moved!.ratePlanId, "suite-flexible");
  assert.equal(moved!.roomId, suiteKeys[0]);
  assertProjection(result);
  const after = await availability(f);
  assert.deepEqual(after.filter(day => day.date < "2030-06-03"), before.filter(day => day.date < "2030-06-03"));
  for (const day of after.filter(day => day.date >= "2030-06-03" && day.date < "2030-06-05")) {
    const old = before.find(item => item.categoryId === day.categoryId && item.date === day.date)!;
    assert.equal(day.reservedUnits, old.reservedUnits + (day.categoryId === categorySuite ? 1 : -1));
  }
});

test("a later move within an extension preserves each completed segment and stable logical identity", async () => {
  const f = await promoted();
  await book(f, "history");
  const original = await assign(f, "history");
  const extended = await applyHotelStayChange(db, owner, f.scope,
    { ...base(original), kind: "EXTEND_STAY", logicalStayId: "history-stay", departureDate: "2030-06-07" }, clock("2030-06-02"));
  const result = await applyHotelStayChange(db, owner, f.scope,
    { ...base(extended), kind: "MOVE_ROOM", logicalStayId: "history-stay", effectiveDate: "2030-06-05",
      roomId: doubleKeys[1]!, ratePlanId: "double-flexible" }, clock("2030-06-05"));
  const segments = logical(result, "history-stay").segments;
  assert.equal(result.plan.logicalStays.length, 1);
  assert.equal(segments.length, 3);
  assert.deepEqual(segments[0], logical(original, "history-stay").segments[0]);
  assert.deepEqual(segments[1], { ...logical(extended, "history-stay").segments[1], departureDate: "2030-06-05" });
  assert.equal(segments[2]!.arrivalDate, "2030-06-05");
  assert.equal(segments[2]!.departureDate, "2030-06-07");
  assert.equal(segments[2]!.roomId, doubleKeys[1]);
  assertProjection(result);
});

test("invalid dates, missing assignment, wrong category and stale booking version leave no partial plan", async () => {
  const f = await promoted();
  const initial = await book(f, "validation");
  const unassigned = await snapshot(f);
  await assert.rejects(applyHotelStayChange(db, owner, f.scope,
    { ...base(initial), kind: "EXTEND_STAY", logicalStayId: "validation-stay", departureDate: "2030-06-05" }, beforeArrival), code("HOTEL_ROOM_ASSIGNMENT_REQUIRED"));
  await assert.rejects(applyHotelStayChange(db, owner, f.scope,
    { ...base(initial), kind: "ASSIGN_ROOM", logicalStayId: "validation-stay", roomId: suiteKeys[0]! }, beforeArrival), code("HOTEL_ROOM_CATEGORY_MISMATCH"));
  await assert.rejects(applyHotelStayChange(db, owner, f.scope,
    { ...base(initial), kind: "ASSIGN_ROOM", logicalStayId: "validation-stay", roomId: randomUUID() }, beforeArrival), code("HOTEL_ROOM_NOT_FOUND"));
  assert.deepEqual(await snapshot(f), unassigned);
  const current = await assign(f, "validation"), saved = await snapshot(f);
  const extend: HotelStayChangeRequest = { ...base(current), kind: "EXTEND_STAY", logicalStayId: "validation-stay", departureDate: "2030-06-05" };
  const move: HotelStayChangeRequest = { ...base(current), kind: "MOVE_ROOM", logicalStayId: "validation-stay", effectiveDate: "2030-06-02", roomId: doubleKeys[1]!, ratePlanId: "double-flexible" };
  const cases: Array<{ request: unknown; at: string; error: string }> = [
    { request: { ...extend, departureDate: DEPARTURE }, at: "2030-06-02", error: "HOTEL_STAY_EXTENSION_INVALID" },
    { request: extend, at: "2030-06-04", error: "HOTEL_STAY_CHANGE_IN_PAST" },
    { request: { ...extend, expectedBookingVersion: initial.booking.version }, at: "2030-06-02", error: "HOTEL_VERSION_CONFLICT" },
    { request: move, at: "2030-06-03", error: "HOTEL_STAY_CHANGE_IN_PAST" },
    { request: { ...move, effectiveDate: DEPARTURE }, at: "2030-06-02", error: "HOTEL_ROOM_MOVE_INVALID" },
    { request: { ...move, roomId: suiteKeys[0] }, at: "2030-06-02", error: "HOTEL_RATE_PLAN_MISMATCH" },
    { request: { ...move, logicalStayId: "missing-stay" }, at: "2030-06-02", error: "HOTEL_LOGICAL_STAY_NOT_FOUND" },
  ];
  for (const item of cases) {
    await assert.rejects(applyHotelStayChange(db, owner, f.scope, item.request, clock(item.at)), code(item.error));
    assert.deepEqual(await snapshot(f), saved);
  }
});

test("an out-of-service physical destination rejects the move even with another unit available", async () => {
  const f = await promoted({ doubles: 2, suites: 1 });
  // A synthetic persisted block models an existing operational block. There is
  // deliberately no public block writer or provider call in this test.
  const blocks = [{ id: "synthetic-maintenance", scope: f.scope, roomId: doubleKeys[1], fromDate: "2030-06-03",
    toDate: "2030-06-05", reason: "OUT_OF_SERVICE" }];
  await db.$executeRaw`UPDATE "HotelInventory" SET "blocks" = ${JSON.stringify(blocks)}::jsonb
    WHERE "organizationId" = ${f.scope.organizationId} AND "hotelId" = ${f.scope.hotelId}`;
  await book(f, "blocked", [stay("blocked-stay", { departureDate: "2030-06-05" })]);
  const current = await assign(f, "blocked"), saved = await snapshot(f);
  await assert.rejects(applyHotelStayChange(db, owner, f.scope,
    { ...base(current), kind: "MOVE_ROOM", logicalStayId: "blocked-stay", effectiveDate: "2030-06-03",
      roomId: doubleKeys[1]!, ratePlanId: "double-flexible" }, clock("2030-06-03")), code("HOTEL_ROOM_BLOCKED"));
  assert.deepEqual(await snapshot(f), saved);
});

test("current actor authority and full hotel scope apply to reads, previews and changes", async () => {
  const f = await promoted();
  const initial = await book(f, "authority");
  const input: HotelStayChangeRequest = { ...base(initial), kind: "ASSIGN_ROOM", logicalStayId: "authority-stay", roomId: doubleKeys[0]! };
  const saved = await snapshot(f);
  for (const actor of [outsider, inactive, member, { ...owner, role: "PLATFORM_ADMIN" }, { ...owner, orgId: otherCustomerId }]) {
    await assert.rejects(getHotelStayPlan(db, actor, f.scope, "authority"), code("HOTEL_INVENTORY_FORBIDDEN"));
    await assert.rejects(previewHotelStayChange(db, actor, f.scope, input, beforeArrival), code("HOTEL_INVENTORY_FORBIDDEN"));
    await assert.rejects(applyHotelStayChange(db, actor, f.scope, input, beforeArrival), code("HOTEL_INVENTORY_FORBIDDEN"));
  }
  await assert.rejects(getHotelStayPlan(db, admin, { ...f.scope, organizationId: otherCustomerId }, "authority"), code("HOTEL_INVENTORY_NOT_FOUND"));
  await db.dashboardUser.update({ where: { id: owner.id }, data: { isActive: false } });
  try { await assert.rejects(applyHotelStayChange(db, owner, f.scope, input, beforeArrival), code("HOTEL_INVENTORY_FORBIDDEN")); }
  finally { await db.dashboardUser.update({ where: { id: owner.id }, data: { isActive: true } }); }
  assert.deepEqual(await snapshot(f), saved);
  const other = await promoted({ organizationId: otherCustomerId });
  await applyHotelInventoryBooking(db, outsider, other.scope, command(other, "authority", [stay("authority-stay")]));
  const own = await applyHotelStayChange(db, owner, f.scope, input, beforeArrival);
  const foreign = await applyHotelStayChange(db, outsider, other.scope, input, beforeArrival);
  assert.equal(own.plan.scope.hotelId, f.scope.hotelId);
  assert.equal(foreign.plan.scope.hotelId, other.scope.hotelId);
  assert.equal(own.plan.logicalStays[0]!.segments[0]!.roomId, foreign.plan.logicalStays[0]!.segments[0]!.roomId,
    "identical IDs are independently scoped; one hotel's physical allocation must not block another");
});

test("OTA voluntary extension requires platform authority and cannot worsen a capacity deficit", async () => {
  const f = await promoted({ doubles: 1, suites: 1 });
  const initial = await book(f, "ota-change", [stay("ota-change-stay")], "OTA");
  const assignRequest: HotelStayChangeRequest = { ...base(initial), kind: "ASSIGN_ROOM", logicalStayId: "ota-change-stay", roomId: doubleKeys[0]! };
  await assert.rejects(previewHotelStayChange(db, owner, f.scope, assignRequest, beforeArrival), code("HOTEL_INVENTORY_FORBIDDEN"));
  await assert.rejects(applyHotelStayChange(db, owner, f.scope, assignRequest, beforeArrival), code("HOTEL_INVENTORY_FORBIDDEN"));
  const current = await applyHotelStayChange(db, admin, f.scope, assignRequest, beforeArrival);
  await book(f, "ota-following", [stay("ota-following-stay", { arrivalDate: DEPARTURE, departureDate: "2030-06-05" })]);
  const saved = await snapshot(f);
  await assert.rejects(applyHotelStayChange(db, admin, f.scope,
    { ...base(current), kind: "EXTEND_STAY", logicalStayId: "ota-change-stay", departureDate: "2030-06-05" }, clock("2030-06-02")), code("HOTEL_INVENTORY_EXHAUSTED"));
  assert.deepEqual(await snapshot(f), saved);
});

test("request identity includes the physical target even when both targets produce the same category inventory", async () => {
  const f = await promoted();
  await book(f, "fingerprint");
  const current = await assign(f, "fingerprint");
  const input: HotelStayChangeRequest = { ...base(current), kind: "EXTEND_STAY", logicalStayId: "fingerprint-stay",
    departureDate: "2030-06-05", roomId: doubleKeys[1]! };
  await applyHotelStayChange(db, owner, f.scope, input, beforeArrival);
  const saved = await snapshot(f), collision = { ...input, roomId: doubleKeys[2]! };
  await assert.rejects(applyHotelStayChange(db, owner, f.scope, collision, beforeArrival), code("HOTEL_STAY_CHANGE_CONFLICT"));
  await assert.rejects(previewHotelStayChange(db, owner, f.scope, collision, beforeArrival), code("HOTEL_STAY_CHANGE_CONFLICT"));
  assert.deepEqual(await snapshot(f), saved);
});

test("replay returns the current plan after a later move and prearrival cancellation without restoring old access allocations", async () => {
  const f = await promoted();
  await book(f, "replay");
  const current = await assign(f, "replay");
  const extension: HotelStayChangeRequest = { ...base(current), kind: "EXTEND_STAY", logicalStayId: "replay-stay", departureDate: "2030-06-05" };
  const applied = await applyHotelStayChange(db, owner, f.scope, extension, beforeArrival);
  const moved = await applyHotelStayChange(db, owner, f.scope,
    { ...base(applied), kind: "MOVE_ROOM", logicalStayId: "replay-stay", effectiveDate: "2030-06-03",
      roomId: doubleKeys[1]!, ratePlanId: "double-flexible" }, beforeArrival);
  const beforeReplay = await snapshot(f);
  const replay = await applyHotelStayChange(db, owner, f.scope, extension, clock("2030-06-09"));
  assert.equal(replay.outcome, "REPLAYED");
  assert.equal(replay.appliedInventoryRevision, applied.appliedInventoryRevision);
  assert.equal(replay.inventoryRevision, moved.inventoryRevision);
  assert.deepEqual(replay.plan, moved.plan);
  assert.deepEqual(await snapshot(f), beforeReplay);
  const cancellation: HotelStayChangeRequest = { ...base(moved), kind: "CANCEL_BOOKING" };
  const cancelled = await applyHotelStayChange(db, owner, f.scope, cancellation, beforeArrival);
  assert.equal(cancelled.booking.status, "CANCELLED");
  assert.deepEqual(cancelled.booking.rooms, []);
  assert.deepEqual(cancelled.plan.logicalStays, []);
  const afterCancel = await snapshot(f);
  const replayAfterCancel = await applyHotelStayChange(db, owner, f.scope, extension, clock("2030-06-09"));
  assert.equal(replayAfterCancel.outcome, "REPLAYED");
  assert.deepEqual(replayAfterCancel.plan, cancelled.plan);
  assert.deepEqual(replayAfterCancel.booking, cancelled.booking);
  assert.equal(replayAfterCancel.appliedInventoryRevision, applied.appliedInventoryRevision);
  const preview = await previewHotelStayChange(db, owner, f.scope, extension, clock("2030-06-09"));
  assert.equal(preview.outcome, "REPLAYED");
  assert.deepEqual(preview.proposedPlan, cancelled.plan);
  assert.deepEqual(preview.proposedBooking, cancelled.booking);
  assert.deepEqual(preview.availabilityChanges, []);
  assert.deepEqual(await snapshot(f), afterCancel);
});

test("cancellation after arrival cannot erase used nights or room history", async () => {
  const f = await promoted();
  await book(f, "started");
  const current = await assign(f, "started"), saved = await snapshot(f);
  await assert.rejects(applyHotelStayChange(db, owner, f.scope,
    { ...base(current), kind: "CANCEL_BOOKING" }, clock(ARRIVAL)), code("HOTEL_BOOKING_ALREADY_STARTED"));
  assert.deepEqual(await snapshot(f), saved);
});

for (const table of ["HotelStayPlan", "HotelStayChange"] as const) {
  test(`${table} insert or update failure rolls back inventory and can retry the same request safely`, async () => {
    const f = await promoted(), failing = await isolatedClient(`stay-rollback-${randomUUID()}`);
    await book(f, "rollback");
    const initial = await getHotelStayPlan(db, owner, f.scope, "rollback");
    const assignment: HotelStayChangeRequest = { ...base(initial), kind: "ASSIGN_ROOM", logicalStayId: "rollback-stay", roomId: doubleKeys[0]! };
    try {
      await db.$executeRawUnsafe(`CREATE FUNCTION hotel_stay_test_fail_write() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW."hotelId" = current_setting('pingo_stay_test.fail_hotel', true) THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'SYNTHETIC_STAY_CHANGE_FAILURE';
          END IF;
          RETURN NEW;
        END $$`);
      // The table name comes only from the fixed two-element whitelist above.
      await db.$executeRawUnsafe(`CREATE TRIGGER hotel_stay_test_fail_write BEFORE INSERT OR UPDATE ON "${table}"
        FOR EACH ROW EXECUTE FUNCTION hotel_stay_test_fail_write()`);
      await failing.$queryRaw`SELECT set_config('pingo_stay_test.fail_hotel', ${f.scope.hotelId}, false)`;
      const beforeAssignment = await snapshot(f);
      await assert.rejects(applyHotelStayChange(failing, owner, f.scope, assignment, beforeArrival), sqlError("P0001"));
      assert.deepEqual(await snapshot(f), beforeAssignment);
      await failing.$queryRaw`SELECT set_config('pingo_stay_test.fail_hotel', '', false)`;
      const assigned = await applyHotelStayChange(failing, owner, f.scope, assignment, beforeArrival);
      const extension: HotelStayChangeRequest = { ...base(assigned), kind: "EXTEND_STAY", logicalStayId: "rollback-stay", departureDate: "2030-06-05" };
      const beforeExtension = await snapshot(f);
      await failing.$queryRaw`SELECT set_config('pingo_stay_test.fail_hotel', ${f.scope.hotelId}, false)`;
      await assert.rejects(applyHotelStayChange(failing, owner, f.scope, extension, clock("2030-06-02")), sqlError("P0001"));
      assert.deepEqual(await snapshot(f), beforeExtension);
      await failing.$queryRaw`SELECT set_config('pingo_stay_test.fail_hotel', '', false)`;
      const extended = await applyHotelStayChange(failing, owner, f.scope, extension, clock("2030-06-02"));
      assert.equal(extended.outcome, "APPLIED");
      assert.equal(extended.inventoryRevision, assigned.inventoryRevision + 1);
      assert.equal(logical(extended, "rollback-stay").segments.length, 2);
      assert.equal((await evidence(f.scope)).HotelStayChange, 2);
      assertProjection(extended);
    } finally {
      await failing.$disconnect();
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS hotel_stay_test_fail_write ON "${table}"`);
      await db.$executeRawUnsafe("DROP FUNCTION IF EXISTS hotel_stay_test_fail_write()");
    }
  });
}

test("the generic inventory writer cannot bypass a managed plan while its historical replay remains valid", async () => {
  const f = await promoted(), original = command(f, "guarded");
  await applyHotelInventoryBooking(db, owner, f.scope, original);
  const assigned = await assign(f, "guarded"), saved = await snapshot(f);
  await assert.rejects(applyHotelInventoryBooking(db, owner, f.scope,
    { ...original, commandId: "bypass-extension", expectedVersion: assigned.booking.version,
      rooms: [stay("guarded-stay", { departureDate: "2030-06-05" })] }), code("HOTEL_STAY_PLAN_REQUIRED"));
  await assert.rejects(applyHotelInventoryBooking(db, owner, f.scope,
    { ...original, commandId: "bypass-cancellation", expectedVersion: assigned.booking.version, status: "CANCELLED", rooms: [] }), code("HOTEL_STAY_PLAN_REQUIRED"));
  const replay = await applyHotelInventoryBooking(db, owner, f.scope, original);
  assert.equal(replay.outcome, "REPLAYED");
  assert.deepEqual(replay.booking, assigned.booking);
  assert.deepEqual(await snapshot(f), saved);
});

test("history rejects a forged physical projection, incompatible effective date and a forged initial cancellation snapshot", async () => {
  const f = await promoted();
  const initial = await book(f, "tamper");
  const assignment: HotelStayChangeRequest = { ...base(initial), kind: "ASSIGN_ROOM", logicalStayId: "tamper-stay", roomId: doubleKeys[0]! };
  const assigned = await applyHotelStayChange(db, owner, f.scope, assignment, beforeArrival);
  const [original] = await db.$queryRaw<Array<{ record: unknown }>>`SELECT "record" FROM "HotelStayChange"
    WHERE "organizationId" = ${f.scope.organizationId} AND "hotelId" = ${f.scope.hotelId} AND "requestId" = ${assignment.requestId}`;
  assert.ok(original);
  const saved = await snapshot(f);
  const extension: HotelStayChangeRequest = { ...base(assigned), kind: "EXTEND_STAY", logicalStayId: "tamper-stay", departureDate: "2030-06-05" };
  async function restoreAssignment() {
    await db.$transaction(async tx => {
      await tx.$executeRaw`UPDATE "HotelStayChange" SET "record" = ${JSON.stringify(original!.record)}::jsonb
        WHERE "organizationId" = ${f.scope.organizationId} AND "hotelId" = ${f.scope.hotelId} AND "requestId" = ${assignment.requestId}`;
      await tx.$executeRaw`UPDATE "HotelStayPlan" SET "plan" = ${JSON.stringify(assigned.plan)}::jsonb
        WHERE "organizationId" = ${f.scope.organizationId} AND "hotelId" = ${f.scope.hotelId} AND "bookingId" = ${assigned.booking.id}`;
    });
  }
  try {
    // Both representations agree and category inventory is unchanged. Only
    // binding the physical result to the original request exposes this forgery.
    await db.$transaction(async tx => {
      await tx.$executeRaw`UPDATE "HotelStayChange" SET "record" = jsonb_set("record", '{afterPlan,logicalStays,0,segments,0,roomId}', ${JSON.stringify(doubleKeys[1])}::jsonb)
        WHERE "organizationId" = ${f.scope.organizationId} AND "hotelId" = ${f.scope.hotelId} AND "requestId" = ${assignment.requestId}`;
      await tx.$executeRaw`UPDATE "HotelStayPlan" SET "plan" = jsonb_set("plan", '{logicalStays,0,segments,0,roomId}', ${JSON.stringify(doubleKeys[1])}::jsonb)
        WHERE "organizationId" = ${f.scope.organizationId} AND "hotelId" = ${f.scope.hotelId} AND "bookingId" = ${assigned.booking.id}`;
    });
    const forged = await snapshot(f);
    await assert.rejects(getHotelStayPlan(db, owner, f.scope, assigned.booking.id), code("HOTEL_STAY_PLAN_CORRUPT"));
    await assert.rejects(applyHotelStayChange(db, owner, f.scope, extension, beforeArrival), code("HOTEL_STAY_PLAN_CORRUPT"));
    assert.deepEqual(await snapshot(f), forged);
  } finally { await restoreAssignment(); }
  assert.deepEqual(await snapshot(f), saved);
  try {
    await db.$executeRaw`UPDATE "HotelStayChange" SET "record" = jsonb_set("record", '{effectiveLocalDate}', ${JSON.stringify("2030-06-02")}::jsonb)
      WHERE "organizationId" = ${f.scope.organizationId} AND "hotelId" = ${f.scope.hotelId} AND "requestId" = ${assignment.requestId}`;
    await assert.rejects(getHotelStayPlan(db, owner, f.scope, assigned.booking.id), code("HOTEL_STAY_PLAN_CORRUPT"));
    await assert.rejects(applyHotelStayChange(db, owner, f.scope, assignment, beforeArrival), code("HOTEL_STAY_PLAN_CORRUPT"));
  } finally { await restoreAssignment(); }
  assert.deepEqual(await getHotelStayPlan(db, owner, f.scope, assigned.booking.id), {
    kind: assigned.kind, managed: assigned.managed, inventoryRevision: assigned.inventoryRevision,
    booking: assigned.booking, plan: assigned.plan,
  });

  const cancelledFixture = await promoted(), unassigned = await book(cancelledFixture, "initial-cancel");
  const cancellation: HotelStayChangeRequest = { ...base(unassigned), kind: "CANCEL_BOOKING" };
  const cancelled = await applyHotelStayChange(db, owner, cancelledFixture.scope, cancellation, beforeArrival);
  const [originalCancellation] = await db.$queryRaw<Array<{ record: unknown }>>`SELECT "record" FROM "HotelStayChange"
    WHERE "organizationId" = ${cancelledFixture.scope.organizationId} AND "hotelId" = ${cancelledFixture.scope.hotelId} AND "requestId" = ${cancellation.requestId}`;
  assert.ok(originalCancellation);
  const beforeForgery = await snapshot(cancelledFixture);
  try {
    // Cancellation still produces an empty plan for these forged future dates.
    // Its first beforePlan must therefore be bound to the original inventory command.
    await db.$executeRaw`UPDATE "HotelStayChange" SET "record" = jsonb_set(jsonb_set("record",
        '{beforePlan,logicalStays,0,segments,0,arrivalDate}', ${JSON.stringify("2030-06-02")}::jsonb),
        '{beforePlan,logicalStays,0,segments,0,departureDate}', ${JSON.stringify("2030-06-04")}::jsonb)
      WHERE "organizationId" = ${cancelledFixture.scope.organizationId} AND "hotelId" = ${cancelledFixture.scope.hotelId} AND "requestId" = ${cancellation.requestId}`;
    await assert.rejects(getHotelStayPlan(db, owner, cancelledFixture.scope, cancelled.booking.id), code("HOTEL_STAY_PLAN_CORRUPT"));
    await assert.rejects(applyHotelStayChange(db, owner, cancelledFixture.scope, cancellation, beforeArrival), code("HOTEL_STAY_PLAN_CORRUPT"));
  } finally {
    await db.$executeRaw`UPDATE "HotelStayChange" SET "record" = ${JSON.stringify(originalCancellation.record)}::jsonb
      WHERE "organizationId" = ${cancelledFixture.scope.organizationId} AND "hotelId" = ${cancelledFixture.scope.hotelId} AND "requestId" = ${cancellation.requestId}`;
  }
  assert.deepEqual(await snapshot(cancelledFixture), beforeForgery);
  assert.deepEqual((await getHotelStayPlan(db, owner, cancelledFixture.scope, cancelled.booking.id)).plan, cancelled.plan);
});

test("two real PostgreSQL backends serialize an extension and a booking competing for the last added-night unit", async t => {
  const f = await promoted({ doubles: 1, suites: 1 });
  await book(f, "race-extension");
  const current = await assign(f, "race-extension");
  const extension: HotelStayChangeRequest = { ...base(current), kind: "EXTEND_STAY", logicalStayId: "race-extension-stay", departureDate: "2030-06-05" };
  const competitor = command(f, "race-competitor", [stay("race-competitor-stay", { arrivalDate: DEPARTURE, departureDate: "2030-06-05" })]);
  const results = await blockedRace(t, f, "inventory",
    client => applyHotelStayChange(client, owner, f.scope, extension, clock("2030-06-02")),
    client => applyHotelInventoryBooking(client, owner, f.scope, competitor));
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  const rejected = results.find(result => result.status === "rejected");
  assert.ok(rejected && rejected.status === "rejected");
  assert.ok(code("HOTEL_INVENTORY_EXHAUSTED")(rejected.reason));
  const days = await availability(f);
  assert.equal(days.find(day => day.categoryId === categoryDouble && day.date === DEPARTURE)!.reservedUnits, 1);
  assert.equal(days.find(day => day.categoryId === categoryDouble && day.date === "2030-06-04")!.overbookedUnits, 0);
  assert.equal((await getHotelInventory(db, owner, f.scope)).inventoryRevision, current.inventoryRevision + 1);
});

test("two real PostgreSQL backends cannot assign the same physical room despite spare category capacity", async t => {
  const f = await promoted({ doubles: 3, suites: 1 });
  const left = await book(f, "physical-left"), right = await book(f, "physical-right");
  const leftInput = { ...base(left), kind: "ASSIGN_ROOM" as const, logicalStayId: "physical-left-stay", roomId: doubleKeys[0]! };
  const rightInput: HotelStayChangeRequest = { ...base(right), kind: "ASSIGN_ROOM", logicalStayId: "physical-right-stay", roomId: doubleKeys[0]! };
  const results = await blockedRace(t, f, "inventory",
    client => applyHotelStayChange(client, owner, f.scope, leftInput, beforeArrival),
    client => applyHotelStayChange(client, owner, f.scope, rightInput, beforeArrival),
    () => { leftInput.roomId = doubleKeys[1]!; leftInput.expectedBookingVersion = 999; });
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  const rejected = results.find(result => result.status === "rejected");
  assert.ok(rejected && rejected.status === "rejected");
  assert.ok(code("HOTEL_ROOM_UNAVAILABLE")(rejected.reason));
  const plans = await Promise.all([getHotelStayPlan(db, owner, f.scope, "physical-left"), getHotelStayPlan(db, owner, f.scope, "physical-right")]);
  const allocated = plans.flatMap(view => view.plan.logicalStays.flatMap(item => item.segments)).filter(segment => segment.roomId !== null);
  assert.equal(allocated.length, 1);
  assert.equal(allocated[0]!.roomId, doubleKeys[0], "input is captured before waiting for the inventory lock");
  assert.equal(plans.filter(view => view.managed).length, 1);
  assert.equal((await evidence(f.scope)).HotelStayChange, 1);
  const days = await availability(f);
  assert.equal(days.find(day => day.categoryId === categoryDouble && day.date === ARRIVAL)!.reservedUnits, 2);
});

test("hotel-local eligibility uses the clock after a waited inventory lock, not before the wait", async t => {
  const f = await promoted();
  await book(f, "clock-boundary");
  const current = await assign(f, "clock-boundary"), saved = await snapshot(f);
  const input: HotelStayChangeRequest = { ...base(current), kind: "EXTEND_STAY", logicalStayId: "clock-boundary-stay", departureDate: "2030-06-05" };
  let currentDate = "2030-06-02", clockReads = 0;
  const options: HotelStayChangeOptions = { now: () => { clockReads++; return new Date(`${currentDate}T16:00:00.000Z`); } };
  const results = await blockedRace(t, f, "inventory",
    client => applyHotelStayChange(client, owner, f.scope, input, options),
    client => getHotelInventory(client, owner, f.scope),
    () => { assert.equal(clockReads, 0); currentDate = "2030-06-04"; });
  assert.equal(results[0]!.status, "rejected");
  const result = results[0]!;
  assert.ok(result.status === "rejected" && code("HOTEL_STAY_CHANGE_IN_PAST")(result.reason));
  assert.equal(results[1]!.status, "fulfilled");
  assert.equal(clockReads, 1);
  assert.deepEqual(await snapshot(f), saved);
});
