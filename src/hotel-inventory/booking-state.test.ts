import assert from "node:assert/strict";
import test from "node:test";
import { applyHotelBookingCommand, createHotelInventoryState } from "./booking-state.js";
import { buildHotelAvailabilityPreview } from "./availability.js";
import type { HotelBookingCommand } from "./model.js";
import { ARRIVAL, DEPARTURE, IDS, bookedRoom, bookingCommand, day, deepFreeze, hotelConfiguration, inventory, rejectsHotel, roomBlock } from "./fixtures.test-support.js";

function initial() { return createHotelInventoryState(hotelConfiguration()); }
function twoDoubles(id = "booking-1") { return bookingCommand(id, [bookedRoom(`${id}-a`), bookedRoom(`${id}-b`)]); }

test("one booking reserves two same-category units before physical assignment and keeps immutable inputs", () => {
  const state = deepFreeze(initial()), command = deepFreeze(twoDoubles());
  const before = JSON.stringify({ state, command });
  const transition = applyHotelBookingCommand(state, command);
  assert.equal(transition.outcome, "APPLIED");
  assert.equal(transition.booking.version, 1);
  assert.equal(transition.booking.rooms.length, 2);
  assert.equal(transition.state.bookings.length, 1);
  assert.equal(transition.state.commands.length, 1);
  assert.deepEqual(new Set(transition.changedStayIds), new Set(["booking-1-a", "booking-1-b"]));
  assert.deepEqual(transition.removedStayIds, []);
  assert.equal(JSON.stringify({ state, command }), before);
  assert.equal(state.bookings.length, 0);
  const days = inventory(transition.state);
  assert.equal(day(days, IDS.double).sellableUnits, 4);
  assert.equal(day(days, IDS.double, "2030-06-02").sellableUnits, 4);
  assert.equal(day(days, IDS.double, DEPARTURE).sellableUnits, 6);
  assert.equal(day(days, IDS.suite).sellableUnits, 2);
  assert.equal(transition.availabilityChanges.length, 2);
  assert.ok(transition.availabilityChanges.every(change => change.categoryId === IDS.double &&
    change.before.sellableUnits === 6 && change.after.sellableUnits === 4));
  assert.ok(command.rooms.every(room => !Object.hasOwn(room, "roomId") && !Object.hasOwn(room, "assignmentId")));
});

test("another tariff consumes the same room pool instead of duplicating available units", () => {
  const first = applyHotelBookingCommand(initial(), twoDoubles());
  const second = applyHotelBookingCommand(first.state, bookingCommand("booking-2", [bookedRoom("booking-2-a", { ratePlanId: IDS.doubleNonRefundable })]));
  const days = inventory(second.state);
  assert.equal(day(days, IDS.double).capacity, 6);
  assert.equal(day(days, IDS.double).reservedUnits, 3);
  assert.equal(day(days, IDS.double).sellableUnits, 3);
  assert.equal(day(days, IDS.suite).sellableUnits, 2);
});

test("same command and reordered room arrays are idempotent and emit no second inventory change", () => {
  const command = twoDoubles(), first = applyHotelBookingCommand(initial(), command);
  const replay = applyHotelBookingCommand(first.state, { ...command, rooms: [...command.rooms].reverse() });
  assert.equal(replay.outcome, "REPLAYED");
  assert.equal(replay.appliedVersion, 1);
  assert.equal(replay.state.commands.length, 1);
  assert.equal(replay.state.bookings.length, 1);
  assert.equal(replay.booking.version, 1);
  assert.deepEqual(replay.availabilityChanges, []);
  assert.deepEqual(replay.changedStayIds, []);
  assert.deepEqual(replay.removedStayIds, []);
  assert.equal(day(inventory(replay.state), IDS.double).sellableUnits, 4);
});

test("idempotency keys and optimistic versions reject conflicting writes", () => {
  const command = twoDoubles(), first = applyHotelBookingCommand(initial(), command);
  const snapshot = JSON.stringify(first.state);
  rejectsHotel(() => applyHotelBookingCommand(first.state, { ...command, rooms: command.rooms.slice(0, 1) }), "HOTEL_COMMAND_CONFLICT");
  rejectsHotel(() => applyHotelBookingCommand(first.state, { ...command, commandId: "stale-command", rooms: command.rooms.slice(0, 1) }), "HOTEL_VERSION_CONFLICT");
  rejectsHotel(() => applyHotelBookingCommand(first.state, { ...command, commandId: "source-change", expectedVersion: 1, source: "OTA" }), "HOTEL_BOOKING_SOURCE_IMMUTABLE");
  assert.equal(JSON.stringify(first.state), snapshot);
});

test("reducing two rooms to one restores one unit; full cancellation restores the remaining unit", () => {
  const command = twoDoubles(), first = applyHotelBookingCommand(initial(), command);
  const partial = applyHotelBookingCommand(first.state, { ...command, commandId: "partial-cancel", expectedVersion: 1, rooms: command.rooms.slice(0, 1) });
  assert.equal(partial.booking.status, "CONFIRMED");
  assert.equal(partial.booking.version, 2);
  assert.equal(day(inventory(partial.state), IDS.double).sellableUnits, 5);
  assert.deepEqual(partial.removedStayIds, ["booking-1-b"]);
  assert.deepEqual(partial.changedStayIds, []);
  assert.ok(partial.availabilityChanges.every(change => change.before.sellableUnits === 4 && change.after.sellableUnits === 5));
  const cancelled = applyHotelBookingCommand(partial.state, { ...command, commandId: "cancel-all", expectedVersion: 2, status: "CANCELLED", rooms: [] });
  assert.equal(cancelled.booking.status, "CANCELLED");
  assert.equal(cancelled.booking.version, 3);
  assert.deepEqual(cancelled.booking.rooms, []);
  assert.equal(day(inventory(cancelled.state), IDS.double).sellableUnits, 6);
  assert.deepEqual(cancelled.removedStayIds, ["booking-1-a"]);
  assert.ok(cancelled.availabilityChanges.every(change => change.before.sellableUnits === 5 && change.after.sellableUnits === 6));
});

test("a delayed replay cannot resurrect a cancelled booking or repeat its deltas", () => {
  const command = twoDoubles(), first = applyHotelBookingCommand(initial(), command);
  const cancel: HotelBookingCommand = { ...command, commandId: "cancel", expectedVersion: 1, status: "CANCELLED", rooms: [] };
  const cancelled = applyHotelBookingCommand(first.state, cancel);
  for (const prior of [command, cancel]) {
    const replay = applyHotelBookingCommand(cancelled.state, prior);
    assert.equal(replay.outcome, "REPLAYED");
    assert.equal(replay.booking.status, "CANCELLED");
    assert.equal(replay.booking.version, 2);
    assert.equal(replay.state.commands.length, 2);
    assert.deepEqual(replay.availabilityChanges, []);
    assert.deepEqual(replay.changedStayIds, []);
    assert.deepEqual(replay.removedStayIds, []);
    assert.equal(day(inventory(replay.state), IDS.double).sellableUnits, 6);
  }
  rejectsHotel(() => applyHotelBookingCommand(cancelled.state, { ...command, commandId: "late-new-confirmation", expectedVersion: 2 }), "HOTEL_BOOKING_CANCELLED");
});

test("an initial OTA cancellation creates a tombstone without inventory and fences later confirmation", () => {
  const command = bookingCommand("ota-cancel-first", [], { source: "OTA", status: "CANCELLED" });
  const cancellation = applyHotelBookingCommand(initial(), command);
  assert.equal(cancellation.booking.version, 1);
  assert.equal(cancellation.booking.status, "CANCELLED");
  assert.deepEqual(cancellation.availabilityChanges, []);
  assert.equal(day(inventory(cancellation.state), IDS.double).sellableUnits, 6);
  rejectsHotel(() => applyHotelBookingCommand(cancellation.state, { ...command,
    commandId: "late-ota-confirmation", expectedVersion: 1, status: "CONFIRMED", rooms: [bookedRoom("late-room")] }), "HOTEL_BOOKING_CANCELLED");
});

test("changing dates and category releases only previous nights and consumes the new category", () => {
  const command = twoDoubles(), first = applyHotelBookingCommand(initial(), command);
  const modified = applyHotelBookingCommand(first.state, { ...command, commandId: "move-stay", expectedVersion: 1,
    rooms: [command.rooms[0]!, { ...command.rooms[1]!, categoryId: IDS.suite, ratePlanId: IDS.suiteFlexible,
      arrivalDate: "2030-06-02", departureDate: "2030-06-04" }] });
  const days = inventory(modified.state);
  assert.equal(day(days, IDS.double, ARRIVAL).sellableUnits, 5);
  assert.equal(day(days, IDS.double, "2030-06-02").sellableUnits, 5);
  assert.equal(day(days, IDS.double, DEPARTURE).sellableUnits, 6);
  assert.equal(day(days, IDS.suite, ARRIVAL).sellableUnits, 2);
  assert.equal(day(days, IDS.suite, "2030-06-02").sellableUnits, 1);
  assert.equal(day(days, IDS.suite, DEPARTURE).sellableUnits, 1);
  assert.equal(day(days, IDS.suite, "2030-06-04").sellableUnits, 2);
  assert.deepEqual(modified.changedStayIds, ["booking-1-b"]);
  assert.deepEqual(modified.removedStayIds, []);
  assert.equal(modified.availabilityChanges.length, 4);
});

test("moving a booking to distant dates emits deltas only for old and new nights, not the gap", () => {
  const command = bookingCommand("move-far"), first = applyHotelBookingCommand(initial(), command);
  const moved = applyHotelBookingCommand(first.state, { ...command, commandId: "move-to-august", expectedVersion: 1,
    rooms: [{ ...command.rooms[0]!, arrivalDate: "2030-08-01", departureDate: "2030-08-03" }] });
  assert.deepEqual(new Set(moved.availabilityChanges.map(change => change.date)),
    new Set(["2030-06-01", "2030-06-02", "2030-08-01", "2030-08-02"]));
  assert.equal(day(inventory(moved.state), IDS.double).sellableUnits, 6);
  assert.equal(day(inventory(moved.state, "2030-08-01", "2030-08-04"), IDS.double, "2030-08-01").sellableUnits, 5);
});

test("a direct booking cannot oversell or partially reserve a multi-category request", () => {
  const state = deepFreeze(initial()), before = JSON.stringify(state);
  const oversized = bookingCommand("oversized-direct", [bookedRoom("one-double"),
    ...Array.from({ length: 3 }, (_, index) => bookedRoom(`too-many-suites-${index}`, { categoryId: IDS.suite, ratePlanId: IDS.suiteFlexible }))]);
  rejectsHotel(() => applyHotelBookingCommand(state, oversized), "HOTEL_INVENTORY_EXHAUSTED");
  assert.equal(JSON.stringify(state), before);
  assert.equal(state.bookings.length, 0);
  assert.equal(day(inventory(state), IDS.double).sellableUnits, 6);
  assert.equal(day(inventory(state), IDS.suite).sellableUnits, 2);
});

test("an accepted OTA booking is preserved when it exceeds capacity and exposes its deficit", () => {
  const command = bookingCommand("oversized-ota", [
    ...Array.from({ length: 7 }, (_, index) => bookedRoom(`ota-double-${index}`)),
    bookedRoom("ota-suite", { categoryId: IDS.suite, ratePlanId: IDS.suiteFlexible }),
  ], { source: "OTA" });
  const accepted = applyHotelBookingCommand(initial(), command);
  assert.equal(accepted.booking.rooms.length, 8);
  assert.equal(accepted.state.commands.length, 1);
  const days = inventory(accepted.state);
  assert.deepEqual(day(days, IDS.double), { categoryId: IDS.double, date: ARRIVAL, capacity: 6,
    blockedUnits: 0, reservedUnits: 7, sellableUnits: 0, overbookedUnits: 1 });
  assert.equal(day(days, IDS.suite).sellableUnits, 1);
  const preview = buildHotelAvailabilityPreview({ configuration: accepted.state.configuration,
    bookings: accepted.state.bookings, blocks: accepted.state.blocks, fromDate: ARRIVAL, toDate: "2030-06-05" });
  assert.equal(preview.payload.values.find(value => value.room_type_id === IDS.externalDouble && value.date === ARRIVAL)?.availability, 0);
  assert.deepEqual(preview.overbookings.map(value => `${value.categoryId}:${value.date}:${value.overbookedUnits}`),
    [`${IDS.double}:2030-06-01:1`, `${IDS.double}:2030-06-02:1`]);
  const replay = applyHotelBookingCommand(accepted.state, command);
  assert.equal(replay.outcome, "REPLAYED");
  assert.equal(day(inventory(replay.state), IDS.double).reservedUnits, 7);
  rejectsHotel(() => applyHotelBookingCommand(accepted.state, bookingCommand("new-direct")), "HOTEL_INVENTORY_EXHAUSTED");
});

test("a direct reservation can reduce or cancel inventory even while an OTA deficit remains", () => {
  const directCommand = twoDoubles("direct-first");
  const direct = applyHotelBookingCommand(initial(), directCommand);
  const ota = applyHotelBookingCommand(direct.state, bookingCommand("ota-later",
    Array.from({ length: 6 }, (_, index) => bookedRoom(`ota-later-${index}`)), { source: "OTA" }));
  assert.equal(day(inventory(ota.state), IDS.double).overbookedUnits, 2);
  const reduced = applyHotelBookingCommand(ota.state, { ...directCommand,
    commandId: "reduce-direct", expectedVersion: 1, rooms: directCommand.rooms.slice(0, 1) });
  assert.equal(day(inventory(reduced.state), IDS.double).reservedUnits, 7);
  assert.equal(day(inventory(reduced.state), IDS.double).overbookedUnits, 1);
  assert.equal(reduced.state.bookings.find(booking => booking.id === "ota-later")?.rooms.length, 6);
  rejectsHotel(() => applyHotelBookingCommand(reduced.state, { ...directCommand,
    commandId: "increase-direct", expectedVersion: 2 }), "HOTEL_INVENTORY_EXHAUSTED");
  const cancelled = applyHotelBookingCommand(reduced.state, { ...directCommand,
    commandId: "cancel-direct", expectedVersion: 2, status: "CANCELLED", rooms: [] });
  assert.equal(day(inventory(cancelled.state), IDS.double).reservedUnits, 6);
  assert.equal(day(inventory(cancelled.state), IDS.double).overbookedUnits, 0);
});

test("blocks reduce direct sale capacity and an OTA overflow includes blocked units in its deficit", () => {
  const state = createHotelInventoryState(hotelConfiguration(), [roomBlock("block-101", "physical-101"), roomBlock("block-102", "physical-102")]);
  const command = bookingCommand("five-rooms", Array.from({ length: 5 }, (_, index) => bookedRoom(`five-${index}`)));
  rejectsHotel(() => applyHotelBookingCommand(state, command), "HOTEL_INVENTORY_EXHAUSTED");
  const ota = applyHotelBookingCommand(state, { ...command, source: "OTA" });
  const value = day(inventory(ota.state), IDS.double);
  assert.equal(value.capacity, 6); assert.equal(value.blockedUnits, 2);
  assert.equal(value.reservedUnits, 5); assert.equal(value.sellableUnits, 0); assert.equal(value.overbookedUnits, 1);
});

test("organization, hotel, category and plan relationships cannot be crossed", () => {
  const state = initial(), command = twoDoubles();
  for (const scope of [
    { ...command.scope, organizationId: "other-organization" }, { ...command.scope, hotelId: "other-hotel" },
  ]) rejectsHotel(() => applyHotelBookingCommand(state, { ...command, scope }), "HOTEL_SCOPE_MISMATCH");
  for (const room of [
    { ...command.rooms[0]!, categoryId: "unknown-category" },
    { ...command.rooms[0]!, ratePlanId: IDS.suiteFlexible },
    { ...command.rooms[0]!, occupants: 3 },
    { ...command.rooms[0]!, departureDate: ARRIVAL },
  ]) rejectsHotel(() => applyHotelBookingCommand(state, { ...command, rooms: [room] }));
  const first = applyHotelBookingCommand(state, command);
  rejectsHotel(() => applyHotelBookingCommand(first.state, bookingCommand("another-booking", [command.rooms[0]!])), "HOTEL_STAY_ID_COLLISION");
});

test("complete-snapshot shape rejects empty confirmed bookings, cancelled rooms and duplicate stay IDs", () => {
  const state = initial();
  for (const command of [
    bookingCommand("empty-confirmed", []),
    bookingCommand("cancelled-with-room", [bookedRoom("not-empty")], { status: "CANCELLED" }),
    bookingCommand("duplicate-room", [bookedRoom("same-stay"), bookedRoom("same-stay")]),
  ]) rejectsHotel(() => applyHotelBookingCommand(state, command));
});

test("a retired stay ID remains owned by its original booking after partial or full cancellation", () => {
  const command = twoDoubles("owner-booking"), first = applyHotelBookingCommand(initial(), command);
  const partial = applyHotelBookingCommand(first.state, { ...command,
    commandId: "retire-one", expectedVersion: 1, rooms: command.rooms.slice(0, 1) });
  assert.deepEqual(partial.removedStayIds, ["owner-booking-b"]);
  rejectsHotel(() => applyHotelBookingCommand(partial.state, bookingCommand("other-booking", [command.rooms[1]!])), "HOTEL_STAY_ID_COLLISION");
  const cancelled = applyHotelBookingCommand(partial.state, { ...command,
    commandId: "retire-rest", expectedVersion: 2, status: "CANCELLED", rooms: [] });
  assert.deepEqual(cancelled.booking.rooms, []);
  for (const priorRoom of command.rooms) {
    rejectsHotel(() => applyHotelBookingCommand(cancelled.state, bookingCommand("different-guest-booking", [priorRoom])), "HOTEL_STAY_ID_COLLISION");
  }
  assert.equal(day(inventory(cancelled.state), IDS.double).sellableUnits, 6);
});

test("adjacent reservations use departure-exclusive dates without consuming a checkout night twice", () => {
  const first = applyHotelBookingCommand(initial(), bookingCommand("departing"));
  const second = applyHotelBookingCommand(first.state, bookingCommand("arriving", [bookedRoom("new-stay", {
    arrivalDate: DEPARTURE, departureDate: "2030-06-04",
  })]));
  const days = inventory(second.state);
  assert.equal(day(days, IDS.double, "2030-06-02").reservedUnits, 1);
  assert.equal(day(days, IDS.double, DEPARTURE).reservedUnits, 1);
  assert.equal(day(days, IDS.double, "2030-06-04").reservedUnits, 0);
});
