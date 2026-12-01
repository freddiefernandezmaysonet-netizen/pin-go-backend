/** Synthetic hotel access laboratory. These DTOs are not production reservations. */
export type LabScope = { organizationId: string; hotelId: string };
export type LabEnvironment = Record<string, string | undefined>;
export type LabCredential = { id: string; token: string };
export type LabOperation = {
  id: string; kind: "ISSUE" | "REVOKE"; bookingId: string; lineId: string;
  assignmentId: string; roomId: string; credentialId: string;
  startsAt: string; endsAt: string;
  status: "QUEUED" | "CLAIMED" | "APPLIED" | "FAILED" | "CANCELLED";
};
export type LabLineState = "CANCELLED" | "PRECHECKIN_PENDING" | "ELIGIBILITY_PENDING" |
  "UNASSIGNED" | "WAITING_REVOCATION" | "WAITING_CLEANING" | "BEFORE_WINDOW" |
  "EXPIRED" | "READY_TO_PREPARE" | "PREPARING" | "RELEASED" | "ACCESS_FAILED";
export type LabLineView = {
  id: string; bookingId: string; version: number; state: LabLineState;
  assignmentId: string | null; roomId: string | null; pendingRevocation: boolean;
  credential: LabCredential | null; precheckinComplete: boolean; eligible: boolean;
  operationId: string | null;
};
export type LabRoomView = {
  id: string; categoryId: string; label: string; version: number;
  readiness: "READY" | "CLEANING"; readyAssignmentId: string | null; quarantined: boolean;
};
export type LabBookingView = {
  id: string; reference: string; source: "DIRECT_BOOKING"; synthetic: true;
  version: number; status: "ACTIVE" | "CANCELLED"; precheckinComplete: boolean;
  eligible: boolean; lines: LabLineView[];
};
export type LabBookingInput = {
  requestId: string; bookingId: string; reference: string; eligible: boolean;
  lines: Array<{ lineId: string; categoryId: string; arrivalAt: string; departureAt: string; guestCount: number }>;
};
export class HotelRoomAccessLabError extends Error {
  constructor(readonly code: string) { super(code); this.name = "HotelRoomAccessLabError"; }
}
