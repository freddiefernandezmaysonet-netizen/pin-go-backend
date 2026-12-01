import { createHash } from "node:crypto";
import {
  applyHotelBookingCommand,
  validateHotelInventoryState,
} from "../hotel-inventory/booking-state.js";
import { assertHotelDate, hotelDateKeys } from "../hotel-inventory/configuration.js";
import {
  HotelInventoryError,
  type HotelBookedRoom,
  type HotelBooking,
  type HotelInventoryState,
  type HotelPhysicalRoom,
  type HotelScope,
} from "../hotel-inventory/model.js";
import {
  HotelStayChangeError,
  type HotelLogicalStay,
  type HotelStayChangeRequest,
  type HotelStayPlan,
  type HotelStaySegment,
  type PlannedHotelStayChange,
} from "./model.js";

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const ROOM_KEYS = ["id", "categoryId", "ratePlanId", "arrivalDate", "departureDate", "occupants"] as const;
const compareText = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0;

function fail(status: number, code: string): never {
  throw new HotelStayChangeError(status, code);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value: unknown, required: readonly string[], optional: readonly string[] = []): boolean {
  if (!record(value)) return false;
  const keys = Reflect.ownKeys(value);
  return required.every(key => Object.hasOwn(value, key)) &&
    keys.every(key => typeof key === "string" && (required.includes(key) || optional.includes(key)));
}

function validId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value);
}

function positiveVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Returned plans and transitions cannot be changed through an input alias. */
function frozenCopy<T>(value: T): T {
  let copy: T;
  try { copy = structuredClone(value); }
  catch { return fail(409, "HOTEL_STAY_PLAN_INVALID"); }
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

/** Parse an explicit operation; never accept a caller-supplied replacement plan. */
export function parseHotelStayChangeRequest(raw: unknown): HotelStayChangeRequest {
  const invalid = (): never => fail(400, "HOTEL_STAY_CHANGE_INVALID");
  if (!record(raw) || !validId(raw.requestId) || !validId(raw.bookingId) ||
      !positiveVersion(raw.expectedBookingVersion)) return invalid();
  const baseKeys = ["requestId", "bookingId", "expectedBookingVersion", "kind"];
  const base = { requestId: raw.requestId, bookingId: raw.bookingId,
    expectedBookingVersion: raw.expectedBookingVersion };
  switch (raw.kind) {
    case "ASSIGN_ROOM": {
      if (!exactKeys(raw, [...baseKeys, "logicalStayId", "roomId"]) ||
          !validId(raw.logicalStayId) || !validId(raw.roomId)) return invalid();
      return frozenCopy({ ...base, kind: "ASSIGN_ROOM", logicalStayId: raw.logicalStayId, roomId: raw.roomId });
    }
    case "EXTEND_STAY": {
      if (!exactKeys(raw, [...baseKeys, "logicalStayId", "departureDate"], ["roomId", "ratePlanId"]) ||
          !validId(raw.logicalStayId) || (Object.hasOwn(raw, "roomId") && !validId(raw.roomId)) ||
          (Object.hasOwn(raw, "ratePlanId") && !validId(raw.ratePlanId))) return invalid();
      try { assertHotelDate(raw.departureDate); } catch { return invalid(); }
      return frozenCopy({ ...base, kind: "EXTEND_STAY", logicalStayId: raw.logicalStayId,
        departureDate: raw.departureDate,
        ...(Object.hasOwn(raw, "roomId") ? { roomId: raw.roomId as string } : {}),
        ...(Object.hasOwn(raw, "ratePlanId") ? { ratePlanId: raw.ratePlanId as string } : {}),
      });
    }
    case "MOVE_ROOM": {
      if (!exactKeys(raw, [...baseKeys, "logicalStayId", "effectiveDate", "roomId", "ratePlanId"]) ||
          !validId(raw.logicalStayId) || !validId(raw.roomId) || !validId(raw.ratePlanId)) return invalid();
      try { assertHotelDate(raw.effectiveDate); } catch { return invalid(); }
      return frozenCopy({ ...base, kind: "MOVE_ROOM", logicalStayId: raw.logicalStayId,
        effectiveDate: raw.effectiveDate, roomId: raw.roomId, ratePlanId: raw.ratePlanId });
    }
    case "CANCEL_BOOKING": {
      if (!exactKeys(raw, baseKeys)) return invalid();
      return frozenCopy({ ...base, kind: "CANCEL_BOOKING" });
    }
    default: return invalid();
  }
}

function commandIdentity(scope: HotelScope, bookingId: string, requestId: string): string {
  if (!exactKeys(scope, ["organizationId", "hotelId"]) || !validId(scope.organizationId) ||
      !validId(scope.hotelId) || !validId(bookingId) || !validId(requestId)) {
    fail(400, "HOTEL_STAY_CHANGE_INVALID");
  }
  return createHash("sha256")
    .update(JSON.stringify([scope.organizationId, scope.hotelId, bookingId, requestId]))
    .digest("hex");
}

export function hotelStayChangeCommandId(scope: HotelScope, bookingId: string, requestId: string): string {
  return `hsc_${commandIdentity(scope, bookingId, requestId)}`;
}

function hotelStaySegmentId(scope: HotelScope, bookingId: string, requestId: string): string {
  return `hss_${commandIdentity(scope, bookingId, requestId)}`;
}

function inventoryRoom(segment: HotelBookedRoom): HotelBookedRoom {
  return { id: segment.id, categoryId: segment.categoryId, ratePlanId: segment.ratePlanId,
    arrivalDate: segment.arrivalDate, departureDate: segment.departureDate, occupants: segment.occupants };
}

function flattenPlan(plan: HotelStayPlan): HotelBookedRoom[] {
  return plan.logicalStays.flatMap(stay => stay.segments.map(inventoryRoom))
    .sort((left, right) => compareText(left.id, right.id));
}

function bookingInState(state: HotelInventoryState, bookingId: string): HotelBooking {
  return state.bookings.find(booking => booking.id === bookingId) ?? fail(404, "HOTEL_BOOKING_NOT_FOUND");
}

/** This checks plan identity and its exact inventory projection. Physical
 * collisions and blocks are deliberately checked separately, so a historical
 * plan can be validated against its historical booking snapshot. */
function assertPlan(state: HotelInventoryState, plan: HotelStayPlan): void {
  const invalid = (): never => fail(409, "HOTEL_STAY_PLAN_INVALID");
  if (!exactKeys(plan, ["schemaVersion", "configurationVersion", "scope", "bookingId", "bookingVersion", "logicalStays"]) ||
      plan.schemaVersion !== 1 || !positiveVersion(plan.configurationVersion) ||
      !positiveVersion(plan.bookingVersion) || !validId(plan.bookingId) || !Array.isArray(plan.logicalStays)) return invalid();
  if (!exactKeys(plan.scope, ["organizationId", "hotelId"]) ||
      plan.scope.organizationId !== state.configuration.scope.organizationId ||
      plan.scope.hotelId !== state.configuration.scope.hotelId) fail(409, "HOTEL_SCOPE_MISMATCH");
  const booking = bookingInState(state, plan.bookingId);
  if (plan.configurationVersion !== state.configuration.version || plan.bookingVersion !== booking.version) {
    fail(409, "HOTEL_STAY_PLAN_STALE");
  }
  if ((booking.status === "CANCELLED" && plan.logicalStays.length !== 0) ||
      (booking.status === "CONFIRMED" && plan.logicalStays.length === 0)) return invalid();

  const identities = new Set([
    ...booking.rooms.map(room => room.id),
    ...state.commands.filter(command => command.bookingId === booking.id).flatMap(command => command.stayIds),
  ]);
  const rooms = new Map(state.configuration.rooms.map(room => [room.id, room]));
  const logicalIds = new Set<string>();
  const segmentIds = new Set<string>();
  for (const stay of plan.logicalStays) {
    if (!exactKeys(stay, ["id", "segments"]) || !validId(stay.id) || !identities.has(stay.id) ||
        logicalIds.has(stay.id) || !Array.isArray(stay.segments) || stay.segments.length === 0) return invalid();
    logicalIds.add(stay.id);
    let previous: HotelStaySegment | undefined;
    for (const segment of stay.segments) {
      if (!exactKeys(segment, [...ROOM_KEYS, "roomId"]) || !validId(segment.id) ||
          segmentIds.has(segment.id) || (segment.roomId !== null && !validId(segment.roomId))) return invalid();
      segmentIds.add(segment.id);
      if (previous && (previous.departureDate !== segment.arrivalDate || previous.occupants !== segment.occupants)) {
        return invalid();
      }
      if (segment.roomId !== null) {
        const room = rooms.get(segment.roomId);
        if (!room || room.categoryId !== segment.categoryId) return invalid();
      }
      previous = segment;
    }
  }
  if (booking.rooms.some(room => !exactKeys(room, ROOM_KEYS))) return invalid();
  const expectedRooms = booking.rooms.map(inventoryRoom).sort((left, right) => compareText(left.id, right.id));
  if (JSON.stringify(flattenPlan(plan)) !== JSON.stringify(expectedRooms)) return invalid();
}

export function validateHotelStayPlan(state: HotelInventoryState, plan: HotelStayPlan): void {
  validateHotelInventoryState(state);
  assertPlan(state, plan);
}

export function initialHotelStayPlan(state: HotelInventoryState, bookingId: string): HotelStayPlan {
  validateHotelInventoryState(state);
  if (!validId(bookingId)) fail(400, "HOTEL_STAY_CHANGE_INVALID");
  const booking = bookingInState(state, bookingId);
  const plan: HotelStayPlan = { schemaVersion: 1, configurationVersion: state.configuration.version,
    scope: { ...state.configuration.scope }, bookingId: booking.id, bookingVersion: booking.version,
    logicalStays: booking.rooms.map(room => ({ id: room.id, segments: [{ ...inventoryRoom(room), roomId: null }] }))
      .sort((left, right) => compareText(left.id, right.id)),
  };
  assertPlan(state, plan);
  return frozenCopy(plan);
}

function overlaps(from: string, to: string, otherFrom: string, otherTo: string): boolean {
  return from < otherTo && otherFrom < to;
}

function assertPhysicalPlans(state: HotelInventoryState, plans: readonly HotelStayPlan[]): void {
  if (!Array.isArray(plans)) fail(409, "HOTEL_STAY_PLAN_INVALID");
  const bookingIds = new Set<string>();
  const assignments = new Map<string, HotelStaySegment[]>();
  for (const plan of plans as readonly HotelStayPlan[]) {
    assertPlan(state, plan);
    if (bookingIds.has(plan.bookingId)) fail(409, "HOTEL_STAY_PLAN_INVALID");
    bookingIds.add(plan.bookingId);
    for (const segment of plan.logicalStays.flatMap(stay => stay.segments)) {
      if (segment.roomId === null) continue;
      if (state.blocks.some(block => block.roomId === segment.roomId &&
          overlaps(segment.arrivalDate, segment.departureDate, block.fromDate, block.toDate))) {
        fail(409, "HOTEL_ROOM_BLOCKED");
      }
      const assigned = assignments.get(segment.roomId) ?? [];
      assigned.push(segment);
      assignments.set(segment.roomId, assigned);
    }
  }
  for (const assigned of assignments.values()) {
    assigned.sort((left, right) => compareText(left.arrivalDate, right.arrivalDate) ||
      compareText(left.departureDate, right.departureDate) || compareText(left.id, right.id));
    for (let index = 1; index < assigned.length; index++) {
      if (assigned[index - 1]!.departureDate > assigned[index]!.arrivalDate) {
        fail(409, "HOTEL_ROOM_UNAVAILABLE");
      }
    }
  }
}

/** Call with every persisted managed plan while holding the hotel's inventory
 * lock. Unassigned bookings still reserve category inventory in the core state. */
export function validateHotelPhysicalPlans(state: HotelInventoryState, plans: readonly HotelStayPlan[]): void {
  validateHotelInventoryState(state);
  assertPhysicalPlans(state, plans);
}

function destinationRoom(state: HotelInventoryState, roomId: string): HotelPhysicalRoom {
  return state.configuration.rooms.find(room => room.id === roomId) ?? fail(404, "HOTEL_ROOM_NOT_FOUND");
}

function assertDestinationRate(state: HotelInventoryState, room: HotelPhysicalRoom, ratePlanId: string): void {
  const rate = state.configuration.ratePlans.find(plan => plan.id === ratePlanId);
  if (!rate || rate.categoryId !== room.categoryId) fail(409, "HOTEL_RATE_PLAN_MISMATCH");
}

/** Plans local nights only. It neither releases a guest credential nor claims
 * that a room is clean or that an intraday physical transfer has completed. */
export function planHotelStayChange(
  state: HotelInventoryState,
  currentPlan: HotelStayPlan,
  otherPlans: readonly HotelStayPlan[],
  input: HotelStayChangeRequest,
  today: string,
): PlannedHotelStayChange {
  const request = parseHotelStayChangeRequest(input);
  assertHotelDate(today);
  validateHotelInventoryState(state);
  assertPlan(state, currentPlan);
  if (request.bookingId !== currentPlan.bookingId) fail(409, "HOTEL_STAY_PLAN_INVALID");
  const booking = bookingInState(state, request.bookingId);
  if (request.expectedBookingVersion !== booking.version) fail(409, "HOTEL_VERSION_CONFLICT");
  if (booking.status === "CANCELLED") fail(409, "HOTEL_BOOKING_CANCELLED");
  if (!Array.isArray(otherPlans)) fail(409, "HOTEL_STAY_PLAN_INVALID");
  assertPhysicalPlans(state, [currentPlan, ...otherPlans]);

  let logicalStays: readonly HotelLogicalStay[];
  if (request.kind === "CANCEL_BOOKING") {
    const firstArrival = currentPlan.logicalStays.map(stay => stay.segments[0]!.arrivalDate).sort(compareText)[0]!;
    if (today >= firstArrival) fail(409, "HOTEL_BOOKING_ALREADY_STARTED");
    logicalStays = [];
  } else {
    const selected = currentPlan.logicalStays.find(stay => stay.id === request.logicalStayId) ??
      fail(404, "HOTEL_LOGICAL_STAY_NOT_FOUND");
    const first = selected.segments[0]!;
    const last = selected.segments[selected.segments.length - 1]!;
    let segments: readonly HotelStaySegment[];
    switch (request.kind) {
      case "ASSIGN_ROOM": {
        if (today > first.arrivalDate) fail(409, "HOTEL_STAY_CHANGE_IN_PAST");
        if (selected.segments.some(segment => segment.roomId !== null)) fail(409, "HOTEL_ROOM_ALREADY_ASSIGNED");
        const destination = destinationRoom(state, request.roomId);
        if (selected.segments.some(segment => segment.categoryId !== destination.categoryId)) {
          fail(409, "HOTEL_ROOM_CATEGORY_MISMATCH");
        }
        segments = selected.segments.map(segment => ({ ...segment, roomId: destination.id }));
        break;
      }
      case "EXTEND_STAY": {
        if (last.departureDate < today) fail(409, "HOTEL_STAY_CHANGE_IN_PAST");
        if (request.departureDate <= last.departureDate) fail(409, "HOTEL_STAY_EXTENSION_INVALID");
        if (last.roomId === null) fail(409, "HOTEL_ROOM_ASSIGNMENT_REQUIRED");
        hotelDateKeys(last.departureDate, request.departureDate);
        const destination = destinationRoom(state, request.roomId ?? last.roomId);
        const ratePlanId = request.ratePlanId ?? last.ratePlanId;
        assertDestinationRate(state, destination, ratePlanId);
        segments = [...selected.segments, {
          id: hotelStaySegmentId(currentPlan.scope, booking.id, request.requestId),
          roomId: destination.id, categoryId: destination.categoryId, ratePlanId,
          arrivalDate: last.departureDate, departureDate: request.departureDate, occupants: last.occupants,
        }];
        break;
      }
      case "MOVE_ROOM": {
        if (request.effectiveDate < today) fail(409, "HOTEL_STAY_CHANGE_IN_PAST");
        if (request.effectiveDate < first.arrivalDate || request.effectiveDate >= last.departureDate) {
          fail(409, "HOTEL_ROOM_MOVE_INVALID");
        }
        if (selected.segments.some(segment => segment.roomId === null)) fail(409, "HOTEL_ROOM_ASSIGNMENT_REQUIRED");
        const destination = destinationRoom(state, request.roomId);
        assertDestinationRate(state, destination, request.ratePlanId);
        const replaced = selected.segments.filter(segment => segment.departureDate > request.effectiveDate);
        if (replaced.every(segment => segment.roomId === destination.id && segment.ratePlanId === request.ratePlanId)) {
          fail(409, "HOTEL_STAY_CHANGE_NOOP");
        }
        const prefix = selected.segments.filter(segment => segment.arrivalDate < request.effectiveDate)
          .map(segment => segment.departureDate <= request.effectiveDate ? segment :
            { ...segment, departureDate: request.effectiveDate });
        segments = [...prefix, {
          id: hotelStaySegmentId(currentPlan.scope, booking.id, request.requestId),
          roomId: destination.id, categoryId: destination.categoryId, ratePlanId: request.ratePlanId,
          arrivalDate: request.effectiveDate, departureDate: last.departureDate, occupants: first.occupants,
        }];
        break;
      }
    }
    logicalStays = currentPlan.logicalStays.map(stay => stay.id === selected.id ? { id: stay.id, segments } : stay);
  }

  const proposedPlan: HotelStayPlan = { ...currentPlan, bookingVersion: booking.version + 1, logicalStays };
  const transition = applyHotelBookingCommand(state, {
    commandId: hotelStayChangeCommandId(currentPlan.scope, booking.id, request.requestId),
    scope: { ...currentPlan.scope }, bookingId: booking.id, expectedVersion: booking.version,
    source: booking.source, status: request.kind === "CANCEL_BOOKING" ? "CANCELLED" : "CONFIRMED",
    rooms: flattenPlan(proposedPlan),
  });
  // OTA imports retain externally accepted demand in the core. A voluntary
  // hotel change has no permission to introduce a new inventory deficit.
  const deficit = transition.availabilityChanges.find(change => change.after.overbookedUnits > change.before.overbookedUnits);
  if (deficit) throw new HotelInventoryError("HOTEL_INVENTORY_EXHAUSTED", {
    categoryId: deficit.categoryId, date: deficit.date,
    before: deficit.before.overbookedUnits, after: deficit.after.overbookedUnits,
  });
  if (transition.outcome !== "APPLIED") fail(409, "HOTEL_STAY_PLAN_INVALID");
  const afterPlan: HotelStayPlan = { ...proposedPlan, bookingVersion: transition.booking.version };
  assertPhysicalPlans(transition.state, [afterPlan, ...otherPlans]);
  return frozenCopy({ request, beforePlan: currentPlan, afterPlan, transition });
}

/** Convert an injected instant using the hotel's timezone, never the server's
 * implicit timezone or the guest's device date. No clock is read here. */
export function hotelLocalDate(now: Date, timezone: string): string {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime()) || typeof timezone !== "string" ||
      !timezone.trim() || timezone !== timezone.trim() || /^[+-]/.test(timezone)) {
    fail(500, "HOTEL_LOCAL_DATE_INVALID");
  }
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
      calendar: "gregory", numberingSystem: "latn",
    }).formatToParts(now);
    const part = (type: string): string => parts.find(value => value.type === type)?.value ?? "";
    const date = `${part("year").padStart(4, "0")}-${part("month")}-${part("day")}`;
    assertHotelDate(date);
    return date;
  } catch { return fail(500, "HOTEL_LOCAL_DATE_INVALID"); }
}
