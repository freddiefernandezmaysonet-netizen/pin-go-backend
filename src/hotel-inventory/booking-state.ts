import { createHash } from "node:crypto";
import {
  hotelDateKeys,
  validateHotelBooking,
  validateHotelBookings,
  validateHotelConfiguration,
  validateHotelRoomBlocks,
} from "./configuration.js";
import { calculateHotelAvailability } from "./availability.js";
import {
  HotelInventoryError,
  type HotelAppliedCommand,
  type HotelAvailabilityChange,
  type HotelBookedRoom,
  type HotelBooking,
  type HotelBookingCommand,
  type HotelBookingTransition,
  type HotelConfiguration,
  type HotelInventoryDay,
  type HotelInventoryState,
  type HotelRoomBlock,
  type HotelScope,
} from "./model.js";

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const fail = (code: string, details: Record<string, unknown> = {}): never => {
  throw new HotelInventoryError(code, details);
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value: unknown, keys: readonly string[], errorCode: string): void {
  if (!isRecord(value) || Object.keys(value).length !== keys.length ||
      keys.some(key => !Object.hasOwn(value, key))) fail(errorCode);
}

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
}

function assertScope(scope: unknown, expected: HotelScope): void {
  exactKeys(scope, ["organizationId", "hotelId"], "HOTEL_SCOPE_MISMATCH");
  const candidate = scope as HotelScope;
  if (candidate.organizationId !== expected.organizationId || candidate.hotelId !== expected.hotelId) {
    fail("HOTEL_SCOPE_MISMATCH");
  }
}

/** Copies prevent a caller from changing a previously returned state by alias. */
function frozenCopy<T>(value: T): T {
  let copy: T;
  try { copy = structuredClone(value); } catch { return fail("HOTEL_STATE_INVALID"); }
  const seen = new WeakSet<object>();
  const freeze = (item: unknown): void => {
    if (!item || typeof item !== "object" || seen.has(item)) return;
    seen.add(item);
    for (const child of Object.values(item)) freeze(child);
    Object.freeze(item);
  };
  freeze(copy);
  return copy;
}

/** Revalidate a reconstructed persistence snapshot before treating it as state. */
export function validateHotelInventoryState(state: HotelInventoryState): void {
  exactKeys(state, ["schemaVersion", "configuration", "bookings", "blocks", "commands"], "HOTEL_STATE_INVALID");
  if (state.schemaVersion !== 1 || !Array.isArray(state.bookings) ||
      !Array.isArray(state.blocks) || !Array.isArray(state.commands)) fail("HOTEL_STATE_INVALID");
  validateHotelConfiguration(state.configuration);
  validateHotelBookings(state.configuration, state.bookings);
  validateHotelRoomBlocks(state.configuration, state.blocks);

  const bookings = new Map(state.bookings.map(booking => [booking.id, booking]));
  const seenCommands = new Set<string>();
  const stayOwners = new Map(state.bookings.flatMap(booking =>
    booking.rooms.map(room => [room.id, booking.id] as const)));
  for (const command of state.commands) {
    exactKeys(command, ["commandId", "fingerprint", "bookingId", "appliedVersion", "stayIds"], "HOTEL_STATE_INVALID");
    if (!validId(command.commandId) || !validId(command.bookingId) ||
        typeof command.fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(command.fingerprint) ||
        !Number.isSafeInteger(command.appliedVersion) || command.appliedVersion < 1 ||
        !Array.isArray(command.stayIds) || seenCommands.has(command.commandId)) fail("HOTEL_STATE_INVALID");
    const booking = bookings.get(command.bookingId);
    if (!booking || command.appliedVersion > booking.version) fail("HOTEL_STATE_INVALID");
    const commandStays = new Set<string>();
    for (const stayId of command.stayIds) {
      const owner = stayOwners.get(stayId);
      if (!validId(stayId) || commandStays.has(stayId) || (owner && owner !== command.bookingId)) {
        fail("HOTEL_STATE_INVALID");
      }
      commandStays.add(stayId);
      stayOwners.set(stayId, command.bookingId);
    }
    seenCommands.add(command.commandId);
  }
}

function canonicalRoom(room: HotelBookedRoom): HotelBookedRoom {
  return {
    id: room.id,
    categoryId: room.categoryId,
    ratePlanId: room.ratePlanId,
    arrivalDate: room.arrivalDate,
    departureDate: room.departureDate,
    occupants: room.occupants,
  };
}

/** Validate syntax before hashing; current inventory semantics are checked only
 * for a new command, so an old retry cannot restore its obsolete snapshot. */
function canonicalCommand(command: HotelBookingCommand, scope: HotelScope): HotelBookingCommand {
  exactKeys(command, ["commandId", "scope", "expectedVersion", "bookingId", "source", "status", "rooms"], "HOTEL_COMMAND_INVALID");
  assertScope(command.scope, scope);
  if (!validId(command.commandId) || !validId(command.bookingId) ||
      !Number.isSafeInteger(command.expectedVersion) || command.expectedVersion < 0 ||
      !["DIRECT", "OTA"].includes(command.source) ||
      !["CONFIRMED", "CANCELLED"].includes(command.status) || !Array.isArray(command.rooms)) {
    fail("HOTEL_COMMAND_INVALID");
  }
  const roomIds = new Set<string>();
  for (const room of command.rooms) {
    exactKeys(room, ["id", "categoryId", "ratePlanId", "arrivalDate", "departureDate", "occupants"], "HOTEL_COMMAND_INVALID");
    if (!validId(room.id) || !validId(room.categoryId) || !validId(room.ratePlanId) ||
        typeof room.arrivalDate !== "string" || typeof room.departureDate !== "string" ||
        !Number.isSafeInteger(room.occupants) || room.occupants < 1 || roomIds.has(room.id)) {
      fail("HOTEL_COMMAND_INVALID");
    }
    hotelDateKeys(room.arrivalDate, room.departureDate);
    roomIds.add(room.id);
  }
  return {
    commandId: command.commandId,
    scope: { organizationId: scope.organizationId, hotelId: scope.hotelId },
    expectedVersion: command.expectedVersion,
    bookingId: command.bookingId,
    source: command.source,
    status: command.status,
    rooms: command.rooms.map(canonicalRoom).sort((a, b) => compareText(a.id, b.id)),
  };
}

const commandFingerprint = (command: HotelBookingCommand): string =>
  createHash("sha256").update(JSON.stringify(command)).digest("hex");

const inventoryKey = (categoryId: string, date: string): string => JSON.stringify([categoryId, date]);

function nextDate(date: string): string {
  const result = new Date(`${date}T00:00:00.000Z`);
  result.setUTCDate(result.getUTCDate() + 1);
  return result.toISOString().slice(0, 10);
}

/** Only old and new nights matter; moving a booking years forward must not
 * generate updates for the intervening dates. Long adjacent ranges are batched. */
function affectedDateRanges(rooms: readonly HotelBookedRoom[]): {
  keys: Set<string>;
  ranges: Array<{ fromDate: string; toDate: string }>;
} {
  const keys = new Set<string>();
  const dates = new Set<string>();
  for (const room of rooms) {
    for (const date of hotelDateKeys(room.arrivalDate, room.departureDate)) {
      keys.add(inventoryKey(room.categoryId, date));
      dates.add(date);
    }
  }
  const sorted = [...dates].sort(compareText);
  const ranges: Array<{ fromDate: string; toDate: string }> = [];
  let start: string | undefined;
  let last: string | undefined;
  let length = 0;
  for (const date of sorted) {
    if (start !== undefined && last !== undefined && (date !== nextDate(last) || length >= 730)) {
      ranges.push({ fromDate: start, toDate: nextDate(last) });
      start = undefined;
      length = 0;
    }
    start ??= date;
    last = date;
    length++;
  }
  if (start !== undefined && last !== undefined) ranges.push({ fromDate: start, toDate: nextDate(last) });
  return { keys, ranges };
}

function inventoryChanged(before: HotelInventoryDay, after: HotelInventoryDay): boolean {
  return before.capacity !== after.capacity || before.blockedUnits !== after.blockedUnits ||
    before.reservedUnits !== after.reservedUnits || before.sellableUnits !== after.sellableUnits ||
    before.overbookedUnits !== after.overbookedUnits;
}

function availabilityChanges(
  state: HotelInventoryState,
  bookings: readonly HotelBooking[],
  previous: HotelBooking | undefined,
  next: HotelBooking,
): HotelAvailabilityChange[] {
  const affected = affectedDateRanges([...(previous?.rooms ?? []), ...next.rooms]);
  const changes: HotelAvailabilityChange[] = [];
  for (const range of affected.ranges) {
    const base = { configuration: state.configuration, blocks: state.blocks, ...range };
    const beforeDays = calculateHotelAvailability({ ...base, bookings: state.bookings });
    const afterDays = calculateHotelAvailability({ ...base, bookings });
    const beforeByKey = new Map(beforeDays.map(day => [inventoryKey(day.categoryId, day.date), day]));
    for (const after of afterDays) {
      const key = inventoryKey(after.categoryId, after.date);
      if (!affected.keys.has(key)) continue;
      const before = beforeByKey.get(key) ?? fail("HOTEL_STATE_INVALID");
      if (inventoryChanged(before, after)) {
        changes.push({ categoryId: after.categoryId, date: after.date, before, after });
      }
    }
  }
  return changes.sort((a, b) => compareText(a.date, b.date) || compareText(a.categoryId, b.categoryId));
}

export function createHotelInventoryState(
  configuration: HotelConfiguration,
  blocks: readonly HotelRoomBlock[] = [],
): HotelInventoryState {
  validateHotelConfiguration(configuration);
  validateHotelRoomBlocks(configuration, blocks);
  return frozenCopy({ schemaVersion: 1, configuration, bookings: [], blocks, commands: [] });
}

/** This is a deterministic domain transition, not a database transaction.
 * Production must persist the booking, command journal, and resulting intents
 * atomically under the same inventory/concurrency boundary. */
export function applyHotelBookingCommand(
  state: HotelInventoryState,
  input: HotelBookingCommand,
): HotelBookingTransition {
  validateHotelInventoryState(state);
  const command = canonicalCommand(input, state.configuration.scope);
  const fingerprint = commandFingerprint(command);
  const priorCommand = state.commands.find(item => item.commandId === command.commandId);
  const previous = state.bookings.find(item => item.id === command.bookingId);

  if (priorCommand) {
    if (priorCommand.fingerprint !== fingerprint) fail("HOTEL_COMMAND_CONFLICT");
    const currentBooking = previous ?? fail("HOTEL_STATE_INVALID");
    if (priorCommand.bookingId !== currentBooking.id) fail("HOTEL_STATE_INVALID");
    return frozenCopy({ outcome: "REPLAYED", state, booking: currentBooking,
      appliedVersion: priorCommand.appliedVersion, availabilityChanges: [], removedStayIds: [], changedStayIds: [] });
  }

  const currentVersion = previous?.version ?? 0;
  if (command.expectedVersion !== currentVersion || currentVersion >= Number.MAX_SAFE_INTEGER) {
    fail("HOTEL_VERSION_CONFLICT", { expectedVersion: command.expectedVersion, currentVersion });
  }
  if (previous && previous.source !== command.source) fail("HOTEL_BOOKING_SOURCE_IMMUTABLE");
  if (previous?.status === "CANCELLED" && command.status !== "CANCELLED") fail("HOTEL_BOOKING_CANCELLED");

  const booking: HotelBooking = { id: command.bookingId, scope: command.scope,
    version: currentVersion + 1, source: command.source, status: command.status, rooms: command.rooms };
  validateHotelBooking(state.configuration, booking);
  const newStayIds = new Set(booking.rooms.map(room => room.id));
  if (state.bookings.some(item => item.id !== booking.id && item.rooms.some(room => newStayIds.has(room.id))) ||
      state.commands.some(item => item.bookingId !== booking.id && item.stayIds.some(id => newStayIds.has(id)))) {
    fail("HOTEL_STAY_ID_COLLISION");
  }

  const bookings = [...state.bookings.filter(item => item.id !== booking.id), booking]
    .sort((a, b) => compareText(a.id, b.id));
  const changes = availabilityChanges(state, bookings, previous, booking);
  if (booking.source === "DIRECT") {
    const deficit = changes.find(change => change.after.overbookedUnits > change.before.overbookedUnits);
    if (deficit) fail("HOTEL_INVENTORY_EXHAUSTED", {
      categoryId: deficit.categoryId, date: deficit.date,
      before: deficit.before.overbookedUnits, after: deficit.after.overbookedUnits,
    });
  }

  const priorRooms = new Map((previous?.rooms ?? []).map(room => [room.id, room]));
  const removedStayIds = [...priorRooms.keys()].filter(id => !newStayIds.has(id)).sort(compareText);
  const changedStayIds = booking.rooms.filter(room => {
    const prior = priorRooms.get(room.id);
    return !prior || JSON.stringify(canonicalRoom(prior)) !== JSON.stringify(canonicalRoom(room));
  }).map(room => room.id).sort(compareText);
  // Retain old and new ownership even when a snapshot removes the last stay.
  // Cancellation is not permission for another booking to reuse its identifiers.
  const journal: HotelAppliedCommand = { commandId: command.commandId, fingerprint,
    bookingId: booking.id, appliedVersion: booking.version,
    stayIds: [...new Set([...priorRooms.keys(), ...newStayIds])].sort(compareText) };

  return frozenCopy({ outcome: "APPLIED", booking, appliedVersion: booking.version,
    state: { ...state, bookings, commands: [...state.commands, journal] },
    availabilityChanges: changes, removedStayIds, changedStayIds });
}
