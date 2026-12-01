import { createHash } from "node:crypto";
import { hotelDateKeys } from "../hotel-inventory/configuration.js";
import type { HotelBookedRoom, HotelInventoryState, HotelScope } from "../hotel-inventory/model.js";
import {
  parseHotelStayChangeRequest,
  validateHotelStayPlan,
} from "../hotel-stay-changes/policy.js";
import type { HotelStayPlan, HotelStaySegment, PlannedHotelStayChange } from "../hotel-stay-changes/model.js";
import {
  HotelStayProposalError,
  type HotelStayProposal,
  type HotelStayProposalChange,
  type HotelStayProposalChangeRequest,
  type HotelStayProposalCommand,
  type HotelStayProposalCreateCommand,
  type HotelStayProposalEffectiveState,
  type HotelStayProposalLine,
  type HotelStayProposalQuote,
  type HotelStayProposalUpdateCommand,
} from "./model.js";

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const HASH = /^[0-9a-f]{64}$/;
const MAX_VERSION = 2_147_483_647;
const MAX_MONEY = BigInt(Number.MAX_SAFE_INTEGER);
const MINUTE_MS = 60_000;

function fail(status: number, code: string): never { throw new HotelStayProposalError(status, code); }
const invalidInput = (): never => fail(400, "HOTEL_STAY_PROPOSAL_INPUT_INVALID");
const invalidSnapshot = (): never => fail(409, "HOTEL_STAY_PROPOSAL_INVALID");
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const validId = (value: unknown): value is string => typeof value === "string" && ID.test(value);
const version = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_VERSION;

function exactKeys(value: unknown, required: readonly string[], optional: readonly string[] = []): boolean {
  if (!isRecord(value)) return false;
  return required.every(key => Object.hasOwn(value, key)) &&
    Reflect.ownKeys(value).every(key => typeof key === "string" && (required.includes(key) || optional.includes(key)));
}

function scopeOf(raw: unknown): HotelScope {
  if (!exactKeys(raw, ["organizationId", "hotelId"])) return invalidInput();
  const scope = raw as HotelScope;
  if (!validId(scope.organizationId) || !validId(scope.hotelId)) return invalidInput();
  return { organizationId: scope.organizationId, hotelId: scope.hotelId };
}

function textOf(raw: unknown, maximum: number, minimum = 1): string {
  if (typeof raw !== "string" || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(raw)) return invalidInput();
  const text = raw.trim();
  if (text.length < minimum || text.length > maximum) return invalidInput();
  return text;
}

/** Object key order is immaterial after PostgreSQL JSONB persistence. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  const encoded = JSON.stringify(value);
  if (encoded === undefined) return invalidSnapshot();
  return encoded;
}
const equal = (left: unknown, right: unknown): boolean => stableJson(left) === stableJson(right);
const hash = (value: unknown): string => createHash("sha256").update(stableJson(value)).digest("hex");

function frozenCopy<T>(value: T): T {
  let copy: T;
  try { copy = structuredClone(value); } catch { return invalidSnapshot(); }
  const seen = new WeakSet<object>();
  function freeze(item: unknown): void {
    if (!item || typeof item !== "object" || seen.has(item)) return;
    seen.add(item);
    for (const child of Object.values(item)) freeze(child);
    Object.freeze(item);
  }
  freeze(copy);
  return copy;
}

function changeOf(raw: unknown): HotelStayProposalChange {
  if (!isRecord(raw)) return invalidInput();
  const base = ["kind", "bookingId", "expectedBookingVersion", "logicalStayId"];
  if (raw.kind === "EXTEND_STAY") {
    if (!exactKeys(raw, [...base, "departureDate"], ["roomId", "ratePlanId"])) return invalidInput();
  } else if (raw.kind === "MOVE_ROOM") {
    if (!exactKeys(raw, [...base, "effectiveDate", "roomId", "ratePlanId"])) return invalidInput();
  } else return invalidInput();
  if (!version(raw.expectedBookingVersion)) return invalidInput();
  try {
    const parsed = parseHotelStayChangeRequest({ ...raw, requestId: "proposal-validation" });
    if (parsed.kind !== "EXTEND_STAY" && parsed.kind !== "MOVE_ROOM") return invalidInput();
    const { requestId: _requestId, ...change } = parsed;
    return change;
  } catch { return invalidInput(); }
}

function linesOf(raw: unknown): HotelStayProposalLine[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 30) return invalidInput();
  const ids = new Set<string>();
  return raw.map(line => {
    if (!exactKeys(line, ["id", "description", "kind", "amountMinor"]) || !validId(line.id) ||
        ids.has(line.id) || !["CHARGE", "CREDIT"].includes(line.kind) ||
        typeof line.amountMinor !== "number" || !Number.isSafeInteger(line.amountMinor) || line.amountMinor < 0) return invalidInput();
    ids.add(line.id);
    return { id: line.id, description: textOf(line.description, 160),
      kind: line.kind as "CHARGE" | "CREDIT", amountMinor: Object.is(line.amountMinor, -0) ? 0 : line.amountMinor };
  });
}

function amountDifference(lines: readonly HotelStayProposalLine[]): number {
  const sum = lines.reduce((total, line) => total + (line.kind === "CHARGE" ? BigInt(line.amountMinor) : -BigInt(line.amountMinor)), 0n);
  if (sum > MAX_MONEY || sum < -MAX_MONEY) fail(400, "HOTEL_STAY_PROPOSAL_AMOUNT_OVERFLOW");
  return Number(sum);
}

function settlementFor(amount: number): HotelStayProposalQuote["settlement"] {
  return amount > 0 ? "PAYMENT_DUE" : amount < 0 ? "CREDIT_DUE" : "NO_CHARGE";
}

export function parseHotelStayProposalCommand(raw: unknown): HotelStayProposalCommand {
  if (!isRecord(raw) || !validId(raw.commandId) || !validId(raw.proposalId)) return invalidInput();
  const base = { commandId: raw.commandId, proposalId: raw.proposalId };
  const keys = ["kind", "commandId", "proposalId"];
  switch (raw.kind) {
    case "CREATE": {
      if (!exactKeys(raw, [...keys, "change", "note"])) return invalidInput();
      return frozenCopy({ ...base, kind: "CREATE", change: changeOf(raw.change), note: textOf(raw.note, 500, 0) });
    }
    case "QUOTE": {
      if (!exactKeys(raw, [...keys, "expectedVersion", "lines", "validForMinutes", "terms"], ["noChargeReason"]) ||
          !version(raw.expectedVersion) || typeof raw.validForMinutes !== "number" ||
          !Number.isInteger(raw.validForMinutes) || raw.validForMinutes < 1 || raw.validForMinutes > 1440) return invalidInput();
      const lines = linesOf(raw.lines), terms = textOf(raw.terms, 2000);
      const reason = Object.hasOwn(raw, "noChargeReason") ? textOf(raw.noChargeReason, 500) : undefined;
      if (amountDifference(lines) === 0 && reason === undefined) fail(400, "HOTEL_STAY_PROPOSAL_NO_CHARGE_REASON_REQUIRED");
      return frozenCopy({ ...base, kind: "QUOTE", expectedVersion: raw.expectedVersion, lines,
        validForMinutes: raw.validForMinutes, terms, ...(reason !== undefined ? { noChargeReason: reason } : {}) });
    }
    case "APPROVE": {
      if (!exactKeys(raw, [...keys, "expectedVersion", "quoteFingerprint"]) || !version(raw.expectedVersion) ||
          typeof raw.quoteFingerprint !== "string" || !HASH.test(raw.quoteFingerprint)) return invalidInput();
      return frozenCopy({ ...base, kind: "APPROVE", expectedVersion: raw.expectedVersion, quoteFingerprint: raw.quoteFingerprint });
    }
    case "WITHDRAW": {
      if (!exactKeys(raw, [...keys, "expectedVersion", "reason"]) || !version(raw.expectedVersion)) return invalidInput();
      return frozenCopy({ ...base, kind: "WITHDRAW", expectedVersion: raw.expectedVersion, reason: textOf(raw.reason, 500) });
    }
    default: return invalidInput();
  }
}

/** The proposal's operation is immutable. Its internal request identity is
 * deterministic and never supplied by a guest or by the staff command body. */
export function buildHotelStayProposalChange(
  rawScope: HotelScope,
  proposalId: string,
  rawChange: HotelStayProposalChange,
): HotelStayProposalChangeRequest {
  const scope = scopeOf(rawScope), change = changeOf(rawChange);
  if (!validId(proposalId)) return invalidInput();
  const requestId = `hsp_${hash([scope.organizationId, scope.hotelId, proposalId])}`;
  return frozenCopy({ ...change, requestId });
}

function instant(now: Date): string {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) fail(500, "HOTEL_STAY_PROPOSAL_CLOCK_INVALID");
  return now.toISOString();
}

function timestamp(raw: unknown): number {
  if (typeof raw !== "string") return invalidSnapshot();
  const value = Date.parse(raw);
  if (!Number.isFinite(value) || new Date(value).toISOString() !== raw) return invalidSnapshot();
  return value;
}

function bookedRoom(segment: HotelStaySegment): HotelBookedRoom {
  const { roomId: _roomId, ...room } = segment;
  return room;
}

/** A standalone shape check; inventory/category authority remains in the
 * existing stay planner, which the service invokes before create/quote/approve. */
function planShape(raw: unknown): asserts raw is HotelStayPlan {
  if (!exactKeys(raw, ["schemaVersion", "configurationVersion", "scope", "bookingId", "bookingVersion", "logicalStays"])) return invalidSnapshot();
  const plan = raw as HotelStayPlan;
  if (plan.schemaVersion !== 1 || !version(plan.configurationVersion) || !version(plan.bookingVersion) ||
      !validId(plan.bookingId) || !Array.isArray(plan.logicalStays) || plan.logicalStays.length === 0) return invalidSnapshot();
  scopeOf(plan.scope);
  const logicalIds = new Set<string>(), segmentIds = new Set<string>();
  for (const stay of plan.logicalStays) {
    if (!exactKeys(stay, ["id", "segments"]) || !validId(stay.id) || logicalIds.has(stay.id) ||
        !Array.isArray(stay.segments) || stay.segments.length === 0) return invalidSnapshot();
    logicalIds.add(stay.id);
    let previous: HotelStaySegment | undefined;
    for (const segment of stay.segments) {
      if (!exactKeys(segment, ["id", "categoryId", "ratePlanId", "arrivalDate", "departureDate", "occupants", "roomId"]) ||
          !validId(segment.id) || segmentIds.has(segment.id) || !validId(segment.categoryId) || !validId(segment.ratePlanId) ||
          !Number.isSafeInteger(segment.occupants) || segment.occupants < 1 ||
          (segment.roomId !== null && !validId(segment.roomId))) return invalidSnapshot();
      hotelDateKeys(segment.arrivalDate, segment.departureDate);
      if (previous && (previous.departureDate !== segment.arrivalDate || previous.occupants !== segment.occupants)) return invalidSnapshot();
      segmentIds.add(segment.id);
      previous = segment;
    }
  }
}

type QuoteBody = Omit<HotelStayProposalQuote, "fingerprint">;
function quoteFingerprint(proposal: HotelStayProposal, quote: QuoteBody): string {
  return hash({ schemaVersion: 1, scope: proposal.scope, proposalId: proposal.id,
    bookingId: proposal.bookingId, change: proposal.change,
    configurationVersion: proposal.configurationVersion, baseInventoryRevision: proposal.baseInventoryRevision,
    beforePlan: proposal.beforePlan, afterPlan: proposal.afterPlan, quote });
}

function assertSnapshot(raw: unknown): asserts raw is HotelStayProposal {
  if (!exactKeys(raw, ["schemaVersion", "scope", "id", "bookingId", "version", "status", "change", "note",
    "configurationVersion", "baseInventoryRevision", "beforePlan", "afterPlan", "quote", "createdByUserId",
    "createdAt", "updatedByUserId", "updatedAt", "withdrawalReason"])) return invalidSnapshot();
  const proposal = raw as HotelStayProposal;
  const scope = scopeOf(proposal.scope);
  if (proposal.schemaVersion !== 1 || !validId(proposal.id) || !validId(proposal.bookingId) || !version(proposal.version) ||
      !version(proposal.configurationVersion) || !version(proposal.baseInventoryRevision) ||
      !validId(proposal.createdByUserId) || !validId(proposal.updatedByUserId) ||
      !["REQUESTED", "QUOTED", "APPROVED", "WITHDRAWN"].includes(proposal.status) ||
      textOf(proposal.note, 500, 0) !== proposal.note) return invalidSnapshot();
  if (!isRecord(proposal.change)) return invalidSnapshot();
  const { requestId: _requestId, ...inputChange } = proposal.change;
  const expectedChange = buildHotelStayProposalChange(scope, proposal.id, inputChange as HotelStayProposalChange);
  if (!equal(proposal.change, expectedChange) || proposal.change.bookingId !== proposal.bookingId) return invalidSnapshot();
  planShape(proposal.beforePlan);
  planShape(proposal.afterPlan);
  if (!equal(proposal.beforePlan.scope, scope) || !equal(proposal.afterPlan.scope, scope) ||
      proposal.beforePlan.bookingId !== proposal.bookingId || proposal.afterPlan.bookingId !== proposal.bookingId ||
      proposal.beforePlan.configurationVersion !== proposal.configurationVersion ||
      proposal.afterPlan.configurationVersion !== proposal.configurationVersion ||
      proposal.beforePlan.bookingVersion !== proposal.change.expectedBookingVersion ||
      proposal.afterPlan.bookingVersion !== proposal.beforePlan.bookingVersion + 1) return invalidSnapshot();
  const beforeStays = new Map(proposal.beforePlan.logicalStays.map(stay => [stay.id, stay]));
  if (proposal.afterPlan.logicalStays.length !== beforeStays.size || !beforeStays.has(proposal.change.logicalStayId)) return invalidSnapshot();
  for (const stay of proposal.afterPlan.logicalStays) {
    const before = beforeStays.get(stay.id);
    if (!before || (stay.id !== proposal.change.logicalStayId && !equal(stay, before)) ||
        stay.segments[0]!.occupants !== before.segments[0]!.occupants) return invalidSnapshot();
  }
  const createdAt = timestamp(proposal.createdAt), updatedAt = timestamp(proposal.updatedAt);
  if (updatedAt < createdAt) return invalidSnapshot();
  if (proposal.status === "WITHDRAWN") {
    if (proposal.version < 2 || textOf(proposal.withdrawalReason, 500) !== proposal.withdrawalReason) return invalidSnapshot();
  } else if (proposal.withdrawalReason !== null) return invalidSnapshot();
  if (proposal.status === "REQUESTED") {
    if (proposal.version !== 1 || proposal.quote !== null || proposal.updatedByUserId !== proposal.createdByUserId ||
        proposal.updatedAt !== proposal.createdAt) return invalidSnapshot();
  } else if ((proposal.status === "QUOTED" || proposal.status === "APPROVED") && proposal.quote === null) return invalidSnapshot();
  if (proposal.status === "QUOTED" && proposal.version < 2 || proposal.status === "APPROVED" && proposal.version < 3) return invalidSnapshot();

  if (proposal.quote !== null) {
    const quote = proposal.quote;
    if (!exactKeys(quote, ["currency", "minorUnit", "lines", "amountDifferenceMinor", "settlement", "terms",
      "noChargeReason", "createdAt", "expiresAt", "fingerprint"]) || quote.currency !== "USD" || quote.minorUnit !== 2 ||
        typeof quote.fingerprint !== "string" || !HASH.test(quote.fingerprint)) return invalidSnapshot();
    const lines = linesOf(quote.lines), amount = amountDifference(lines);
    if (!equal(lines, quote.lines) || amount !== quote.amountDifferenceMinor || settlementFor(amount) !== quote.settlement ||
        textOf(quote.terms, 2000) !== quote.terms ||
        (quote.noChargeReason !== null && textOf(quote.noChargeReason, 500) !== quote.noChargeReason) ||
        (amount === 0 && quote.noChargeReason === null)) return invalidSnapshot();
    const quotedAt = timestamp(quote.createdAt), expiresAt = timestamp(quote.expiresAt), duration = expiresAt - quotedAt;
    if (quotedAt < createdAt || quotedAt > updatedAt || duration < MINUTE_MS || duration > 1440 * MINUTE_MS ||
        duration % MINUTE_MS !== 0 || (proposal.status === "QUOTED" && quotedAt !== updatedAt) ||
        (proposal.status === "APPROVED" && updatedAt >= expiresAt)) return invalidSnapshot();
    const { fingerprint: _fingerprint, ...body } = quote;
    if (quote.fingerprint !== quoteFingerprint(proposal, body)) return invalidSnapshot();
  }
}

export function validateHotelStayProposal(snapshot: unknown): asserts snapshot is HotelStayProposal {
  try { assertSnapshot(snapshot); }
  catch { return invalidSnapshot(); }
}

export function createHotelStayProposal(
  rawScope: HotelScope,
  rawCommand: HotelStayProposalCreateCommand,
  planned: PlannedHotelStayChange,
  inventoryRevision: number,
  actorId: string,
  now: Date,
): HotelStayProposal {
  const scope = scopeOf(rawScope), command = parseHotelStayProposalCommand(rawCommand), createdAt = instant(now);
  if (command.kind !== "CREATE" || !validId(actorId) || !version(inventoryRevision)) return invalidInput();
  const change = buildHotelStayProposalChange(scope, command.proposalId, command.change);
  if (!planned || !equal(planned.request, change) || planned.transition?.outcome !== "APPLIED" ||
      planned.transition.booking?.source !== "DIRECT") return invalidSnapshot();
  planShape(planned.beforePlan);
  planShape(planned.afterPlan);
  validateHotelStayPlan(planned.transition.state, planned.afterPlan);
  const beforeBooking = { ...planned.transition.booking, version: planned.beforePlan.bookingVersion,
    rooms: planned.beforePlan.logicalStays.flatMap(stay => stay.segments.map(bookedRoom)) };
  const beforeState: HotelInventoryState = { ...planned.transition.state,
    bookings: planned.transition.state.bookings.map(booking => booking.id === beforeBooking.id ? beforeBooking : booking),
    commands: planned.transition.state.commands.filter(item => item.bookingId !== beforeBooking.id || item.appliedVersion <= beforeBooking.version),
  };
  validateHotelStayPlan(beforeState, planned.beforePlan);
  if (planned.transition.appliedVersion !== planned.afterPlan.bookingVersion ||
      !equal(planned.transition.booking, planned.transition.state.bookings.find(booking => booking.id === change.bookingId))) return invalidSnapshot();
  const proposal: HotelStayProposal = { schemaVersion: 1, scope, id: command.proposalId,
    bookingId: change.bookingId, version: 1, status: "REQUESTED", change, note: command.note,
    configurationVersion: planned.beforePlan.configurationVersion, baseInventoryRevision: inventoryRevision,
    beforePlan: planned.beforePlan, afterPlan: planned.afterPlan, quote: null,
    createdByUserId: actorId, createdAt, updatedByUserId: actorId, updatedAt: createdAt, withdrawalReason: null };
  validateHotelStayProposal(proposal);
  return frozenCopy(proposal);
}

export function updateHotelStayProposal(
  current: HotelStayProposal,
  rawCommand: HotelStayProposalUpdateCommand,
  currency: string,
  actorId: string,
  now: Date,
): HotelStayProposal {
  validateHotelStayProposal(current);
  const command = parseHotelStayProposalCommand(rawCommand), updatedAt = instant(now);
  if (command.kind === "CREATE" || command.proposalId !== current.id || !validId(actorId)) return invalidInput();
  if (command.expectedVersion !== current.version || current.version === MAX_VERSION) fail(409, "HOTEL_STAY_PROPOSAL_VERSION_CONFLICT");
  if (current.status === "WITHDRAWN") fail(409, "HOTEL_STAY_PROPOSAL_STATE_CONFLICT");
  if (timestamp(updatedAt) < timestamp(current.updatedAt)) fail(500, "HOTEL_STAY_PROPOSAL_CLOCK_INVALID");
  let next: HotelStayProposal = { ...current, version: current.version + 1, updatedByUserId: actorId, updatedAt };
  switch (command.kind) {
    case "QUOTE": {
      if (current.status !== "REQUESTED" && current.status !== "QUOTED") fail(409, "HOTEL_STAY_PROPOSAL_STATE_CONFLICT");
      if (currency !== "USD") fail(409, "PRICE_CURRENCY_UNSUPPORTED");
      const amountDifferenceMinor = amountDifference(command.lines);
      const quote: QuoteBody = { currency: "USD", minorUnit: 2, lines: command.lines, amountDifferenceMinor,
        settlement: settlementFor(amountDifferenceMinor), terms: command.terms, noChargeReason: command.noChargeReason ?? null,
        createdAt: updatedAt, expiresAt: instant(new Date(now.getTime() + command.validForMinutes * MINUTE_MS)) };
      next = { ...next, status: "QUOTED", quote: { ...quote, fingerprint: quoteFingerprint(current, quote) } };
      break;
    }
    case "APPROVE": {
      if (current.status !== "QUOTED" || current.quote === null) fail(409, "HOTEL_STAY_PROPOSAL_STATE_CONFLICT");
      if (timestamp(current.quote.expiresAt) <= now.getTime()) fail(409, "HOTEL_STAY_PROPOSAL_QUOTE_EXPIRED");
      if (current.quote.fingerprint !== command.quoteFingerprint) fail(409, "HOTEL_STAY_PROPOSAL_QUOTE_CONFLICT");
      next = { ...next, status: "APPROVED" };
      break;
    }
    case "WITHDRAW": {
      next = { ...next, status: "WITHDRAWN", withdrawalReason: command.reason };
      break;
    }
  }
  validateHotelStayProposal(next);
  return frozenCopy(next);
}

/** Effective state is a read projection. It does not mutate an approved quote
 * or turn approval into consent, payment, a capacity hold or a room change. */
export function proposalEffectiveState(
  snapshot: HotelStayProposal,
  currentBookingVersion: number,
  status: "CONFIRMED" | "CANCELLED",
  now: Date,
): HotelStayProposalEffectiveState {
  validateHotelStayProposal(snapshot);
  instant(now);
  if (!version(currentBookingVersion) || !["CONFIRMED", "CANCELLED"].includes(status)) return invalidInput();
  if (snapshot.status === "WITHDRAWN") return "WITHDRAWN";
  if (status !== "CONFIRMED" || currentBookingVersion !== snapshot.change.expectedBookingVersion) return "STALE";
  if (snapshot.quote !== null && now.getTime() >= timestamp(snapshot.quote.expiresAt)) return "EXPIRED";
  return snapshot.status;
}
