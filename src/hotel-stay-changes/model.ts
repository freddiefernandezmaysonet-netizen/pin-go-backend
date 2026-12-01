import type {
  HotelBookedRoom,
  HotelBooking,
  HotelBookingTransition,
  HotelScope,
} from "../hotel-inventory/model.js";

/** A room allocation by hotel-local nights. It is not a physical check-in,
 * an intraday handover, a price quote or evidence that a lock is ready. */
export type HotelStaySegment = HotelBookedRoom & Readonly<{ roomId: string | null }>;
export type HotelLogicalStay = Readonly<{ id: string; segments: readonly HotelStaySegment[] }>;
export type HotelStayPlan = Readonly<{
  schemaVersion: 1;
  configurationVersion: number;
  scope: HotelScope;
  bookingId: string;
  bookingVersion: number;
  logicalStays: readonly HotelLogicalStay[];
}>;

type ChangeBase = Readonly<{ requestId: string; bookingId: string; expectedBookingVersion: number }>;
export type HotelStayChangeRequest = ChangeBase & (
  | Readonly<{ kind: "ASSIGN_ROOM"; logicalStayId: string; roomId: string }>
  | Readonly<{ kind: "EXTEND_STAY"; logicalStayId: string; departureDate: string; roomId?: string; ratePlanId?: string }>
  | Readonly<{ kind: "MOVE_ROOM"; logicalStayId: string; effectiveDate: string; roomId: string; ratePlanId: string }>
  | Readonly<{ kind: "CANCEL_BOOKING" }>
);

export type PlannedHotelStayChange = Readonly<{
  request: HotelStayChangeRequest;
  beforePlan: HotelStayPlan;
  afterPlan: HotelStayPlan;
  transition: HotelBookingTransition;
}>;

export type HotelStayPlanView = Readonly<{
  kind: "HOTEL_STAY_PLAN_ONLY";
  managed: boolean;
  inventoryRevision: number;
  booking: HotelBooking;
  plan: HotelStayPlan;
}>;

export type HotelStayChangeResult = HotelStayPlanView & Readonly<{
  outcome: "APPLIED" | "REPLAYED";
  appliedInventoryRevision: number;
}>;

export type HotelStayChangePreview = Readonly<{
  kind: "HOTEL_STAY_PLAN_ONLY";
  outcome: "PREVIEW" | "REPLAYED";
  current: HotelStayPlanView;
  proposedBooking: HotelBooking;
  proposedPlan: HotelStayPlan;
  availabilityChanges: HotelBookingTransition["availabilityChanges"];
  appliedInventoryRevision: number | null;
}>;

export type HotelStayChangeOptions = Readonly<{ now?: () => Date }>;

export class HotelStayChangeError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
    this.name = "HotelStayChangeError";
  }
}
