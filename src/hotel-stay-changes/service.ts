import { createHash } from "node:crypto";
import { type Prisma, type PrismaClient } from "@prisma/client";
import { assertHotelDate } from "../hotel-inventory/configuration.js";
import { applyHotelBookingCommand } from "../hotel-inventory/booking-state.js";
import type { HotelBooking, HotelInventoryState, HotelScope } from "../hotel-inventory/model.js";
import { requireHotelInventoryActor, withHotelInventoryTransaction } from "../hotel-inventory-persistence/access.js";
import {
  HotelInventoryPersistenceError, type HotelInventoryActor, type PersistedHotelInventory,
} from "../hotel-inventory-persistence/model.js";
import {
  persistHotelInventoryTransitionInTransaction, readInventoryInTransaction,
} from "../hotel-inventory-persistence/repository.js";
import {
  HotelStayChangeError, type HotelStayChangeOptions, type HotelStayChangePreview,
  type HotelStayChangeRequest, type HotelStayChangeResult, type HotelStayPlan, type HotelStayPlanView,
  type HotelStaySegment,
} from "./model.js";
import {
  hotelLocalDate, hotelStayChangeCommandId, initialHotelStayPlan, parseHotelStayChangeRequest,
  planHotelStayChange, validateHotelPhysicalPlans, validateHotelStayPlan,
} from "./policy.js";

type Tx = Prisma.TransactionClient;
type PlanRow = HotelScope & {
  bookingId: string; bookingVersion: number; inventoryRevision: number; plan: unknown;
};
type ChangeRow = HotelScope & {
  requestId: string; fingerprint: string; bookingId: string; commandId: string;
  inventoryRevision: number; actorUserId: string; record: unknown;
};
type ChangeRecord = Readonly<{
  kind: "HOTEL_STAY_PLAN_CHANGED";
  schemaVersion: 1;
  scope: HotelScope;
  request: HotelStayChangeRequest;
  actorUserId: string;
  inventoryCommandId: string;
  inventoryRevision: number;
  effectiveLocalDate: string;
  beforePlan: HotelStayPlan;
  afterPlan: HotelStayPlan;
}>;
type ManagedPlans = Readonly<{
  plans: readonly HotelStayPlan[];
  changes: readonly ChangeRow[];
}>;

const validId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const sameScope = (actual: HotelScope, expected: HotelScope): boolean =>
  actual.organizationId === expected.organizationId && actual.hotelId === expected.hotelId;
function fail(status: number, code: string): never { throw new HotelStayChangeError(status, code); }
function corrupt(): never { return fail(500, "HOTEL_STAY_PLAN_CORRUPT"); }
function exactKeys(value: unknown, keys: readonly string[]): void {
  if (!isRecord(value) || Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) corrupt();
}

/** JSONB changes object key order. Equality and request identity must not. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
const equal = (left: unknown, right: unknown): boolean => stableJson(left) === stableJson(right);
function fingerprint(actorUserId: string, scope: HotelScope, request: HotelStayChangeRequest): string {
  return createHash("sha256").update(stableJson({ schemaVersion: 1, actorUserId, scope, request })).digest("hex");
}
function frozenCopy<T>(value: T): T {
  const copy = structuredClone(value);
  function freeze(item: unknown): void {
    if (!item || typeof item !== "object" || Object.isFrozen(item)) return;
    for (const child of Object.values(item)) freeze(child);
    Object.freeze(item);
  }
  freeze(copy);
  return copy;
}

/** Historical snapshots use the same immutable configuration, but not later
 * room blocks or the current version of a booking. They are evidence, not a
 * command to restore an old booking or assignment. */
function historicalState(current: PersistedHotelInventory, booking: HotelBooking, plan: HotelStayPlan): HotelInventoryState {
  if (!isRecord(plan) || !Array.isArray(plan.logicalStays)) corrupt();
  const rooms = plan.logicalStays.flatMap(stay => {
    if (!isRecord(stay) || !Array.isArray(stay.segments)) corrupt();
    return stay.segments.map(segment => {
      if (!isRecord(segment)) corrupt();
      const { roomId: _roomId, ...room } = segment as HotelStaySegment;
      return room;
    });
  });
  return {
    ...current.state,
    bookings: [{ ...booking, version: plan.bookingVersion, status: rooms.length ? "CONFIRMED" : "CANCELLED", rooms }],
    commands: current.state.commands.filter(command => command.bookingId === booking.id && command.appliedVersion <= plan.bookingVersion),
    blocks: [],
  };
}

/** The inventory parent is already locked by the caller. Validate projections
 * against both their inventory snapshot and the complete immutable change
 * chain, so a missing journal or a generic-writer bypass fails closed. */
export async function readHotelStayPlansInTransaction(tx: Tx, current: PersistedHotelInventory): Promise<ManagedPlans> {
  const scope = current.state.configuration.scope;
  const rows = await tx.$queryRaw<PlanRow[]>`
    SELECT "organizationId", "hotelId", "bookingId", "bookingVersion", "inventoryRevision", "plan"
    FROM "HotelStayPlan" WHERE "organizationId" = ${scope.organizationId} AND "hotelId" = ${scope.hotelId}
    ORDER BY "bookingId"`;
  const changes = await tx.$queryRaw<ChangeRow[]>`
    SELECT "organizationId", "hotelId", "requestId", "fingerprint", "bookingId", "commandId", "inventoryRevision", "actorUserId", "record"
    FROM "HotelStayChange" WHERE "organizationId" = ${scope.organizationId} AND "hotelId" = ${scope.hotelId}
    ORDER BY "inventoryRevision"`;
  try {
    const bookings = new Map(current.state.bookings.map(booking => [booking.id, booking]));
    const commands = new Map(current.state.commands.map((command, index) => [command.commandId, { command, revision: index + 1 }]));
    const latest = new Map<string, { row: ChangeRow; record: ChangeRecord }>();
    const firstVersion = new Map<string, number>();
    const changesByBooking = new Map<string, number>();
    const requestIds = new Set<string>(), commandIds = new Set<string>();
    let previousRevision = 0;
    for (const row of changes) {
      if (!sameScope(row, scope) || !validId(row.requestId) || !validId(row.actorUserId) ||
          typeof row.fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(row.fingerprint) ||
          !Number.isSafeInteger(row.inventoryRevision) || row.inventoryRevision <= previousRevision ||
          row.inventoryRevision > current.inventoryRevision || requestIds.has(row.requestId) || commandIds.has(row.commandId)) corrupt();
      requestIds.add(row.requestId); commandIds.add(row.commandId); previousRevision = row.inventoryRevision;
      const booking = bookings.get(row.bookingId), journal = commands.get(row.commandId);
      if (!booking || !journal || journal.revision !== row.inventoryRevision || journal.command.bookingId !== row.bookingId) corrupt();
      exactKeys(row.record, ["kind", "schemaVersion", "scope", "request", "actorUserId", "inventoryCommandId",
        "inventoryRevision", "effectiveLocalDate", "beforePlan", "afterPlan"]);
      const record = row.record as ChangeRecord;
      exactKeys(record.scope, ["organizationId", "hotelId"]);
      if (record.kind !== "HOTEL_STAY_PLAN_CHANGED" || record.schemaVersion !== 1 || !sameScope(record.scope, scope) ||
          record.actorUserId !== row.actorUserId || record.inventoryCommandId !== row.commandId || record.inventoryRevision !== row.inventoryRevision) corrupt();
      const request = parseHotelStayChangeRequest(record.request);
      if (!equal(request, record.request) || request.requestId !== row.requestId || request.bookingId !== row.bookingId ||
          fingerprint(row.actorUserId, scope, request) !== row.fingerprint ||
          hotelStayChangeCommandId(scope, row.bookingId, row.requestId) !== row.commandId) corrupt();
      assertHotelDate(record.effectiveLocalDate);
      const beforeState = historicalState(current, booking, record.beforePlan);
      validateHotelStayPlan(beforeState, record.beforePlan);
      validateHotelStayPlan(historicalState(current, booking, record.afterPlan), record.afterPlan);
      if (record.beforePlan.bookingId !== row.bookingId || record.afterPlan.bookingId !== row.bookingId ||
          record.beforePlan.bookingVersion !== request.expectedBookingVersion ||
          record.afterPlan.bookingVersion !== record.beforePlan.bookingVersion + 1 ||
          record.afterPlan.bookingVersion !== journal.command.appliedVersion) corrupt();
      // Reconstruct the operation, not historical hotel-wide availability. A
      // matching pair of corrupted projection/afterPlan values must not turn a
      // request for room A into an assignment to room B. The core fingerprint
      // also binds the resulting inventory snapshot to its original command.
      const reconstructed = planHotelStayChange(beforeState, record.beforePlan, [], request, record.effectiveLocalDate);
      if (!equal(reconstructed.afterPlan, record.afterPlan) ||
          reconstructed.transition.state.commands.at(-1)?.fingerprint !== journal.command.fingerprint) corrupt();
      const prior = latest.get(row.bookingId);
      if (prior) {
        if (!equal(record.beforePlan, prior.record.afterPlan)) corrupt();
      } else {
        const initial = initialHotelStayPlan(beforeState, row.bookingId);
        if (!equal(record.beforePlan, initial)) corrupt();
        // The first managed change must begin at the actual prior inventory
        // snapshot. This matters especially for cancellation: its empty result
        // alone cannot establish what dates existed before it was cancelled.
        const original = current.state.commands.find(command => command.bookingId === row.bookingId &&
          command.appliedVersion === record.beforePlan.bookingVersion);
        if (!original) corrupt();
        const beforeBooking = beforeState.bookings[0]!;
        const replay = applyHotelBookingCommand(current.state, {
          commandId: original.commandId, scope: { ...scope }, bookingId: row.bookingId,
          expectedVersion: beforeBooking.version - 1, source: beforeBooking.source,
          status: beforeBooking.status, rooms: beforeBooking.rooms,
        });
        if (replay.outcome !== "REPLAYED") corrupt();
        firstVersion.set(row.bookingId, record.beforePlan.bookingVersion);
      }
      latest.set(row.bookingId, { row, record });
      changesByBooking.set(row.bookingId, (changesByBooking.get(row.bookingId) ?? 0) + 1);
    }
    if (latest.size !== rows.length) corrupt();
    const plans: HotelStayPlan[] = [];
    const seenBookings = new Set<string>();
    for (const row of rows) {
      const last = latest.get(row.bookingId), booking = bookings.get(row.bookingId);
      if (!sameScope(row, scope) || !booking || !last || seenBookings.has(row.bookingId) ||
          row.bookingVersion !== booking.version || row.inventoryRevision !== last.row.inventoryRevision ||
          !equal(row.plan, last.record.afterPlan)) corrupt();
      seenBookings.add(row.bookingId);
      const plan = row.plan as HotelStayPlan;
      if (plan.bookingId !== row.bookingId || plan.bookingVersion !== row.bookingVersion) corrupt();
      validateHotelStayPlan(current.state, plan);
      const first = firstVersion.get(row.bookingId)!;
      if (booking.version - first !== changesByBooking.get(row.bookingId) ||
          current.state.commands.filter(command => command.bookingId === row.bookingId && command.appliedVersion > first)
            .some(command => !commandIds.has(command.commandId))) corrupt();
      plans.push(plan);
    }
    validateHotelPhysicalPlans(current.state, plans);
    return frozenCopy({ plans, changes });
  } catch {
    return corrupt();
  }
}

function planView(current: PersistedHotelInventory, managed: ManagedPlans, bookingId: string): HotelStayPlanView {
  const booking = current.state.bookings.find(item => item.id === bookingId);
  if (!booking) fail(404, "HOTEL_BOOKING_NOT_FOUND");
  const stored = managed.plans.find(plan => plan.bookingId === bookingId);
  return frozenCopy({ kind: "HOTEL_STAY_PLAN_ONLY", managed: stored !== undefined,
    inventoryRevision: current.inventoryRevision, booking, plan: stored ?? initialHotelStayPlan(current.state, bookingId) });
}

async function readContext(tx: Tx, actor: HotelInventoryActor, scope: HotelScope, bookingId: string,
  lock: "UPDATE" | "SHARE", mutation: boolean) {
  const authorized = await requireHotelInventoryActor(tx, actor, scope);
  const current = await readInventoryInTransaction(tx, scope, lock);
  const booking = current.state.bookings.find(item => item.id === bookingId);
  if (!booking) fail(404, "HOTEL_BOOKING_NOT_FOUND");
  if (mutation && booking.source === "OTA" && authorized.role !== "PLATFORM_ADMIN") {
    throw new HotelInventoryPersistenceError(403, "HOTEL_INVENTORY_FORBIDDEN");
  }
  const managed = await readHotelStayPlansInTransaction(tx, current);
  return { authorized, current, managed, view: planView(current, managed, bookingId) };
}

function priorChange(managed: ManagedPlans, actorUserId: string, scope: HotelScope, request: HotelStayChangeRequest): ChangeRow | undefined {
  const prior = managed.changes.find(row => row.requestId === request.requestId);
  if (prior && prior.fingerprint !== fingerprint(actorUserId, scope, request)) fail(409, "HOTEL_STAY_CHANGE_CONFLICT");
  return prior;
}

function captureClock(options: HotelStayChangeOptions | undefined): () => Date {
  if (options === undefined) return () => new Date();
  if (!isRecord(options) || Object.keys(options).some(key => key !== "now") ||
      (options.now !== undefined && typeof options.now !== "function")) fail(400, "HOTEL_STAY_CHANGE_OPTIONS_INVALID");
  return options.now ?? (() => new Date());
}

export async function getHotelStayPlan(db: PrismaClient, requestedActor: HotelInventoryActor,
  requestedScope: HotelScope, bookingId: string): Promise<HotelStayPlanView> {
  const actor = { ...requestedActor }, scope = { organizationId: requestedScope?.organizationId, hotelId: requestedScope?.hotelId };
  if (!validId(bookingId)) fail(400, "HOTEL_STAY_CHANGE_INPUT_INVALID");
  return withHotelInventoryTransaction(db, async tx => (await readContext(tx, actor, scope, bookingId, "SHARE", false)).view);
}

/** Preview is advisory and read-only. Apply rechecks every precondition under
 * the write lock; a preview never reserves capacity or authorizes payment. */
export async function previewHotelStayChange(db: PrismaClient, requestedActor: HotelInventoryActor,
  requestedScope: HotelScope, rawRequest: unknown, options?: HotelStayChangeOptions): Promise<HotelStayChangePreview> {
  const actor = { ...requestedActor }, scope = { organizationId: requestedScope?.organizationId, hotelId: requestedScope?.hotelId };
  const request = parseHotelStayChangeRequest(rawRequest), now = captureClock(options);
  return withHotelInventoryTransaction(db, async tx => {
    const { authorized, current, managed, view } = await readContext(tx, actor, scope, request.bookingId, "SHARE", true);
    const prior = priorChange(managed, authorized.id, scope, request);
    if (prior) return frozenCopy({ kind: "HOTEL_STAY_PLAN_ONLY", outcome: "REPLAYED", current: view,
      proposedBooking: view.booking, proposedPlan: view.plan, availabilityChanges: [], appliedInventoryRevision: prior.inventoryRevision });
    const planned = planHotelStayChange(current.state, view.plan, managed.plans.filter(plan => plan.bookingId !== request.bookingId),
      request, hotelLocalDate(now(), current.state.configuration.timezone));
    if (planned.transition.outcome !== "APPLIED") fail(409, "HOTEL_STAY_CHANGE_CONFLICT");
    return frozenCopy({ kind: "HOTEL_STAY_PLAN_ONLY", outcome: "PREVIEW", current: view,
      proposedBooking: planned.transition.booking, proposedPlan: planned.afterPlan,
      availabilityChanges: planned.transition.availabilityChanges, appliedInventoryRevision: null });
  });
}

/** Internal staff operation for night-based planning. The actor, scope and
 * canonical request are captured before any await. Server hotel-local today
 * is evaluated after the lock, and only for a genuinely new command. */
export async function applyHotelStayChange(db: PrismaClient, requestedActor: HotelInventoryActor,
  requestedScope: HotelScope, rawRequest: unknown, options?: HotelStayChangeOptions): Promise<HotelStayChangeResult> {
  const actor = { ...requestedActor }, scope = { organizationId: requestedScope?.organizationId, hotelId: requestedScope?.hotelId };
  const request = parseHotelStayChangeRequest(rawRequest), now = captureClock(options);
  return withHotelInventoryTransaction(db, async tx => {
    const { authorized, current, managed, view } = await readContext(tx, actor, scope, request.bookingId, "UPDATE", true);
    const prior = priorChange(managed, authorized.id, scope, request);
    if (prior) return frozenCopy({ ...view, outcome: "REPLAYED", appliedInventoryRevision: prior.inventoryRevision });
    const today = hotelLocalDate(now(), current.state.configuration.timezone);
    const planned = planHotelStayChange(current.state, view.plan, managed.plans.filter(plan => plan.bookingId !== request.bookingId), request, today);
    if (planned.transition.outcome !== "APPLIED") fail(409, "HOTEL_STAY_CHANGE_CONFLICT");
    const persisted = await persistHotelInventoryTransitionInTransaction(tx, authorized.id, current, planned.transition);
    const commandId = hotelStayChangeCommandId(scope, request.bookingId, request.requestId);
    const record: ChangeRecord = { kind: "HOTEL_STAY_PLAN_CHANGED", schemaVersion: 1, scope: { ...scope }, request,
      actorUserId: authorized.id, inventoryCommandId: commandId, inventoryRevision: persisted.inventoryRevision,
      effectiveLocalDate: today, beforePlan: planned.beforePlan, afterPlan: planned.afterPlan };
    await tx.$executeRaw`
      INSERT INTO "HotelStayChange"
        ("organizationId", "hotelId", "requestId", "fingerprint", "bookingId", "commandId", "inventoryRevision", "actorUserId", "record", "createdAt")
      VALUES (${scope.organizationId}, ${scope.hotelId}, ${request.requestId}, ${fingerprint(authorized.id, scope, request)},
        ${request.bookingId}, ${commandId}, ${persisted.inventoryRevision}, ${authorized.id}, ${JSON.stringify(record)}::jsonb, CURRENT_TIMESTAMP)`;
    const updated = await tx.$executeRaw`
      INSERT INTO "HotelStayPlan"
        ("organizationId", "hotelId", "bookingId", "bookingVersion", "inventoryRevision", "plan", "createdAt", "updatedAt")
      VALUES (${scope.organizationId}, ${scope.hotelId}, ${request.bookingId}, ${planned.afterPlan.bookingVersion},
        ${persisted.inventoryRevision}, ${JSON.stringify(planned.afterPlan)}::jsonb, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      ON CONFLICT ("organizationId", "hotelId", "bookingId") DO UPDATE
      SET "bookingVersion" = EXCLUDED."bookingVersion", "inventoryRevision" = EXCLUDED."inventoryRevision",
        "plan" = EXCLUDED."plan", "updatedAt" = CURRENT_TIMESTAMP
      WHERE "HotelStayPlan"."bookingVersion" = ${planned.beforePlan.bookingVersion}`;
    if (updated !== 1) corrupt();
    return frozenCopy({ kind: "HOTEL_STAY_PLAN_ONLY", managed: true, outcome: "APPLIED",
      inventoryRevision: persisted.inventoryRevision, appliedInventoryRevision: persisted.inventoryRevision,
      booking: persisted.booking, plan: planned.afterPlan });
  });
}
