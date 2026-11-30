import { createHash } from "node:crypto";

/** Preparation contract only: no authentication, persistence, activation or providers. */
export const HOTEL_GUEST_REGISTER_TEMPLATE = "PR_GUEST_REGISTER_V1" as const;
export const HOTEL_GUEST_REGISTER_LIMITS = Object.freeze({ guests: 50, name: 200, address: 1000, reason: 500 });

export class HotelGuestRegisterError extends Error {
  constructor(readonly code: string, readonly field?: string) {
    super(field ? `${code}: ${field}` : code);
    this.name = "HotelGuestRegisterError";
  }
}

export type HotelGuestRegisterScope = Readonly<{ organizationId: string; hotelId: string; reservationId: string }>;
export type HotelGuestRegisterDate = Readonly<{ localDate: string; basis: "SCHEDULED" | "CONFIRMED" }>;
export type HotelGuestRegisterActor = Readonly<{ kind: "GUEST" | "HOTEL_STAFF"; reference: string }>;
export type HotelGuestRegisterGuest = Readonly<{ fullName: string; residentialAddress: string }>;
export type HotelGuestRegisterStay = Readonly<{
  arrival: HotelGuestRegisterDate; departure: HotelGuestRegisterDate; timezone: string; occupantCount: number;
}>;
/** The integration must resolve this from trusted persisted associations, never guest input. */
export type ResolvedHotelGuestRegisterStay = HotelGuestRegisterStay & Readonly<{
  organizationId: string; reservationId: string; hotelBinding: HotelGuestRegisterScope | null;
  jurisdictionCode?: string | null;
}>;
export type HotelGuestRegisterRetentionContext = Readonly<{
  taxClassification?: "UNKNOWN" | "NOT_TAX_RELATED" | "TAX_RELATED"; hold?: boolean;
}>;
export type HotelGuestRegisterRetention = Readonly<{
  statutoryRegisterMinimumYears: 1;
  floorAnchor: "CONFIRMED_DEPARTURE_DESIGN_CHOICE";
  registerFloorDate: string | null;
  taxClassification: "UNKNOWN" | "NOT_TAX_RELATED" | "TAX_RELATED";
  hold: boolean;
  automaticDeletionAllowed: false;
  deletionDecision: "MANUAL_REVIEW_REQUIRED";
}>;
export type HotelGuestRegisterSnapshot = Readonly<{
  templateVersion: typeof HOTEL_GUEST_REGISTER_TEMPLATE;
  jurisdictionCode: "US-PR";
  scope: HotelGuestRegisterScope; version: number; requestId: string; requestFingerprint: string;
  previousFingerprint: string | null; fingerprint: string; recordedAt: string;
  actor: HotelGuestRegisterActor; stay: HotelGuestRegisterStay;
  guests: readonly HotelGuestRegisterGuest[]; correctionReason: string | null;
  retention: HotelGuestRegisterRetention;
}>;

function fail(code: string, field?: string): never { throw new HotelGuestRegisterError(code, field); }
function object(value: unknown, keys: readonly string[], field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail("REGISTER_INPUT_INVALID", field);
  if (Reflect.ownKeys(value).some(key => typeof key !== "string" || !keys.includes(key))) fail("REGISTER_INPUT_INVALID", field);
  return value as Record<string, unknown>;
}
const forbidden = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\uD800-\uDFFF]/u;
function text(value: unknown, field: string, max: number, multiline = false): string {
  if (typeof value !== "string") fail("REGISTER_INPUT_INVALID", field);
  const cleaned = value.replace(/\r\n?/g, "\n").trim().normalize("NFC");
  if (!cleaned || [...cleaned].length > max || forbidden.test(cleaned) || /\t/.test(cleaned) ||
      (!multiline && /\n/.test(cleaned))) fail("REGISTER_INPUT_INVALID", field);
  return cleaned;
}
function scopeOf(value: unknown): HotelGuestRegisterScope {
  const row = object(value, ["organizationId", "hotelId", "reservationId"], "scope");
  return { organizationId: text(row.organizationId, "organizationId", 128),
    hotelId: text(row.hotelId, "hotelId", 128), reservationId: text(row.reservationId, "reservationId", 128) };
}
function equalScope(a: HotelGuestRegisterScope, b: HotelGuestRegisterScope) {
  return a.organizationId === b.organizationId && a.hotelId === b.hotelId && a.reservationId === b.reservationId;
}
export function resolveHotelGuestRegisterApplicability(scope: HotelGuestRegisterScope, stay: ResolvedHotelGuestRegisterStay) {
  const requested = scopeOf(scope);
  if (requested.organizationId !== stay.organizationId || requested.reservationId !== stay.reservationId) fail("REGISTER_SCOPE_MISMATCH");
  if (stay.hotelBinding === null) return { outcome: "NOT_APPLICABLE" } as const;
  if (!equalScope(requested, scopeOf(stay.hotelBinding))) fail("REGISTER_SCOPE_MISMATCH");
  if (stay.jurisdictionCode == null) return { outcome: "NOT_APPLICABLE" } as const;
  if (typeof stay.jurisdictionCode !== "string" || !/^[A-Z]{2}(?:-[A-Z0-9]{1,3})?$/.test(stay.jurisdictionCode)) fail("REGISTER_JURISDICTION_INVALID");
  if (stay.jurisdictionCode !== "US-PR") return { outcome: "NOT_APPLICABLE" } as const;
  return { outcome: "APPLICABLE", scope: Object.freeze(requested) } as const;
}

function localDate(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail("REGISTER_DATE_INVALID", field);
  const year = Number(value.slice(0, 4)), month = Number(value.slice(5, 7)), day = Number(value.slice(8, 10));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const maximum = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (year < 1 || year > 9998 || !maximum || day < 1 || day > maximum) fail("REGISTER_DATE_INVALID", field);
  return value;
}
function dateOf(value: unknown, field: string): HotelGuestRegisterDate {
  const date = object(value, ["localDate", "basis"], field);
  if (date.basis !== "SCHEDULED" && date.basis !== "CONFIRMED") fail("REGISTER_DATE_INVALID", field);
  return { localDate: localDate(date.localDate, field), basis: date.basis };
}
function stayOf(stay: HotelGuestRegisterStay): HotelGuestRegisterStay {
  const arrival = dateOf(stay.arrival, "arrival"), departure = dateOf(stay.departure, "departure");
  if (departure.localDate < arrival.localDate) fail("REGISTER_DATE_ORDER_INVALID");
  const timezone = text(stay.timezone, "timezone", 100);
  try { new Intl.DateTimeFormat("en", { timeZone: timezone }); } catch { fail("REGISTER_TIMEZONE_INVALID"); }
  if (!Number.isInteger(stay.occupantCount) || stay.occupantCount < 1 || stay.occupantCount > HOTEL_GUEST_REGISTER_LIMITS.guests) fail("REGISTER_OCCUPANT_COUNT_INVALID");
  return { arrival, departure, timezone, occupantCount: stay.occupantCount };
}
function guestsOf(value: unknown): HotelGuestRegisterGuest[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > HOTEL_GUEST_REGISTER_LIMITS.guests) fail("REGISTER_GUEST_COUNT_MISMATCH");
  return Array.from(value, (guest, index) => {
    const row = object(guest, ["fullName", "residentialAddress"], `guests.${index}`);
    return { fullName: text(row.fullName, `guests.${index}.fullName`, HOTEL_GUEST_REGISTER_LIMITS.name),
      residentialAddress: text(row.residentialAddress, `guests.${index}.residentialAddress`, HOTEL_GUEST_REGISTER_LIMITS.address, true) };
  });
}
function actorOf(value: HotelGuestRegisterActor): HotelGuestRegisterActor {
  const actor = object(value, ["kind", "reference"], "actor");
  if (actor.kind !== "GUEST" && actor.kind !== "HOTEL_STAFF") fail("REGISTER_ACTOR_INVALID");
  return { kind: actor.kind, reference: text(actor.reference, "actor.reference", 128) };
}
function retentionOf(stay: HotelGuestRegisterStay, previous: HotelGuestRegisterRetention | undefined,
  raw: HotelGuestRegisterRetentionContext = {}): HotelGuestRegisterRetention {
  const context = object(raw, ["taxClassification", "hold"], "retention");
  if ((context.hold !== undefined && typeof context.hold !== "boolean") ||
      (context.taxClassification !== undefined && typeof context.taxClassification !== "string")) fail("REGISTER_RETENTION_INVALID");
  const classification = context.taxClassification ?? previous?.taxClassification ?? "UNKNOWN";
  const hold = context.hold ?? previous?.hold ?? false;
  if (typeof classification !== "string" || !["UNKNOWN", "NOT_TAX_RELATED", "TAX_RELATED"].includes(classification) || typeof hold !== "boolean") fail("REGISTER_RETENTION_INVALID");
  if (previous?.hold && !hold) fail("REGISTER_HOLD_RELEASE_NOT_SUPPORTED");
  if (previous?.taxClassification === "TAX_RELATED" && classification !== "TAX_RELATED") fail("REGISTER_RETENTION_DOWNGRADE_NOT_SUPPORTED");
  let floor: string | null = null;
  if (stay.departure.basis === "CONFIRMED") {
    const date = stay.departure.localDate, nextYear = Number(date.slice(0, 4)) + 1;
    // Conservative anniversary for leap-day departures. This anchor is a design choice,
    // not wording of section 8 and never a purge authorization or fiscal retention rule.
    floor = `${String(nextYear).padStart(4, "0")}-${date.endsWith("02-29") ? "03-01" : date.slice(5)}`;
  }
  if (previous?.registerFloorDate && (!floor || previous.registerFloorDate > floor)) floor = previous.registerFloorDate;
  return { statutoryRegisterMinimumYears: 1, floorAnchor: "CONFIRMED_DEPARTURE_DESIGN_CHOICE", registerFloorDate: floor,
    taxClassification: classification as HotelGuestRegisterRetention["taxClassification"], hold,
    automaticDeletionAllowed: false, deletionDecision: "MANUAL_REVIEW_REQUIRED" };
}
function canonical(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return fail("REGISTER_CANONICAL_VALUE_INVALID");
}
function fingerprint(value: unknown): string { return createHash("sha256").update(canonical(value)).digest("hex"); }
function copyFrozen<T>(value: T): T {
  const clone = JSON.parse(JSON.stringify(value)) as T;
  function freeze(item: unknown): void {
    if (item && typeof item === "object") { Object.values(item).forEach(freeze); Object.freeze(item); }
  }
  freeze(clone);
  return clone;
}
function recordFingerprint(snapshot: Omit<HotelGuestRegisterSnapshot, "fingerprint">) { return fingerprint(snapshot); }
function assertHistory(history: readonly HotelGuestRegisterSnapshot[], scope: HotelGuestRegisterScope): void {
  if (!Array.isArray(history)) fail("REGISTER_HISTORY_INVALID");
  const requests = new Set<string>();
  for (let index = 0; index < history.length; index++) {
    const snapshot = history[index];
    if (!snapshot || typeof snapshot !== "object") fail("REGISTER_HISTORY_INVALID");
    const { fingerprint: saved, ...content } = snapshot;
    if (snapshot.templateVersion !== HOTEL_GUEST_REGISTER_TEMPLATE || snapshot.jurisdictionCode !== "US-PR" || !equalScope(snapshot.scope, scope) ||
        snapshot.version !== index + 1 || snapshot.previousFingerprint !== (history[index - 1]?.fingerprint ?? null) ||
        requests.has(snapshot.requestId) || saved !== recordFingerprint(content)) fail("REGISTER_HISTORY_INVALID");
    requests.add(snapshot.requestId);
  }
}

export type HotelGuestRegisterPlan =
  | Readonly<{ outcome: "NOT_APPLICABLE" }>
  | Readonly<{ outcome: "APPEND" | "REPLAY"; expectedVersion: number; snapshot: HotelGuestRegisterSnapshot; history: readonly HotelGuestRegisterSnapshot[] }>;

/** A deterministic plan, NOT a persisted CAS. The integrator must atomically verify the
 * expected version and enforce unique scope/version/request IDs before applying APPEND. */
export function planHotelGuestRegisterRevision(input: {
  scope: HotelGuestRegisterScope; stay: ResolvedHotelGuestRegisterStay; command: unknown;
  history: readonly HotelGuestRegisterSnapshot[]; actor: HotelGuestRegisterActor; recordedAt: string;
  retention?: HotelGuestRegisterRetentionContext;
}): HotelGuestRegisterPlan {
  const applicable = resolveHotelGuestRegisterApplicability(input.scope, input.stay);
  if (applicable.outcome === "NOT_APPLICABLE") return Object.freeze(applicable);
  const scope = applicable.scope, actor = actorOf(input.actor);
  const command = object(input.command, ["requestId", "expectedVersion", "guests", "correctionReason"], "command");
  const requestId = text(command.requestId, "requestId", 128), expectedVersion = command.expectedVersion;
  if (typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) fail("REGISTER_VERSION_INVALID");
  const guests = guestsOf(command.guests);
  const correctionReason = command.correctionReason == null ? null : text(command.correctionReason, "correctionReason", HOTEL_GUEST_REGISTER_LIMITS.reason);
  // Current stay dates/count and retention may change after a successful submission.
  // Retrying that command must return its original saved revision, not recapture them.
  const requestFingerprint = fingerprint({ templateVersion: HOTEL_GUEST_REGISTER_TEMPLATE, jurisdictionCode: "US-PR", scope, actor, expectedVersion, guests, correctionReason });
  assertHistory(input.history, scope);
  const replay = input.history.find(snapshot => snapshot.requestId === requestId);
  if (replay) {
    if (replay.requestFingerprint !== requestFingerprint) fail("REGISTER_REQUEST_CONFLICT");
    return copyFrozen({ outcome: "REPLAY", expectedVersion: input.history.length, snapshot: replay, history: input.history });
  }
  if (expectedVersion !== input.history.length) fail("REGISTER_VERSION_CONFLICT");
  if (expectedVersion > 0 && !correctionReason) fail("REGISTER_CORRECTION_REASON_REQUIRED");
  const stay = stayOf(input.stay);
  if (guests.length !== stay.occupantCount) fail("REGISTER_GUEST_COUNT_MISMATCH");
  const retention = retentionOf(stay, input.history.at(-1)?.retention, input.retention);
  if (typeof input.recordedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(input.recordedAt) ||
      !Number.isFinite(Date.parse(input.recordedAt)) || new Date(input.recordedAt).toISOString() !== input.recordedAt) fail("REGISTER_TIMESTAMP_INVALID");
  if (input.history.at(-1) && input.recordedAt < input.history.at(-1)!.recordedAt) fail("REGISTER_TIMESTAMP_ORDER_INVALID");
  const content: Omit<HotelGuestRegisterSnapshot, "fingerprint"> = {
    templateVersion: HOTEL_GUEST_REGISTER_TEMPLATE, jurisdictionCode: "US-PR", scope, version: expectedVersion + 1,
    requestId, requestFingerprint, previousFingerprint: input.history.at(-1)?.fingerprint ?? null,
    recordedAt: input.recordedAt, actor, stay, guests, correctionReason, retention,
  };
  const snapshot = { ...content, fingerprint: recordFingerprint(content) };
  return copyFrozen({ outcome: "APPEND", expectedVersion, snapshot, history: [...input.history, snapshot] });
}

function csvCell(value: string | number): string {
  let cell = String(value).replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0009\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, " ");
  // Quoting alone does not prevent spreadsheet formula execution. Ignore leading
  // whitespace/format controls for detection while preserving the displayed text.
  if (/^[\s\u200B-\u200F\u2060\uFEFF]*[=+\-@]/u.test(cell)) cell = `'${cell}`;
  return `"${cell.replaceAll('"', '""')}"`;
}

/** Export only the supplied saved revision. No current reservation or locale is read.
 * CSV is a spreadsheet-safe representation; the immutable snapshot remains canonical. */
export function exportHotelGuestRegisterCsv(snapshot: HotelGuestRegisterSnapshot): string {
  const header = ["template_version", "jurisdiction_code", "organization_id", "hotel_id", "reservation_id", "revision", "recorded_at",
    "guest_number", "full_name", "residential_address", "arrival_date", "arrival_basis", "departure_date", "departure_basis", "timezone", "snapshot_fingerprint"];
  const rows = snapshot.guests.map((guest, index) => [snapshot.templateVersion, snapshot.jurisdictionCode, snapshot.scope.organizationId, snapshot.scope.hotelId,
    snapshot.scope.reservationId, snapshot.version, snapshot.recordedAt, index + 1, guest.fullName, guest.residentialAddress,
    snapshot.stay.arrival.localDate, snapshot.stay.arrival.basis, snapshot.stay.departure.localDate, snapshot.stay.departure.basis,
    snapshot.stay.timezone, snapshot.fingerprint]);
  return [header, ...rows].map(row => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
