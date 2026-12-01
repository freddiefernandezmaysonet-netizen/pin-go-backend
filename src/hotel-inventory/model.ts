/** Domain contract only. No HTTP, Channex transport, payment or lock authority. */
export type HotelScope = Readonly<{ organizationId: string; hotelId: string }>;

export type HotelCategory = Readonly<{
  id: string;
  title: string;
  maxOccupancy: number;
}>;

export type HotelPhysicalRoom = Readonly<{
  id: string;
  categoryId: string;
  label: string;
}>;

export type HotelRatePlan = Readonly<{
  id: string;
  categoryId: string;
  title: string;
  sellMode: "per_room";
  occupancy: number;
}>;

export type HotelChannexMapping = Readonly<{
  propertyId: string;
  roomTypes: readonly Readonly<{ categoryId: string; roomTypeId: string; propertyId: string }>[];
  ratePlans: readonly Readonly<{
    ratePlanId: string;
    externalRatePlanId: string;
    propertyId: string;
    roomTypeId: string;
  }>[];
}>;

export type HotelConfiguration = Readonly<{
  schemaVersion: 1;
  version: number;
  scope: HotelScope;
  title: string;
  propertyType: "hotel";
  currency: string;
  timezone: string;
  categories: readonly HotelCategory[];
  rooms: readonly HotelPhysicalRoom[];
  ratePlans: readonly HotelRatePlan[];
  channexMapping?: HotelChannexMapping;
}>;

/** Dates are local hotel nights; departureDate is exclusive. Each item is one unit. */
export type HotelBookedRoom = Readonly<{
  id: string;
  categoryId: string;
  ratePlanId: string;
  arrivalDate: string;
  departureDate: string;
  occupants: number;
}>;

export type HotelBooking = Readonly<{
  id: string;
  scope: HotelScope;
  version: number;
  source: "DIRECT" | "OTA";
  status: "CONFIRMED" | "CANCELLED";
  rooms: readonly HotelBookedRoom[];
}>;

/** A canonical complete snapshot; raw OTA room arrays must be reconciled upstream.
 * expectedVersion is a Pin&Go concurrency value, never an assumed OTA sequence. */
export type HotelBookingCommand = Readonly<{
  commandId: string;
  scope: HotelScope;
  expectedVersion: number;
  bookingId: string;
  source: "DIRECT" | "OTA";
  status: "CONFIRMED" | "CANCELLED";
  rooms: readonly HotelBookedRoom[];
}>;

export type HotelRoomBlock = Readonly<{
  id: string;
  scope: HotelScope;
  roomId: string;
  fromDate: string;
  toDate: string;
  reason: "OUT_OF_SERVICE" | "OWNER_BLOCK";
}>;

export type HotelAppliedCommand = Readonly<{
  commandId: string;
  fingerprint: string;
  bookingId: string;
  appliedVersion: number;
  stayIds: readonly string[];
}>;

export type HotelInventoryState = Readonly<{
  schemaVersion: 1;
  configuration: HotelConfiguration;
  bookings: readonly HotelBooking[];
  blocks: readonly HotelRoomBlock[];
  commands: readonly HotelAppliedCommand[];
}>;

export type HotelInventoryDay = Readonly<{
  categoryId: string;
  date: string;
  capacity: number;
  blockedUnits: number;
  reservedUnits: number;
  sellableUnits: number;
  overbookedUnits: number;
}>;

export type HotelAvailabilityChange = Readonly<{
  categoryId: string;
  date: string;
  before: HotelInventoryDay;
  after: HotelInventoryDay;
}>;

export type HotelBookingTransition = Readonly<{
  outcome: "APPLIED" | "REPLAYED";
  state: HotelInventoryState;
  booking: HotelBooking;
  appliedVersion: number;
  availabilityChanges: readonly HotelAvailabilityChange[];
  removedStayIds: readonly string[];
  changedStayIds: readonly string[];
}>;

export class HotelInventoryError extends Error {
  constructor(readonly code: string, readonly details: Readonly<Record<string, unknown>> = {}) {
    super(code);
    this.name = "HotelInventoryError";
  }
}
