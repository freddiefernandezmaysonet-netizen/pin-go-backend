import { createHash } from "node:crypto";
import { type Prisma, type PrismaClient } from "@prisma/client";
import { HotelInventoryError, type HotelBooking, type HotelInventoryState, type HotelScope } from "../hotel-inventory/model.js";
import { requireHotelInventoryActor, withHotelInventoryTransaction } from "../hotel-inventory-persistence/access.js";
import { HotelInventoryPersistenceError, type HotelInventoryActor, type PersistedHotelInventory } from "../hotel-inventory-persistence/model.js";
import { readInventoryInTransaction } from "../hotel-inventory-persistence/repository.js";
import { HotelStayChangeError, type HotelStayPlan, type HotelStayPlanView } from "../hotel-stay-changes/model.js";
import { hotelLocalDate, initialHotelStayPlan, planHotelStayChange } from "../hotel-stay-changes/policy.js";
import { readHotelStayPlansInTransaction } from "../hotel-stay-changes/service.js";
import {
  HotelStayProposalError, type HotelStayProposal, type HotelStayProposalCommand,
  type HotelStayProposalEffectiveState, type HotelStayProposalOptions,
} from "./model.js";
import {
  buildHotelStayProposalChange, createHotelStayProposal, parseHotelStayProposalCommand,
  proposalEffectiveState, updateHotelStayProposal, validateHotelStayProposal,
} from "./policy.js";

type Tx = Prisma.TransactionClient;
type ManagedPlans = Awaited<ReturnType<typeof readHotelStayPlansInTransaction>>;
type ProposalRow = HotelScope & {
  proposalId: string; bookingId: string; version: number; status: string; snapshot: unknown;
};
type CommandRow = HotelScope & {
  commandId: string; proposalId: string; fingerprint: string; actorUserId: string;
  appliedVersion: number; command: unknown; snapshot: unknown; recordedAt: Date;
};
type ProposalHistory = { proposals: readonly HotelStayProposal[]; commands: readonly CommandRow[] };
export type HotelStayProposalItem = Readonly<{ proposal: HotelStayProposal; effectiveStatus: HotelStayProposalEffectiveState }>;
export type HotelStayProposalWorkspace = Readonly<{
  kind: "HOTEL_STAY_PROPOSALS";
  scope: HotelScope;
  readiness: "READY" | "NOT_PROMOTED";
  inventoryRevision: number | null;
  configuration: HotelInventoryState["configuration"] | null;
  bookings: readonly HotelStayPlanView[];
  nextBookingCursor: string | null;
  proposals: readonly HotelStayProposalItem[];
  nextProposalCursor: string | null;
}>;

const PAGE_SIZE = 25;
const validId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
function fail(status: number, code: string): never { throw new HotelStayProposalError(status, code); }
function corrupt(): never { return fail(500, "HOTEL_STAY_PROPOSAL_CORRUPT"); }
const sameScope = (left: HotelScope, right: HotelScope): boolean => left.organizationId === right.organizationId && left.hotelId === right.hotelId;
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
const equal = (left: unknown, right: unknown): boolean => stableJson(left) === stableJson(right);
function fingerprint(actorUserId: string, scope: HotelScope, command: HotelStayProposalCommand): string {
  return createHash("sha256").update(stableJson({ schemaVersion: 1, actorUserId, scope, command })).digest("hex");
}
function frozenCopy<T>(value: T): T {
  const result = structuredClone(value);
  const freeze = (item: unknown): void => {
    if (!item || typeof item !== "object" || Object.isFrozen(item)) return;
    for (const child of Object.values(item)) freeze(child);
    Object.freeze(item);
  };
  freeze(result); return result;
}
function clock(options: HotelStayProposalOptions | undefined): () => Date {
  if (options !== undefined && (!isRecord(options) || Reflect.ownKeys(options).some(key => key !== "now") ||
      (options.now !== undefined && typeof options.now !== "function"))) fail(400, "HOTEL_STAY_PROPOSAL_OPTIONS_INVALID");
  const now = options?.now ?? (() => new Date());
  return () => {
    const value = now();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) fail(500, "HOTEL_STAY_PROPOSAL_CLOCK_INVALID");
    return new Date(value.getTime());
  };
}
function convert(error: unknown): never {
  if (error instanceof HotelStayProposalError) throw error;
  if (error instanceof HotelStayChangeError || error instanceof HotelInventoryPersistenceError) fail(error.status, error.code);
  if (error instanceof HotelInventoryError) fail(/INVALID|MISMATCH/.test(error.code) ? 400 : 409, error.code);
  throw error;
}

/** All proposal writers use the same hotel lock as inventory writers. The
 * setup read prevents a made-up or foreign hotel from appearing unpromoted. */
async function authorizeHotel(tx: Tx, actor: HotelInventoryActor, scope: HotelScope) {
  const authorized = await requireHotelInventoryActor(tx, actor, scope);
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "HotelSetup" WHERE "organizationId" = ${scope.organizationId} AND "id" = ${scope.hotelId} FOR SHARE`;
  if (rows.length !== 1) fail(404, "HOTEL_NOT_FOUND");
  return authorized;
}

function bookingOf(current: PersistedHotelInventory, bookingId: string): HotelBooking {
  return current.state.bookings.find(booking => booking.id === bookingId) ?? fail(404, "HOTEL_BOOKING_NOT_FOUND");
}
function planOf(current: PersistedHotelInventory, managed: ManagedPlans, bookingId: string): HotelStayPlanView {
  const booking = bookingOf(current, bookingId);
  const plan = managed.plans.find(item => item.bookingId === bookingId);
  return { kind: "HOTEL_STAY_PLAN_ONLY", managed: Boolean(plan), inventoryRevision: current.inventoryRevision,
    booking, plan: plan ?? initialHotelStayPlan(current.state, bookingId) };
}
function freshPlan(current: PersistedHotelInventory, managed: ManagedPlans, change: HotelStayProposal["change"], now: Date) {
  const booking = bookingOf(current, change.bookingId);
  if (booking.source !== "DIRECT") fail(409, "HOTEL_STAY_PROPOSAL_DIRECT_REQUIRED");
  if (booking.status !== "CONFIRMED" || booking.version !== change.expectedBookingVersion) fail(409, "HOTEL_STAY_PROPOSAL_BOOKING_STALE");
  const plan = managed.plans.find(item => item.bookingId === booking.id);
  if (!plan) fail(409, "HOTEL_STAY_PROPOSAL_MANAGED_REQUIRED");
  return planHotelStayChange(current.state, plan, managed.plans.filter(item => item.bookingId !== booking.id),
    change, hotelLocalDate(now, current.state.configuration.timezone));
}

/** Bind an old proposal to a verified, exact managed booking version. A later
 * room move or cancellation may make the offer stale; it does not invalidate
 * its archive or authorize applying that old offer. */
function reconstructOriginalPlan(current: PersistedHotelInventory, managed: ManagedPlans, snapshot: HotelStayProposal, at: Date) {
  const booking = bookingOf(current, snapshot.bookingId);
  if (booking.source !== "DIRECT") corrupt();
  const historical = managed.changes.find(row => {
    if (row.bookingId !== booking.id || !isRecord(row.record)) return false;
    const after = row.record.afterPlan as HotelStayPlan | undefined;
    return after?.bookingVersion === snapshot.change.expectedBookingVersion;
  });
  if (!historical || !isRecord(historical.record) || !equal(historical.record.afterPlan, snapshot.beforePlan)) corrupt();
  if (snapshot.baseInventoryRevision < historical.inventoryRevision || snapshot.baseInventoryRevision > current.inventoryRevision) corrupt();
  const before = snapshot.beforePlan;
  const state: HotelInventoryState = {
    ...current.state,
    bookings: [{ ...booking, version: before.bookingVersion, status: "CONFIRMED",
      rooms: before.logicalStays.flatMap(stay => stay.segments.map(({ roomId: _roomId, ...room }) => room)) }],
    commands: current.state.commands.filter(command => command.bookingId === booking.id && command.appliedVersion <= before.bookingVersion),
    blocks: [],
  };
  return planHotelStayChange(state, before, [], snapshot.change, hotelLocalDate(at, state.configuration.timezone));
}

async function readHistory(tx: Tx, current: PersistedHotelInventory, managed: ManagedPlans): Promise<ProposalHistory> {
  const scope = current.state.configuration.scope;
  const rows = await tx.$queryRaw<ProposalRow[]>`
    SELECT "organizationId", "hotelId", "proposalId", "bookingId", "version", "status", "snapshot"
    FROM "HotelStayProposal" WHERE "organizationId" = ${scope.organizationId} AND "hotelId" = ${scope.hotelId}
    ORDER BY "proposalId"`;
  const commands = await tx.$queryRaw<CommandRow[]>`
    SELECT "organizationId", "hotelId", "commandId", "proposalId", "fingerprint", "actorUserId", "appliedVersion", "command", "snapshot", "recordedAt"
    FROM "HotelStayProposalCommand" WHERE "organizationId" = ${scope.organizationId} AND "hotelId" = ${scope.hotelId}
    ORDER BY "proposalId", "appliedVersion"`;
  try {
    const latest = new Map<string, HotelStayProposal>();
    const seen = new Set<string>();
    for (const row of commands) {
      if (!sameScope(row, scope) || !validId(row.actorUserId) || seen.has(row.commandId) ||
          !(row.recordedAt instanceof Date) || !Number.isFinite(row.recordedAt.getTime())) corrupt();
      seen.add(row.commandId);
      const command = parseHotelStayProposalCommand(row.command);
      if (!equal(command, row.command) || command.commandId !== row.commandId || command.proposalId !== row.proposalId ||
          fingerprint(row.actorUserId, scope, command) !== row.fingerprint) corrupt();
      const prior = latest.get(row.proposalId);
      const snapshot = row.snapshot as HotelStayProposal;
      validateHotelStayProposal(snapshot);
      if (!sameScope(snapshot.scope, scope) || snapshot.id !== row.proposalId || snapshot.version !== row.appliedVersion ||
          row.appliedVersion !== (prior?.version ?? 0) + 1 || snapshot.updatedByUserId !== row.actorUserId ||
          snapshot.updatedAt !== row.recordedAt.toISOString()) corrupt();
      let reconstructed: HotelStayProposal;
      if (command.kind === "CREATE") {
        if (prior) corrupt();
        const planned = reconstructOriginalPlan(current, managed, snapshot, row.recordedAt);
        reconstructed = createHotelStayProposal(scope, command, planned, snapshot.baseInventoryRevision, row.actorUserId, row.recordedAt);
      } else {
        if (!prior) corrupt();
        reconstructed = updateHotelStayProposal(prior, command, current.state.configuration.currency, row.actorUserId, row.recordedAt);
      }
      if (!equal(reconstructed, snapshot)) corrupt();
      latest.set(row.proposalId, snapshot);
    }
    if (latest.size !== rows.length) corrupt();
    const proposals = rows.map(row => {
      const snapshot = latest.get(row.proposalId);
      if (!sameScope(row, scope) || !snapshot || !equal(snapshot, row.snapshot) || snapshot.bookingId !== row.bookingId ||
          snapshot.version !== row.version || snapshot.status !== row.status) corrupt();
      return snapshot;
    });
    return frozenCopy({ proposals, commands });
  } catch { return corrupt(); }
}

function itemOf(current: PersistedHotelInventory, proposal: HotelStayProposal, now: Date): HotelStayProposalItem {
  const booking = bookingOf(current, proposal.bookingId);
  return { proposal, effectiveStatus: proposalEffectiveState(proposal, booking.version, booking.status, now) };
}
function captureQuery(raw: unknown): { bookingCursor?: string; proposalCursor?: string } {
  if (!isRecord(raw) || Reflect.ownKeys(raw).some(key => typeof key !== "string" || !["bookingCursor", "proposalCursor"].includes(key)) ||
      (Object.hasOwn(raw, "bookingCursor") && !validId(raw.bookingCursor)) ||
      (Object.hasOwn(raw, "proposalCursor") && !validId(raw.proposalCursor))) fail(400, "HOTEL_STAY_PROPOSAL_QUERY_INVALID");
  return { ...(raw.bookingCursor ? { bookingCursor: raw.bookingCursor as string } : {}),
    ...(raw.proposalCursor ? { proposalCursor: raw.proposalCursor as string } : {}) };
}
function page<T>(rows: readonly T[], id: (row: T) => string, cursor?: string): { values: T[]; next: string | null } {
  const remaining = [...rows].sort((a, b) => id(a) < id(b) ? -1 : id(a) > id(b) ? 1 : 0).filter(row => !cursor || id(row) > cursor);
  const values = remaining.slice(0, PAGE_SIZE);
  return { values, next: remaining.length > PAGE_SIZE ? id(values[values.length - 1]!) : null };
}

export async function getHotelStayProposalWorkspace(db: PrismaClient, requestedActor: HotelInventoryActor,
  requestedScope: HotelScope, rawQuery: unknown = {}, options?: HotelStayProposalOptions): Promise<HotelStayProposalWorkspace> {
  try {
    const actor = { ...requestedActor }, scope = { organizationId: requestedScope?.organizationId, hotelId: requestedScope?.hotelId };
    const query = captureQuery(rawQuery), now = clock(options);
    return await withHotelInventoryTransaction(db, async tx => {
      await authorizeHotel(tx, actor, scope);
      let current: PersistedHotelInventory;
      try { current = await readInventoryInTransaction(tx, scope, "SHARE"); }
      catch (error) {
        if (error instanceof HotelInventoryPersistenceError && error.code === "HOTEL_INVENTORY_NOT_FOUND") {
          return frozenCopy({ kind: "HOTEL_STAY_PROPOSALS", scope, readiness: "NOT_PROMOTED", inventoryRevision: null,
            configuration: null, bookings: [], nextBookingCursor: null, proposals: [], nextProposalCursor: null });
        }
        throw error;
      }
      const managed = await readHotelStayPlansInTransaction(tx, current);
      const history = await readHistory(tx, current, managed), at = now();
      const bookings = page(current.state.bookings.filter(booking => booking.status === "CONFIRMED"), booking => booking.id, query.bookingCursor);
      const proposals = page(history.proposals, proposal => proposal.id, query.proposalCursor);
      return frozenCopy({ kind: "HOTEL_STAY_PROPOSALS", scope, readiness: "READY", inventoryRevision: current.inventoryRevision,
        configuration: current.state.configuration,
        bookings: bookings.values.map(booking => planOf(current, managed, booking.id)), nextBookingCursor: bookings.next,
        proposals: proposals.values.map(proposal => itemOf(current, proposal, at)), nextProposalCursor: proposals.next });
    });
  } catch (error) { return convert(error); }
}

export async function previewHotelStayProposal(db: PrismaClient, requestedActor: HotelInventoryActor,
  requestedScope: HotelScope, rawCommand: unknown, options?: HotelStayProposalOptions) {
  try {
    const actor = { ...requestedActor }, scope = { organizationId: requestedScope?.organizationId, hotelId: requestedScope?.hotelId };
    const command = parseHotelStayProposalCommand(rawCommand), now = clock(options);
    if (command.kind !== "CREATE") fail(400, "HOTEL_STAY_PROPOSAL_PREVIEW_INVALID");
    return await withHotelInventoryTransaction(db, async tx => {
      await authorizeHotel(tx, actor, scope);
      const current = await readInventoryInTransaction(tx, scope, "SHARE");
      const managed = await readHotelStayPlansInTransaction(tx, current);
      const change = buildHotelStayProposalChange(scope, command.proposalId, command.change);
      const planned = freshPlan(current, managed, change, now());
      return frozenCopy({ scope, inventoryRevision: current.inventoryRevision, change,
        beforePlan: planned.beforePlan, afterPlan: planned.afterPlan, availabilityChanges: planned.transition.availabilityChanges });
    });
  } catch (error) { return convert(error); }
}

/** Staff approval publishes a reviewed proposal inside this workspace only.
 * There is no guest identity/consent, payment, hold, inventory mutation or
 * provider dispatch here. All of those require their own later authority. */
export async function applyHotelStayProposalCommand(db: PrismaClient, requestedActor: HotelInventoryActor,
  requestedScope: HotelScope, rawCommand: unknown, options?: HotelStayProposalOptions) {
  try {
    const actor = { ...requestedActor }, scope = { organizationId: requestedScope?.organizationId, hotelId: requestedScope?.hotelId };
    const command = parseHotelStayProposalCommand(rawCommand), now = clock(options);
    return await withHotelInventoryTransaction(db, async tx => {
      const authorized = await authorizeHotel(tx, actor, scope);
      const current = await readInventoryInTransaction(tx, scope, "UPDATE");
      const managed = await readHotelStayPlansInTransaction(tx, current);
      const history = await readHistory(tx, current, managed), at = now();
      const previousCommand = history.commands.find(row => row.commandId === command.commandId);
      if (previousCommand) {
        if (previousCommand.fingerprint !== fingerprint(authorized.id, scope, command)) fail(409, "HOTEL_STAY_PROPOSAL_CONFLICT");
        const proposal = history.proposals.find(item => item.id === previousCommand.proposalId) ?? corrupt();
        return frozenCopy({ scope, outcome: "REPLAYED" as const, appliedVersion: previousCommand.appliedVersion,
          item: itemOf(current, proposal, at) });
      }
      const previous = history.proposals.find(item => item.id === command.proposalId);
      let proposal: HotelStayProposal;
      if (command.kind === "CREATE") {
        if (previous) fail(409, "HOTEL_STAY_PROPOSAL_EXISTS");
        const change = buildHotelStayProposalChange(scope, command.proposalId, command.change);
        const planned = freshPlan(current, managed, change, at);
        proposal = createHotelStayProposal(scope, command, planned, current.inventoryRevision, authorized.id, at);
      } else {
        if (!previous) fail(404, "HOTEL_STAY_PROPOSAL_NOT_FOUND");
        if (command.kind !== "WITHDRAW") {
          const planned = freshPlan(current, managed, previous.change, at);
          if (!equal(planned.beforePlan, previous.beforePlan) || !equal(planned.afterPlan, previous.afterPlan)) {
            fail(409, "HOTEL_STAY_PROPOSAL_BOOKING_STALE");
          }
        }
        proposal = updateHotelStayProposal(previous, command, current.state.configuration.currency, authorized.id, at);
      }
      const updated = await tx.$executeRaw`
        INSERT INTO "HotelStayProposal"
          ("organizationId", "hotelId", "proposalId", "bookingId", "version", "status", "snapshot", "createdAt", "updatedAt")
        VALUES (${scope.organizationId}, ${scope.hotelId}, ${proposal.id}, ${proposal.bookingId}, ${proposal.version},
          ${proposal.status}, ${JSON.stringify(proposal)}::jsonb, ${new Date(proposal.createdAt)}, ${at})
        ON CONFLICT ("organizationId", "hotelId", "proposalId") DO UPDATE
        SET "version" = EXCLUDED."version", "status" = EXCLUDED."status", "snapshot" = EXCLUDED."snapshot", "updatedAt" = EXCLUDED."updatedAt"
        WHERE "HotelStayProposal"."version" = ${previous?.version ?? 0}`;
      if (updated !== 1) corrupt();
      await tx.$executeRaw`
        INSERT INTO "HotelStayProposalCommand"
          ("organizationId", "hotelId", "commandId", "proposalId", "fingerprint", "actorUserId", "appliedVersion", "command", "snapshot", "recordedAt")
        VALUES (${scope.organizationId}, ${scope.hotelId}, ${command.commandId}, ${proposal.id}, ${fingerprint(authorized.id, scope, command)},
          ${authorized.id}, ${proposal.version}, ${JSON.stringify(command)}::jsonb, ${JSON.stringify(proposal)}::jsonb, ${at})`;
      return frozenCopy({ scope, outcome: "APPLIED" as const, appliedVersion: proposal.version, item: itemOf(current, proposal, at) });
    });
  } catch (error) { return convert(error); }
}
