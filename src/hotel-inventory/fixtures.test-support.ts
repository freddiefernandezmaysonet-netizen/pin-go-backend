import assert from "node:assert/strict";
import { calculateHotelAvailability } from "./availability.js";
import {
  HotelInventoryError,
  type HotelBookedRoom,
  type HotelBookingCommand,
  type HotelConfiguration,
  type HotelInventoryDay,
  type HotelInventoryState,
  type HotelRoomBlock,
} from "./model.js";

export const IDS = {
  organization: "organization-test",
  hotel: "hotel-test",
  double: "category-double",
  suite: "category-suite",
  doubleFlexible: "rate-double-flexible",
  doubleNonRefundable: "rate-double-non-refundable",
  suiteFlexible: "rate-suite-flexible",
  suiteNonRefundable: "rate-suite-non-refundable",
  externalProperty: "10000000-0000-4000-8000-000000000001",
  externalDouble: "20000000-0000-4000-8000-000000000001",
  externalSuite: "20000000-0000-4000-8000-000000000002",
} as const;

export const ARRIVAL = "2030-06-01";
export const DEPARTURE = "2030-06-03";

/** Definitions only: titles do not implement cancellation, meal or price rules. */
export function hotelConfiguration(overrides: Partial<HotelConfiguration> = {}): HotelConfiguration {
  return {
    schemaVersion: 1,
    version: 1,
    scope: { organizationId: IDS.organization, hotelId: IDS.hotel },
    title: "Synthetic eight-room hotel",
    propertyType: "hotel",
    currency: "USD",
    timezone: "America/Puerto_Rico",
    categories: [
      { id: IDS.double, title: "Double", maxOccupancy: 2 },
      { id: IDS.suite, title: "Suite", maxOccupancy: 4 },
    ],
    rooms: [
      ...Array.from({ length: 6 }, (_, index) => ({
        id: `physical-${101 + index}`, categoryId: IDS.double, label: String(101 + index),
      })),
      ...Array.from({ length: 2 }, (_, index) => ({
        id: `physical-${201 + index}`, categoryId: IDS.suite, label: String(201 + index),
      })),
    ],
    ratePlans: [
      { id: IDS.doubleFlexible, categoryId: IDS.double, title: "Doble — Flexible", occupancy: 2, sellMode: "per_room" },
      { id: IDS.doubleNonRefundable, categoryId: IDS.double, title: "Doble — No reembolsable", occupancy: 2, sellMode: "per_room" },
      { id: IDS.suiteFlexible, categoryId: IDS.suite, title: "Suite — Flexible", occupancy: 4, sellMode: "per_room" },
      { id: IDS.suiteNonRefundable, categoryId: IDS.suite, title: "Suite — No reembolsable", occupancy: 4, sellMode: "per_room" },
    ],
    channexMapping: {
      propertyId: IDS.externalProperty,
      roomTypes: [
        { categoryId: IDS.double, propertyId: IDS.externalProperty, roomTypeId: IDS.externalDouble },
        { categoryId: IDS.suite, propertyId: IDS.externalProperty, roomTypeId: IDS.externalSuite },
      ],
      ratePlans: [
        { ratePlanId: IDS.doubleFlexible, propertyId: IDS.externalProperty, roomTypeId: IDS.externalDouble,
          externalRatePlanId: "30000000-0000-4000-8000-000000000001" },
        { ratePlanId: IDS.doubleNonRefundable, propertyId: IDS.externalProperty, roomTypeId: IDS.externalDouble,
          externalRatePlanId: "30000000-0000-4000-8000-000000000002" },
        { ratePlanId: IDS.suiteFlexible, propertyId: IDS.externalProperty, roomTypeId: IDS.externalSuite,
          externalRatePlanId: "30000000-0000-4000-8000-000000000003" },
        { ratePlanId: IDS.suiteNonRefundable, propertyId: IDS.externalProperty, roomTypeId: IDS.externalSuite,
          externalRatePlanId: "30000000-0000-4000-8000-000000000004" },
      ],
    },
    ...overrides,
  };
}

export function bookedRoom(id: string, overrides: Partial<HotelBookedRoom> = {}): HotelBookedRoom {
  return { id, categoryId: IDS.double, ratePlanId: IDS.doubleFlexible,
    arrivalDate: ARRIVAL, departureDate: DEPARTURE, occupants: 2, ...overrides };
}

export function bookingCommand(
  bookingId: string,
  rooms: readonly HotelBookedRoom[] = [bookedRoom(`${bookingId}-room-1`)],
  overrides: Partial<HotelBookingCommand> = {},
): HotelBookingCommand {
  return { commandId: `${bookingId}-create`, bookingId,
    scope: { organizationId: IDS.organization, hotelId: IDS.hotel },
    expectedVersion: 0, source: "DIRECT", status: "CONFIRMED", rooms, ...overrides };
}

export function roomBlock(id: string, roomId: string, overrides: Partial<HotelRoomBlock> = {}): HotelRoomBlock {
  return { id, scope: { organizationId: IDS.organization, hotelId: IDS.hotel }, roomId,
    fromDate: ARRIVAL, toDate: DEPARTURE, reason: "OUT_OF_SERVICE", ...overrides };
}

export function inventory(state: HotelInventoryState, fromDate = ARRIVAL, toDate = "2030-06-05") {
  return calculateHotelAvailability({ configuration: state.configuration, bookings: state.bookings,
    blocks: state.blocks, fromDate, toDate });
}

export function day(values: readonly HotelInventoryDay[], categoryId: string, date = ARRIVAL): HotelInventoryDay {
  const matches = values.filter(value => value.categoryId === categoryId && value.date === date);
  assert.equal(matches.length, 1, `one inventory value for ${categoryId} on ${date}`);
  return matches[0]!;
}

export function rejectsHotel(work: () => unknown, code?: string): void {
  assert.throws(work, error => error instanceof HotelInventoryError && (!code || error.code === code));
}

export function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
