import type { HotelScope } from "../hotel-inventory/model.js";
import type { HotelStayChangeRequest, HotelStayPlan } from "../hotel-stay-changes/model.js";

/** Staff planning only: approval is not guest consent, payment or execution. */
export type HotelStayProposalStatus = "REQUESTED" | "QUOTED" | "APPROVED" | "WITHDRAWN";
export type HotelStayProposalEffectiveState = HotelStayProposalStatus | "STALE" | "EXPIRED";

export type HotelStayProposalChangeRequest = Extract<HotelStayChangeRequest, { kind: "EXTEND_STAY" | "MOVE_ROOM" }>;
export type HotelStayProposalChange =
  | Omit<Extract<HotelStayChangeRequest, { kind: "EXTEND_STAY" }>, "requestId">
  | Omit<Extract<HotelStayChangeRequest, { kind: "MOVE_ROOM" }>, "requestId">;

export type HotelStayProposalLine = Readonly<{
  id: string;
  description: string;
  kind: "CHARGE" | "CREDIT";
  amountMinor: number;
}>;

type CommandBase = Readonly<{ commandId: string; proposalId: string }>;
export type HotelStayProposalCreateCommand = CommandBase & Readonly<{
  kind: "CREATE";
  change: HotelStayProposalChange;
  note: string;
}>;
export type HotelStayProposalQuoteCommand = CommandBase & Readonly<{
  kind: "QUOTE";
  expectedVersion: number;
  lines: readonly HotelStayProposalLine[];
  validForMinutes: number;
  terms: string;
  noChargeReason?: string;
}>;
export type HotelStayProposalApproveCommand = CommandBase & Readonly<{
  kind: "APPROVE";
  expectedVersion: number;
  quoteFingerprint: string;
}>;
export type HotelStayProposalWithdrawCommand = CommandBase & Readonly<{
  kind: "WITHDRAW";
  expectedVersion: number;
  reason: string;
}>;
export type HotelStayProposalUpdateCommand =
  | HotelStayProposalQuoteCommand
  | HotelStayProposalApproveCommand
  | HotelStayProposalWithdrawCommand;
export type HotelStayProposalCommand = HotelStayProposalCreateCommand | HotelStayProposalUpdateCommand;

export type HotelStayProposalQuote = Readonly<{
  currency: "USD";
  minorUnit: 2;
  lines: readonly HotelStayProposalLine[];
  amountDifferenceMinor: number;
  settlement: "PAYMENT_DUE" | "NO_CHARGE" | "CREDIT_DUE";
  terms: string;
  noChargeReason: string | null;
  createdAt: string;
  expiresAt: string;
  fingerprint: string;
}>;

export type HotelStayProposal = Readonly<{
  schemaVersion: 1;
  scope: HotelScope;
  id: string;
  bookingId: string;
  version: number;
  status: HotelStayProposalStatus;
  change: HotelStayProposalChangeRequest;
  note: string;
  configurationVersion: number;
  baseInventoryRevision: number;
  beforePlan: HotelStayPlan;
  afterPlan: HotelStayPlan;
  quote: HotelStayProposalQuote | null;
  createdByUserId: string;
  createdAt: string;
  updatedByUserId: string;
  updatedAt: string;
  withdrawalReason: string | null;
}>;

export type HotelStayProposalOptions = Readonly<{ now?: () => Date }>;

export class HotelStayProposalError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
    this.name = "HotelStayProposalError";
  }
}
