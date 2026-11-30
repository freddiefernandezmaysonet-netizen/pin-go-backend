import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { requireActivePlatformAdmin, type HotelSetupActor } from "./hotel-setup.service.js";
import {
  HOTEL_GUEST_REGISTER_TEMPLATE, HotelGuestRegisterError, planHotelGuestRegisterRevision,
  exportHotelGuestRegisterCsv, type HotelGuestRegisterActor, type HotelGuestRegisterDate,
  type HotelGuestRegisterSnapshot, type HotelGuestRegisterStay,
} from "./hotel-guest-register.policy.js";

type Db = PrismaClient | Prisma.TransactionClient;
export type HotelGuestRegisterOwner = { id: string; orgId: string; role?: string | undefined };
export type HotelGuestRegisterOptions = { now?: () => Date };
export const HOTEL_GUEST_REGISTER_REVISION_LIMIT = 100;
export class HotelGuestRegisterServiceError extends Error {
  constructor(readonly status: number, readonly code: string, message = "No se pudo completar la operación del registro.") {
    super(message); this.name = "HotelGuestRegisterServiceError";
  }
}
function fail(status: number, code: string, message?: string): never { throw new HotelGuestRegisterServiceError(status, code, message); }
const OWNER_ROLES = new Set(["ADMIN", "ORG_ADMIN"]);
const reservationInclude = { property: { select: { id: true, organizationId: true, status: true, name: true } },
  guestStayLink: { select: { revokedAt: true } } } as const;
const stayInclude = { reservation: { include: reservationInclude }, revisions: { orderBy: { version: "asc" as const } } } as const;
type Stay = Prisma.HotelGuestStayGetPayload<{ include: typeof stayInclude }>;
type Hotel = { id: string; organizationId: string; name: string };
const nowOf = (options: HotelGuestRegisterOptions) => options.now?.() ?? new Date();

function object(raw: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || ![Object.prototype, null].includes(Object.getPrototypeOf(raw)) ||
      Reflect.ownKeys(raw).some(key => typeof key !== "string" || !keys.includes(key))) fail(400, "REGISTER_INPUT_INVALID");
  return raw as Record<string, unknown>;
}
function identifier(raw: unknown, field = "id", max = 128): string {
  if (typeof raw !== "string" || !raw.trim() || raw.length > max || /[\u0000-\u001F\u007F]/u.test(raw)) fail(400, "REGISTER_INPUT_INVALID", `El campo ${field} no es válido.`);
  return raw.trim();
}
function versionOf(raw: unknown, min = 0): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < min) fail(400, "REGISTER_VERSION_INVALID");
  return raw;
}
function canonical(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return fail(400, "REGISTER_INPUT_INVALID");
}
function fingerprint(value: unknown): string { return createHash("sha256").update(canonical(value)).digest("hex"); }
function convertError(error: unknown): never {
  if (error instanceof HotelGuestRegisterError) {
    const conflict = /CONFLICT|HISTORY_INVALID|HOLD_RELEASE|RETENTION_DOWNGRADE/.test(error.code);
    fail(conflict ? 409 : 400, error.code);
  }
  throw error;
}
async function transaction<T>(db: PrismaClient, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await db.$transaction(work, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 }); }
    catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && ["P2034", "P2002"].includes(error.code)) {
        if (attempt < 2) continue;
        fail(409, "REGISTER_CONCURRENT_CHANGE", "El registro cambió. Recarga los datos antes de continuar.");
      }
      convertError(error);
    }
  }
}
async function ownerHotel(db: Db, actor: HotelGuestRegisterOwner, rawHotelId: string): Promise<Hotel> {
  if (!actor?.id || !actor.orgId || !actor.role || !OWNER_ROLES.has(actor.role)) fail(403, "HOTEL_OWNER_REQUIRED");
  const current = await db.dashboardUser.findUnique({ where: { id: actor.id }, select: { isActive: true, organizationId: true, role: true } });
  if (!current?.isActive || current.organizationId !== actor.orgId || current.role !== actor.role || !OWNER_ROLES.has(current.role)) fail(403, "HOTEL_OWNER_REQUIRED");
  const hotel = await db.hotelSetup.findFirst({ where: { id: identifier(rawHotelId), organizationId: actor.orgId }, select: { id: true, organizationId: true, name: true } });
  if (!hotel) fail(404, "HOTEL_NOT_FOUND");
  return hotel;
}
async function adminHotel(db: Db, actor: HotelSetupActor, rawHotelId: string): Promise<Hotel> {
  await requireActivePlatformAdmin(db, actor);
  const hotel = await db.hotelSetup.findUnique({ where: { id: identifier(rawHotelId) }, select: { id: true, organizationId: true, name: true } });
  if (!hotel) fail(404, "HOTEL_NOT_FOUND");
  return hotel;
}
async function readStay(db: Db, hotel: Hotel, rawId: string): Promise<Stay> {
  const stay = await db.hotelGuestStay.findFirst({ where: { id: identifier(rawId), hotelSetupId: hotel.id, organizationId: hotel.organizationId }, include: stayInclude });
  if (!stay) fail(404, "REGISTER_NOT_FOUND");
  assertScope(stay);
  return stay;
}
function assertScope(stay: Stay): void {
  if (stay.reservation.id !== stay.reservationId || stay.reservation.propertyId !== stay.propertyId ||
      stay.reservation.property.organizationId !== stay.organizationId || stay.jurisdictionCode !== "US-PR" ||
      stay.templateVersion !== HOTEL_GUEST_REGISTER_TEMPLATE) fail(409, "REGISTER_SCOPE_INVALID");
}
function readHistory(stay: Stay): HotelGuestRegisterSnapshot[] {
  if (stay.revisions.length !== stay.documentVersion || stay.revisions.length > HOTEL_GUEST_REGISTER_REVISION_LIMIT) fail(409, "REGISTER_HISTORY_INVALID");
  return stay.revisions.map((revision, index) => {
    const snapshot = revision.snapshot as unknown as HotelGuestRegisterSnapshot;
    if (!snapshot || revision.version !== index + 1 || snapshot.version !== revision.version ||
        snapshot.fingerprint !== revision.snapshotFingerprint || snapshot.scope?.organizationId !== stay.organizationId ||
        snapshot.scope?.hotelId !== stay.hotelSetupId || snapshot.scope?.reservationId !== stay.reservationId ||
        snapshot.jurisdictionCode !== "US-PR" || snapshot.templateVersion !== HOTEL_GUEST_REGISTER_TEMPLATE) fail(409, "REGISTER_HISTORY_INVALID");
    return snapshot;
  });
}
function localDate(date: Date, timezone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
    const part = (type: string) => parts.find(item => item.type === type)!.value;
    return `${part("year")}-${part("month")}-${part("day")}`;
  } catch { return fail(409, "REGISTER_TIMEZONE_INVALID"); }
}
function currentStay(stay: Stay, latest: HotelGuestRegisterSnapshot | undefined): HotelGuestRegisterStay {
  const occupantCount = stay.reservation.adults + stay.reservation.children;
  if (!Number.isInteger(occupantCount) || occupantCount < 1 || occupantCount > 50) fail(409, "REGISTER_OCCUPANT_COUNT_INVALID");
  return {
    arrival: latest?.stay.arrival.basis === "CONFIRMED" ? latest.stay.arrival : { localDate: localDate(stay.reservation.checkIn, stay.timezone), basis: "SCHEDULED" },
    departure: latest?.stay.departure.basis === "CONFIRMED" ? latest.stay.departure : { localDate: localDate(stay.reservation.checkOut, stay.timezone), basis: "SCHEDULED" },
    timezone: stay.timezone, occupantCount,
  };
}
function readableCurrentStay(stay: Stay, latest: HotelGuestRegisterSnapshot | undefined): {
  currentStay: HotelGuestRegisterStay | null;
  sourceIssue: "REGISTER_OCCUPANT_COUNT_INVALID" | "REGISTER_TIMEZONE_INVALID" | null;
} {
  try { return { currentStay: currentStay(stay, latest), sourceIssue: null }; }
  catch (error) {
    // A later source error must not hide the existing archive or roll back an
    // administrative pause. Capture still uses the strict validator above.
    if (error instanceof HotelGuestRegisterServiceError &&
        (error.code === "REGISTER_OCCUPANT_COUNT_INVALID" || error.code === "REGISTER_TIMEZONE_INVALID")) {
      return { currentStay: null, sourceIssue: error.code };
    }
    throw error;
  }
}
function summary(stay: Stay) {
  const revision = stay.revisions.find(row => row.version === stay.documentVersion);
  const latest = revision?.snapshot as unknown as HotelGuestRegisterSnapshot | undefined;
  if ((stay.documentVersion > 0 && !latest) || (latest && (latest.version !== stay.documentVersion || latest.fingerprint !== revision?.snapshotFingerprint ||
      latest.scope?.organizationId !== stay.organizationId || latest.scope?.hotelId !== stay.hotelSetupId || latest.scope?.reservationId !== stay.reservationId))) fail(409, "REGISTER_HISTORY_INVALID");
  const { currentStay: current, sourceIssue } = readableCurrentStay(stay, latest);
  const needsUpdate = sourceIssue !== null || Boolean(latest && current && (latest.guests.length !== current.occupantCount ||
    latest.stay.arrival.localDate !== current.arrival.localDate || latest.stay.departure.localDate !== current.departure.localDate || latest.stay.timezone !== current.timezone));
  const state = !stay.isEnabled ? "DISABLED" : needsUpdate ? "NEEDS_UPDATE" : !latest ? "PENDING" : "COMPLETE";
  return { id: stay.id, reservationId: stay.reservationId, reservationReference: stay.reservation.reservationNumber || stay.reservationId,
    guestName: stay.reservation.identityDeclaredLegalName || stay.reservation.guestName, roomKey: stay.roomKey, roomLabel: stay.roomLabel,
    hotelName: stay.hotelName, timezone: stay.timezone, jurisdictionCode: stay.jurisdictionCode, isEnabled: stay.isEnabled,
    configVersion: stay.configVersion, documentVersion: stay.documentVersion, currentStay: current, sourceIssue, needsUpdate, state,
    createdAt: stay.createdAt.toISOString(), updatedAt: stay.updatedAt.toISOString() };
}
function detail(hotel: Hotel, stay: Stay, selected?: number) {
  const history = readHistory(stay);
  const selectedVersion = selected ?? (stay.documentVersion || null);
  const snapshot = selectedVersion === null ? null : history.find(item => item.version === selectedVersion);
  if (selectedVersion !== null && !snapshot) fail(404, "REGISTER_REVISION_NOT_FOUND");
  const item = summary(stay);
  const canRevise = item.sourceIssue === null && stay.documentVersion < HOTEL_GUEST_REGISTER_REVISION_LIMIT &&
    (stay.documentVersion > 0 || activeReservation(stay));
  return { organizationId: hotel.organizationId, hotelId: hotel.id, item: { ...item, selectedVersion, snapshot: snapshot ?? null,
    history: history.map(item => ({ version: item.version, recordedAt: item.recordedAt, actor: item.actor, correctionReason: item.correctionReason })),
    canRevise, canConfirmDates: activeReservation(stay) && canRevise,
  } };
}
function activeReservation(stay: Stay): boolean { return stay.reservation.status === "ACTIVE" && stay.reservation.cancelledAt === null; }
function selectedVersion(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !/^[1-9]\d*$/.test(raw)) fail(400, "REGISTER_VERSION_INVALID");
  const value = Number(raw); if (!Number.isSafeInteger(value)) fail(400, "REGISTER_VERSION_INVALID");
  return value;
}

async function list(db: Db, hotel: Hotel, raw: unknown) {
  const query = object(raw, ["cursor", "limit"]);
  const rawLimit = query.limit ?? "25";
  if ((typeof rawLimit !== "string" && typeof rawLimit !== "number") || !/^\d+$/.test(String(rawLimit))) fail(400, "REGISTER_INPUT_INVALID");
  const limit = Number(rawLimit); if (limit < 1 || limit > 50) fail(400, "REGISTER_INPUT_INVALID");
  const cursor = query.cursor == null || query.cursor === "" ? null : identifier(query.cursor);
  if (cursor && !await db.hotelGuestStay.findFirst({ where: { id: cursor, organizationId: hotel.organizationId, hotelSetupId: hotel.id }, select: { id: true } })) fail(404, "REGISTER_CURSOR_NOT_FOUND");
  const rows = await db.hotelGuestStay.findMany({ where: { organizationId: hotel.organizationId, hotelSetupId: hotel.id },
    include: { ...stayInclude, revisions: { orderBy: { version: "desc" }, take: 1 } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: limit + 1, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) });
  const items = rows.slice(0, limit).map(row => { assertScope(row); return summary(row); });
  return { organizationId: hotel.organizationId, hotelId: hotel.id, items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
}
export async function listOwnerHotelGuestRegister(db: PrismaClient, actor: HotelGuestRegisterOwner, hotelId: string, query: unknown = {}) {
  return transaction(db, async tx => list(tx, await ownerHotel(tx, actor, hotelId), query));
}
export async function listAdminHotelGuestRegister(db: PrismaClient, actor: HotelSetupActor, hotelId: string, query: unknown = {}) {
  return transaction(db, async tx => list(tx, await adminHotel(tx, actor, hotelId), query));
}
export async function getOwnerHotelGuestRegister(db: PrismaClient, actor: HotelGuestRegisterOwner, hotelId: string, stayId: string, query: unknown = {}) {
  return transaction(db, async tx => {
    const hotel = await ownerHotel(tx, actor, hotelId), parsed = object(query, ["version"]);
    return detail(hotel, await readStay(tx, hotel, stayId), selectedVersion(parsed.version));
  });
}
export async function exportOwnerHotelGuestRegister(db: PrismaClient, actor: HotelGuestRegisterOwner, hotelId: string, stayId: string, query: unknown = {}) {
  return transaction(db, async tx => {
    const hotel = await ownerHotel(tx, actor, hotelId), parsed = object(query, ["version"]), stay = await readStay(tx, hotel, stayId);
    const history = readHistory(stay), version = selectedVersion(parsed.version) ?? stay.documentVersion;
    const snapshot = history.find(row => row.version === version);
    if (!snapshot) fail(404, "REGISTER_REVISION_NOT_FOUND");
    // Archive export must not depend on changed current occupancy, dates or enablement.
    return { organizationId: hotel.organizationId, hotelId: hotel.id, stayId: stay.id,
      version: snapshot.version, csv: exportHotelGuestRegisterCsv(snapshot) };
  });
}
export async function lookupAdminHotelGuestReservation(db: PrismaClient, actor: HotelSetupActor, hotelId: string, raw: unknown) {
  const hotel = await adminHotel(db, actor, hotelId), query = object(raw, ["reference"]), reference = identifier(query.reference, "reference");
  const reservation = await db.reservation.findFirst({ where: { property: { organizationId: hotel.organizationId }, OR: [{ id: reference }, { reservationNumber: reference }] },
    include: { property: { select: { id: true, name: true } }, hotelGuestStay: { select: { id: true } } } });
  if (!reservation) fail(404, "REGISTER_RESERVATION_NOT_FOUND");
  return { organizationId: hotel.organizationId, hotelId: hotel.id, reservation: {
    id: reservation.id, reference: reservation.reservationNumber || reservation.id, guestName: reservation.guestName,
    propertyId: reservation.propertyId, propertyName: reservation.property.name, checkIn: reservation.checkIn.toISOString(), checkOut: reservation.checkOut.toISOString(),
    occupantCount: reservation.adults + reservation.children, existingStayId: reservation.hotelGuestStay?.id ?? null,
  } };
}
export async function createHotelGuestStay(db: PrismaClient, actor: HotelSetupActor, hotelId: string, raw: unknown) {
  await adminHotel(db, actor, hotelId);
  const data = object(raw, ["requestId", "setupVersion", "reservationId", "roomKey", "jurisdictionCode"]);
  const input = { requestId: identifier(data.requestId, "requestId"), setupVersion: versionOf(data.setupVersion, 1),
    reservationId: identifier(data.reservationId, "reservationId"), roomKey: identifier(data.roomKey, "roomKey"), jurisdictionCode: data.jurisdictionCode };
  if (input.jurisdictionCode !== "US-PR" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.roomKey)) fail(400, "REGISTER_INPUT_INVALID");
  const requestFingerprint = fingerprint({ actorId: actor.id, hotelId, input });
  return transaction(db, async tx => {
    const hotel = await adminHotel(tx, actor, hotelId);
    const prior = await tx.hotelGuestStay.findUnique({ where: { hotelSetupId_requestId: { hotelSetupId: hotel.id, requestId: input.requestId } } });
    if (prior) {
      if (prior.requestFingerprint !== requestFingerprint || prior.createdByUserId !== actor.id) fail(409, "REGISTER_REQUEST_CONFLICT");
      return { ...detail(hotel, await readStay(tx, hotel, prior.id)), replayed: true };
    }
    // Serialize with the existing draft's replaceStructure transaction without changing its version.
    await tx.$queryRaw`SELECT "id" FROM "HotelSetup" WHERE "id" = ${hotel.id} FOR UPDATE`;
    const setup = await tx.hotelSetup.findUniqueOrThrow({ where: { id: hotel.id }, include: { rooms: { where: { key: input.roomKey }, include: { category: true } } } });
    if (setup.version !== input.setupVersion) fail(409, "REGISTER_SETUP_VERSION_CONFLICT");
    if (setup.status !== "PENDING_CONNECTIONS") fail(409, "REGISTER_HOTEL_STRUCTURE_REQUIRED");
    const room = setup.rooms[0]; if (!room) fail(400, "REGISTER_ROOM_NOT_FOUND");
    const reservation = await tx.reservation.findFirst({ where: { id: input.reservationId, property: { organizationId: hotel.organizationId, status: "ACTIVE" } } });
    if (!reservation) fail(404, "REGISTER_RESERVATION_NOT_FOUND");
    if (reservation.status !== "ACTIVE" || reservation.cancelledAt) fail(409, "REGISTER_RESERVATION_INACTIVE");
    if (await tx.hotelGuestStay.findUnique({ where: { reservationId: reservation.id }, select: { id: true } })) fail(409, "REGISTER_RESERVATION_ALREADY_LINKED");
    const count = reservation.adults + reservation.children;
    if (!Number.isInteger(count) || count < 1 || count > 50 || count > room.category.capacity) fail(409, "REGISTER_ROOM_CAPACITY_EXCEEDED");
    if (!setup.timezone) fail(409, "REGISTER_TIMEZONE_INVALID");
    localDate(reservation.checkIn, setup.timezone);
    const stay = await tx.hotelGuestStay.create({ data: { organizationId: hotel.organizationId, hotelSetupId: hotel.id,
      propertyId: reservation.propertyId, reservationId: reservation.id, roomKey: room.key, roomLabel: room.label,
      hotelName: setup.name, timezone: setup.timezone, jurisdictionCode: "US-PR", templateVersion: HOTEL_GUEST_REGISTER_TEMPLATE,
      requestId: input.requestId, requestFingerprint, createdByUserId: actor.id } });
    await tx.hotelGuestStayActivity.create({ data: { stayId: stay.id, version: 1, action: "CREATED", actorUserId: actor.id } });
    return { ...detail(hotel, await readStay(tx, hotel, stay.id)), replayed: false };
  });
}
export async function setHotelGuestStayCapture(db: PrismaClient, actor: HotelSetupActor, hotelId: string, stayId: string, raw: unknown) {
  await adminHotel(db, actor, hotelId);
  const input = object(raw, ["configVersion", "isEnabled"]), version = versionOf(input.configVersion, 1);
  if (typeof input.isEnabled !== "boolean") fail(400, "REGISTER_INPUT_INVALID");
  const isEnabled = input.isEnabled;
  return transaction(db, async tx => {
    const hotel = await adminHotel(tx, actor, hotelId), stay = await readStay(tx, hotel, stayId);
    if (stay.configVersion !== version) fail(409, "REGISTER_CONFIG_VERSION_CONFLICT");
    if (stay.isEnabled !== isEnabled) {
      const claim = await tx.hotelGuestStay.updateMany({ where: { id: stay.id, configVersion: version }, data: { isEnabled, configVersion: { increment: 1 } } });
      if (claim.count !== 1) fail(409, "REGISTER_CONFIG_VERSION_CONFLICT");
      await tx.hotelGuestStayActivity.create({ data: { stayId: stay.id, version: version + 1,
        action: isEnabled ? "CAPTURE_ENABLED" : "CAPTURE_DISABLED", actorUserId: actor.id } });
    }
    return detail(hotel, await readStay(tx, hotel, stay.id));
  });
}

function tokenOf(raw: string): string {
  if (typeof raw !== "string" || !raw || raw.length > 512 || /[\s\u0000-\u001F\u007F]/u.test(raw)) fail(404, "REGISTER_NOT_AVAILABLE");
  return raw;
}
async function guestStay(db: Db, token: string, now: Date): Promise<Stay> {
  const stay = await db.hotelGuestStay.findFirst({ where: { isEnabled: true, jurisdictionCode: "US-PR", templateVersion: HOTEL_GUEST_REGISTER_TEMPLATE,
    reservation: { guestToken: tokenOf(token), guestTokenExpiresAt: { gt: now }, status: "ACTIVE", cancelledAt: null, checkOut: { gt: now },
      property: { status: "ACTIVE" }, OR: [{ guestStayLink: { is: null } }, { guestStayLink: { is: { revokedAt: null } } }] } }, include: stayInclude });
  if (!stay) fail(404, "REGISTER_NOT_AVAILABLE");
  assertScope(stay);
  return stay;
}
function guestView(stay: Stay) {
  const item = summary(stay), history = readHistory(stay);
  const current = currentStay(stay, history.at(-1));
  return { organizationId: stay.organizationId, hotelId: stay.hotelSetupId, stayId: stay.id, hotelName: stay.hotelName, roomLabel: stay.roomLabel,
    reservationId: stay.reservationId, reservationReference: item.reservationReference,
    preferredLanguage: stay.reservation.preferredLanguage === "en" ? "en" : "es", guestName: item.guestName,
    documentVersion: stay.documentVersion, configVersion: stay.configVersion, currentStay: current,
    latestSnapshot: history.at(-1) ?? null, needsUpdate: item.needsUpdate, state: item.state as "PENDING" | "COMPLETE" | "NEEDS_UPDATE",
    canSubmit: stay.documentVersion < HOTEL_GUEST_REGISTER_REVISION_LIMIT };
}
export type HotelGuestRegisterView = ReturnType<typeof guestView>;
export async function getGuestHotelRegister(db: PrismaClient, token: string, options: HotelGuestRegisterOptions = {}): Promise<HotelGuestRegisterView> {
  return transaction(db, async tx => guestView(await guestStay(tx, token, nowOf(options))));
}

function commandOf(raw: unknown, owner: boolean) {
  const command = object(raw, owner ? ["requestId", "expectedVersion", "guests", "correctionReason", "arrival", "departure"] : ["requestId", "expectedVersion", "guests", "correctionReason"]);
  identifier(command.requestId, "requestId"); versionOf(command.expectedVersion);
  // Bound the JSON shape before recursive fingerprinting. Current occupancy/date
  // validation remains later so an identical older request can still replay.
  if (command.guests !== undefined) {
    if (!Array.isArray(command.guests) || command.guests.length < 1 || command.guests.length > 50) fail(400, "REGISTER_GUEST_COUNT_MISMATCH");
    for (const value of command.guests) {
      const row = object(value, ["fullName", "residentialAddress"]);
      if (typeof row.fullName !== "string" || typeof row.residentialAddress !== "string" ||
          [...row.fullName].length > 200 || [...row.residentialAddress].length > 1000) fail(400, "REGISTER_INPUT_INVALID");
    }
  }
  if (command.correctionReason != null && (typeof command.correctionReason !== "string" || [...command.correctionReason].length > 500)) fail(400, "REGISTER_INPUT_INVALID");
  for (const key of ["arrival", "departure"]) {
    if (command[key] !== undefined) {
      const row = object(command[key], ["localDate", "basis"]);
      if (typeof row.localDate !== "string" || row.localDate.length !== 10 || row.basis !== "CONFIRMED") fail(400, "REGISTER_CONFIRMED_DATE_INVALID");
    }
  }
  return command;
}
function confirmedDate(raw: unknown, today: string): HotelGuestRegisterDate {
  const row = object(raw, ["localDate", "basis"]);
  if (row.basis !== "CONFIRMED" || typeof row.localDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(row.localDate) ||
      row.localDate < "0001-01-01" || row.localDate > "9998-12-31" || !Number.isFinite(Date.parse(`${row.localDate}T00:00:00.000Z`)) ||
      new Date(`${row.localDate}T00:00:00.000Z`).toISOString().slice(0, 10) !== row.localDate || row.localDate > today) fail(400, "REGISTER_CONFIRMED_DATE_INVALID");
  return { localDate: row.localDate, basis: "CONFIRMED" };
}
async function saveRevision(tx: Prisma.TransactionClient, stay: Stay, command: Record<string, unknown>, actor: HotelGuestRegisterActor, now: Date, owner: boolean) {
  const requestId = identifier(command.requestId, "requestId");
  // The service fingerprint covers explicit owner date confirmations as well as the
  // submitted fields. It is deliberately separate from the pure capture fingerprint.
  const requestFingerprint = fingerprint({ actor, command });
  const prior = stay.revisions.find(row => row.requestId === requestId);
  if (prior) {
    if (prior.requestFingerprint !== requestFingerprint) fail(409, "REGISTER_REQUEST_CONFLICT");
    return { replayed: true, savedVersion: prior.version };
  }
  if (stay.documentVersion >= HOTEL_GUEST_REGISTER_REVISION_LIMIT) fail(409, "REGISTER_REVISION_LIMIT_REACHED");
  const history = readHistory(stay), latest = history.at(-1), current = currentStay(stay, latest);
  if (owner && !activeReservation(stay) && (!latest || command.arrival !== undefined || command.departure !== undefined)) fail(409, "REGISTER_RESERVATION_INACTIVE");
  const resolved = { ...current };
  if (owner) {
    const today = localDate(now, stay.timezone);
    if (command.arrival !== undefined) resolved.arrival = confirmedDate(command.arrival, today);
    if (command.departure !== undefined) resolved.departure = confirmedDate(command.departure, today);
    if (resolved.departure.basis === "CONFIRMED" && resolved.arrival.basis !== "CONFIRMED") fail(400, "REGISTER_ARRIVAL_CONFIRMATION_REQUIRED");
  }
  const scope = { organizationId: stay.organizationId, hotelId: stay.hotelSetupId, reservationId: stay.reservationId };
  const capture = { requestId, expectedVersion: command.expectedVersion,
    guests: command.guests === undefined ? (owner ? latest?.guests : undefined) : command.guests,
    ...(command.correctionReason !== undefined ? { correctionReason: command.correctionReason } : {}) };
  const plan = planHotelGuestRegisterRevision({ scope, stay: { ...resolved, organizationId: stay.organizationId, reservationId: stay.reservationId,
    hotelBinding: scope, jurisdictionCode: stay.jurisdictionCode }, command: capture, history, actor, recordedAt: now.toISOString() });
  if (plan.outcome !== "APPEND") fail(409, "REGISTER_HISTORY_INVALID");
  const claim = await tx.hotelGuestStay.updateMany({ where: { id: stay.id, organizationId: stay.organizationId,
    hotelSetupId: stay.hotelSetupId, documentVersion: plan.expectedVersion, configVersion: stay.configVersion,
    ...(!owner ? { isEnabled: true } : {}) }, data: { documentVersion: { increment: 1 } } });
  if (claim.count !== 1) fail(409, "REGISTER_VERSION_CONFLICT");
  await tx.hotelGuestRegisterRevision.create({ data: { stayId: stay.id, organizationId: stay.organizationId, hotelSetupId: stay.hotelSetupId,
    reservationId: stay.reservationId, version: plan.snapshot.version, requestId, requestFingerprint,
    snapshotFingerprint: plan.snapshot.fingerprint, snapshot: plan.snapshot as unknown as Prisma.InputJsonValue, createdAt: now } });
  return { replayed: false, savedVersion: plan.snapshot.version };
}
export async function submitGuestHotelRegister(db: PrismaClient, token: string, raw: unknown, options: HotelGuestRegisterOptions = {}) {
  tokenOf(token);
  const command = commandOf(raw, false);
  return transaction(db, async tx => {
    const now = nowOf(options), stay = await guestStay(tx, token, now);
    const result = await saveRevision(tx, stay, command, { kind: "GUEST", reference: stay.reservationId }, now, false);
    return { ...guestView(await guestStay(tx, token, nowOf(options))), ...result };
  });
}
export async function reviseOwnerHotelGuestRegister(db: PrismaClient, actor: HotelGuestRegisterOwner, hotelId: string, stayId: string, raw: unknown, options: HotelGuestRegisterOptions = {}) {
  await ownerHotel(db, actor, hotelId);
  const command = commandOf(raw, true);
  return transaction(db, async tx => {
    const hotel = await ownerHotel(tx, actor, hotelId), stay = await readStay(tx, hotel, stayId);
    const result = await saveRevision(tx, stay, command, { kind: "HOTEL_STAFF", reference: actor.id }, nowOf(options), true);
    return { ...detail(hotel, await readStay(tx, hotel, stay.id)), ...result };
  });
}
