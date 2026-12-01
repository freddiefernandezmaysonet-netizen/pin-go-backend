import { Prisma, type PrismaClient } from "@prisma/client";
import { buildHotelAvailabilityPreview } from "../hotel-inventory/availability.js";
import { applyHotelBookingCommand, validateHotelInventoryState } from "../hotel-inventory/booking-state.js";
import { assertHotelDate } from "../hotel-inventory/configuration.js";
import {
  HotelInventoryError,
  type HotelAppliedCommand,
  type HotelBookedRoom,
  type HotelBooking,
  type HotelBookingCommand,
  type HotelBookingTransition,
  type HotelConfiguration,
  type HotelInventoryState,
  type HotelRoomBlock,
  type HotelScope,
} from "../hotel-inventory/model.js";
import { requireHotelInventoryActor, withHotelInventoryTransaction } from "./access.js";
import {
  HotelInventoryPersistenceError,
  type HotelInventoryActor,
  type PersistedHotelBookingTransition,
  type PersistedHotelInventory,
} from "./model.js";

type Tx = Prisma.TransactionClient;
type InventoryRow = {
  organizationId: string;
  hotelId: string;
  configuration: unknown;
  configurationVersion: number;
  sourceSetupVersion: number;
  inventoryRevision: number;
  blocks: unknown;
  channexPropertyId: string | null;
};
type BookingRow = {
  organizationId: string;
  hotelId: string;
  bookingId: string;
  version: number;
  source: HotelBooking["source"];
  status: HotelBooking["status"];
  rooms: unknown;
};
type CommandRow = {
  organizationId: string;
  hotelId: string;
  commandId: string;
  fingerprint: string;
  bookingId: string;
  appliedVersion: number;
  stayIds: unknown;
  inventoryRevision: number;
};
type IdentityRow = { organizationId: string; hotelId: string; stayId: string; bookingId: string };
type IntentRow = { organizationId: string; hotelId: string; inventoryRevision: number; payload: unknown };

const MAX_DB_INTEGER = 2_147_483_647;
function fail(status: number, code: string): never { throw new HotelInventoryPersistenceError(status, code); }
function corrupt(): never { return fail(500, "HOTEL_INVENTORY_CORRUPT"); }
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const databaseInteger = (value: unknown, minimum: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= MAX_DB_INTEGER;
const sameScope = (actual: HotelScope, expected: HotelScope): boolean =>
  actual.organizationId === expected.organizationId && actual.hotelId === expected.hotelId;

function captureCommand(command: HotelBookingCommand): HotelBookingCommand {
  try { return structuredClone(command); }
  catch { throw new HotelInventoryError("HOTEL_COMMAND_INVALID"); }
}

function frozen<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) frozen(child);
    Object.freeze(value);
  }
  return value;
}

function validateIntent(row: IntentRow, command: CommandRow, configuration: HotelConfiguration): void {
  const payload = row.payload;
  const keys = ["kind", "schemaVersion", "scope", "inventoryRevision", "configurationVersion",
    "bookingId", "bookingVersion", "affectedInventory", "changedStayIds", "removedStayIds"];
  if (!record(payload) || Object.keys(payload).length !== keys.length || keys.some(key => !Object.hasOwn(payload, key)) ||
      payload.kind !== "BOOKING_COMMITTED" || payload.schemaVersion !== 1 ||
      !record(payload.scope) || Object.keys(payload.scope).length !== 2 ||
      !sameScope(payload.scope as unknown as HotelScope, configuration.scope) ||
      payload.inventoryRevision !== command.inventoryRevision ||
      payload.configurationVersion !== configuration.version || payload.bookingId !== command.bookingId ||
      payload.bookingVersion !== command.appliedVersion || !Array.isArray(payload.affectedInventory) ||
      !Array.isArray(payload.changedStayIds) || !Array.isArray(payload.removedStayIds)) corrupt();
  const categories = new Set(configuration.categories.map(category => category.id));
  const affected = new Set<string>();
  for (const item of payload.affectedInventory) {
    if (!record(item) || Object.keys(item).length !== 2 || !Object.hasOwn(item, "categoryId") ||
        !Object.hasOwn(item, "date") || typeof item.categoryId !== "string" || !categories.has(item.categoryId)) corrupt();
    assertHotelDate(item.date);
    const key = JSON.stringify([item.categoryId, item.date]);
    if (affected.has(key)) corrupt();
    affected.add(key);
  }
  const journalStays = new Set(command.stayIds as readonly string[]);
  const changed = new Set<string>();
  for (const stayId of [...payload.changedStayIds, ...payload.removedStayIds]) {
    if (typeof stayId !== "string" || !journalStays.has(stayId) || changed.has(stayId)) corrupt();
    changed.add(stayId);
  }
}

/** The caller owns the transaction and authorization. Lock before reading any
 * child table: every mutation of this inventory must use the same parent row. */
export async function readInventoryInTransaction(
  tx: Tx,
  requestedScope: HotelScope,
  lock: "UPDATE" | "SHARE",
): Promise<PersistedHotelInventory> {
  const scope = { ...requestedScope };
  const lockClause = lock === "UPDATE" ? Prisma.sql`FOR UPDATE`
    : lock === "SHARE" ? Prisma.sql`FOR SHARE` : fail(400, "HOTEL_INVENTORY_LOCK_INVALID");
  const rows = await tx.$queryRaw<InventoryRow[]>(Prisma.sql`
    SELECT "organizationId", "hotelId", "configuration", "configurationVersion", "sourceSetupVersion",
      "inventoryRevision", "blocks", "channexPropertyId"
    FROM "HotelInventory"
    WHERE "organizationId" = ${scope.organizationId} AND "hotelId" = ${scope.hotelId}
    ${lockClause}`);
  const row = rows[0];
  if (!row) fail(404, "HOTEL_INVENTORY_NOT_FOUND");
  const bookingRows = await tx.$queryRaw<BookingRow[]>`
    SELECT "organizationId", "hotelId", "bookingId", "version", "source", "status", "rooms"
    FROM "HotelInventoryBooking"
    WHERE "organizationId" = ${scope.organizationId} AND "hotelId" = ${scope.hotelId}
    ORDER BY "bookingId"`;
  const commandRows = await tx.$queryRaw<CommandRow[]>`
    SELECT "organizationId", "hotelId", "commandId", "fingerprint", "bookingId", "appliedVersion", "stayIds", "inventoryRevision"
    FROM "HotelInventoryCommand"
    WHERE "organizationId" = ${scope.organizationId} AND "hotelId" = ${scope.hotelId}
    ORDER BY "inventoryRevision"`;
  const identityRows = await tx.$queryRaw<IdentityRow[]>`
    SELECT "organizationId", "hotelId", "stayId", "bookingId"
    FROM "HotelInventoryStayIdentity"
    WHERE "organizationId" = ${scope.organizationId} AND "hotelId" = ${scope.hotelId}
    ORDER BY "stayId"`;
  const intentRows = await tx.$queryRaw<IntentRow[]>`
    SELECT "organizationId", "hotelId", "inventoryRevision", "payload"
    FROM "HotelInventoryIntent"
    WHERE "organizationId" = ${scope.organizationId} AND "hotelId" = ${scope.hotelId}
    ORDER BY "inventoryRevision"`;

  try {
    if (rows.length !== 1 || !sameScope(row, scope) || !databaseInteger(row.configurationVersion, 1) ||
        !databaseInteger(row.sourceSetupVersion, 1) || !databaseInteger(row.inventoryRevision, 0) ||
        [...bookingRows, ...commandRows, ...identityRows, ...intentRows].some(item => !sameScope(item, scope))) corrupt();
    const configuration = row.configuration as HotelConfiguration;
    const bookings: HotelBooking[] = bookingRows.map(item => ({
      id: item.bookingId, scope: { ...scope }, version: item.version, source: item.source,
      status: item.status, rooms: item.rooms as readonly HotelBookedRoom[],
    }));
    const commands: HotelAppliedCommand[] = commandRows.map(item => ({
      commandId: item.commandId, fingerprint: item.fingerprint, bookingId: item.bookingId,
      appliedVersion: item.appliedVersion, stayIds: item.stayIds as readonly string[],
    }));
    const state: HotelInventoryState = {
      schemaVersion: 1, configuration, bookings, blocks: row.blocks as readonly HotelRoomBlock[], commands,
    };
    validateHotelInventoryState(state);
    if (!sameScope(configuration.scope, scope) || configuration.version !== row.configurationVersion ||
        (configuration.channexMapping?.propertyId.toLowerCase() ?? null) !== row.channexPropertyId ||
        commandRows.length !== row.inventoryRevision || intentRows.length !== commandRows.length) corrupt();

    const latestVersions = new Map<string, number>();
    const stayOwners = new Map<string, string>();
    for (let index = 0; index < commandRows.length; index++) {
      const command = commandRows[index]!;
      if (command.inventoryRevision !== index + 1 ||
          command.appliedVersion !== (latestVersions.get(command.bookingId) ?? 0) + 1) corrupt();
      latestVersions.set(command.bookingId, command.appliedVersion);
      for (const stayId of command.stayIds as readonly string[]) {
        const owner = stayOwners.get(stayId);
        if (owner !== undefined && owner !== command.bookingId) corrupt();
        stayOwners.set(stayId, command.bookingId);
      }
      const intent = intentRows[index];
      if (!intent || intent.inventoryRevision !== command.inventoryRevision) corrupt();
      validateIntent(intent, command, configuration);
    }
    if (bookings.some(booking => latestVersions.get(booking.id) !== booking.version) ||
        identityRows.length !== stayOwners.size) corrupt();
    const identityIds = new Set<string>();
    for (const identity of identityRows) {
      if (identityIds.has(identity.stayId) || stayOwners.get(identity.stayId) !== identity.bookingId) corrupt();
      identityIds.add(identity.stayId);
    }
    for (const booking of bookings) {
      if (booking.rooms.some(stay => stayOwners.get(stay.id) !== booking.id)) corrupt();
    }
    return frozen({ sourceSetupVersion: row.sourceSetupVersion, inventoryRevision: row.inventoryRevision, state });
  } catch (error) {
    if (error instanceof HotelInventoryError) corrupt();
    throw error;
  }
}

export async function getHotelInventory(
  db: PrismaClient,
  requestedActor: HotelInventoryActor,
  requestedScope: HotelScope,
): Promise<PersistedHotelInventory> {
  const actor = { ...requestedActor }, scope = { ...requestedScope };
  return withHotelInventoryTransaction(db, async tx => {
    await requireHotelInventoryActor(tx, actor, scope);
    return readInventoryInTransaction(tx, scope, "SHARE");
  });
}

/** @internal The caller owns authorization and the transaction, has locked the
 * inventory FOR UPDATE, and calculated this transition from that locked state.
 * Keep every related write in the same transaction as this inventory commit. */
export async function persistHotelInventoryTransitionInTransaction(
  tx: Tx,
  actorUserId: string,
  current: PersistedHotelInventory,
  transition: HotelBookingTransition,
): Promise<PersistedHotelBookingTransition> {
  if (transition.outcome === "REPLAYED") {
    return frozen({ ...transition, inventoryRevision: current.inventoryRevision });
  }
  if (current.inventoryRevision >= MAX_DB_INTEGER || transition.booking.version > MAX_DB_INTEGER) {
    fail(409, "HOTEL_INVENTORY_REVISION_EXHAUSTED");
  }
  const scope = current.state.configuration.scope;
  const inventoryRevision = current.inventoryRevision + 1;
  const booking = transition.booking;
  const journal = transition.state.commands.at(-1)!;
  const knownStayIds = new Set(current.state.commands.flatMap(item => item.stayIds));
  const payload = {
    kind: "BOOKING_COMMITTED", schemaVersion: 1, scope: { ...scope }, inventoryRevision,
    configurationVersion: transition.state.configuration.version,
    bookingId: booking.id, bookingVersion: booking.version,
    affectedInventory: transition.availabilityChanges.map(change => ({ categoryId: change.categoryId, date: change.date })),
    changedStayIds: transition.changedStayIds, removedStayIds: transition.removedStayIds,
  };

  await tx.$executeRaw`
    INSERT INTO "HotelInventoryBooking"
      ("organizationId", "hotelId", "bookingId", "version", "source", "status", "rooms", "createdAt", "updatedAt")
    VALUES (${scope.organizationId}, ${scope.hotelId}, ${booking.id}, ${booking.version}, ${booking.source},
      ${booking.status}, ${JSON.stringify(booking.rooms)}::jsonb, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT ("organizationId", "hotelId", "bookingId") DO UPDATE
    SET "version" = EXCLUDED."version", "source" = EXCLUDED."source", "status" = EXCLUDED."status",
      "rooms" = EXCLUDED."rooms", "updatedAt" = CURRENT_TIMESTAMP`;
  await tx.$executeRaw`
    INSERT INTO "HotelInventoryCommand"
      ("organizationId", "hotelId", "commandId", "fingerprint", "bookingId", "appliedVersion", "stayIds",
       "inventoryRevision", "actorUserId", "createdAt")
    VALUES (${scope.organizationId}, ${scope.hotelId}, ${journal.commandId}, ${journal.fingerprint},
      ${journal.bookingId}, ${journal.appliedVersion}, ${JSON.stringify(journal.stayIds)}::jsonb,
      ${inventoryRevision}, ${actorUserId}, CURRENT_TIMESTAMP)`;
  for (const stayId of journal.stayIds) {
    if (knownStayIds.has(stayId)) continue;
    await tx.$executeRaw`
      INSERT INTO "HotelInventoryStayIdentity" ("organizationId", "hotelId", "stayId", "bookingId", "createdAt")
      VALUES (${scope.organizationId}, ${scope.hotelId}, ${stayId}, ${booking.id}, CURRENT_TIMESTAMP)`;
  }
  await tx.$executeRaw`
    INSERT INTO "HotelInventoryIntent" ("organizationId", "hotelId", "inventoryRevision", "payload", "createdAt")
    VALUES (${scope.organizationId}, ${scope.hotelId}, ${inventoryRevision}, ${JSON.stringify(payload)}::jsonb, CURRENT_TIMESTAMP)`;
  const updated = await tx.$executeRaw`
    UPDATE "HotelInventory" SET "inventoryRevision" = ${inventoryRevision}, "updatedAt" = CURRENT_TIMESTAMP
    WHERE "organizationId" = ${scope.organizationId} AND "hotelId" = ${scope.hotelId}
      AND "inventoryRevision" = ${current.inventoryRevision}`;
  if (updated !== 1) corrupt();
  return frozen({ ...transition, inventoryRevision });
}

/** Commit state, historical ownership, idempotency and a recalculation intent
 * together. There is no provider request, public checkout or dispatcher here. */
export async function applyHotelInventoryBooking(
  db: PrismaClient,
  requestedActor: HotelInventoryActor,
  requestedScope: HotelScope,
  requestedCommand: HotelBookingCommand,
): Promise<PersistedHotelBookingTransition> {
  // The authority decision and eventual write must use the same captured input,
  // even while another transaction holds the hotel's lock.
  const actor = { ...requestedActor }, scope = { ...requestedScope };
  const command = captureCommand(requestedCommand);
  return withHotelInventoryTransaction(db, async tx => {
    const authorized = await requireHotelInventoryActor(tx, actor, scope, command?.source === "OTA");
    const current = await readInventoryInTransaction(tx, scope, "UPDATE");
    const transition = applyHotelBookingCommand(current.state, command);
    if (transition.outcome === "APPLIED") {
      const plans = await tx.$queryRaw<{ bookingId: string }[]>`
        SELECT "bookingId" FROM "HotelStayPlan"
        WHERE "organizationId" = ${scope.organizationId} AND "hotelId" = ${scope.hotelId}
          AND "bookingId" = ${transition.booking.id}
        LIMIT 1`;
      if (plans.length !== 0) fail(409, "HOTEL_STAY_PLAN_REQUIRED");
    }
    return persistHotelInventoryTransitionInTransaction(tx, authorized.id, current, transition);
  });
}

export async function getHotelInventoryAvailability(
  db: PrismaClient,
  requestedActor: HotelInventoryActor,
  requestedScope: HotelScope,
  requestedInput: Readonly<{ fromDate: string; toDate: string; expectedInventoryRevision?: number }>,
) {
  const actor = { ...requestedActor }, scope = { ...requestedScope };
  if (!record(requestedInput) || Object.keys(requestedInput).some(key => !["fromDate", "toDate", "expectedInventoryRevision"].includes(key))) {
    fail(400, "HOTEL_INVENTORY_INPUT_INVALID");
  }
  const input = { fromDate: requestedInput.fromDate, toDate: requestedInput.toDate,
    expectedInventoryRevision: requestedInput.expectedInventoryRevision };
  if (input.expectedInventoryRevision !== undefined && !databaseInteger(input.expectedInventoryRevision, 0)) {
    fail(400, "HOTEL_INVENTORY_INPUT_INVALID");
  }
  return withHotelInventoryTransaction(db, async tx => {
    await requireHotelInventoryActor(tx, actor, scope);
    const current = await readInventoryInTransaction(tx, scope, "SHARE");
    if (input.expectedInventoryRevision !== undefined && input.expectedInventoryRevision !== current.inventoryRevision) {
      fail(409, "HOTEL_INVENTORY_REVISION_CONFLICT");
    }
    const preview = buildHotelAvailabilityPreview({
      configuration: current.state.configuration, bookings: current.state.bookings, blocks: current.state.blocks,
      fromDate: input.fromDate, toDate: input.toDate,
    });
    return frozen({ ...preview, inventoryRevision: current.inventoryRevision });
  });
}
