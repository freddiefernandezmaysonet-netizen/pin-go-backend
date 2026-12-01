import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Prisma, PrismaClient } from "@prisma/client";
import { HotelRoomAccessLabError, type LabBookingInput, type LabBookingView, type LabCredential,
  type LabEnvironment, type LabLineState, type LabLineView, type LabOperation, type LabRoomView, type LabScope } from "./model.js";

type Db = Prisma.TransactionClient;
type Row = Record<string, any>;
const fail = (code: string): never => { throw new HotelRoomAccessLabError(code); };
const id = (value: string) => { if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) fail("LAB_INPUT_INVALID"); return value; };
const iso = (value: string | Date) => new Date(value).toISOString();
const normalized = (value: unknown): unknown => Array.isArray(value) ? value.map(normalized) : value && typeof value === "object"
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, normalized(item)])) : value;
const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(normalized(value))).digest("hex");
const withoutCredentials = <T>(value: T): T => JSON.parse(JSON.stringify(value, (key, item) => key === "credential" ? null : item));

/** This guard runs before a Prisma client is constructed or any SQL is executed. */
export function assertHotelRoomAccessLabEnvironment(env: LabEnvironment): string {
  if (env.NODE_ENV !== "test" || env.HOTEL_ROOM_ACCESS_LAB !== "1") fail("LAB_ENVIRONMENT_REQUIRED");
  const value = env.HOTEL_ROOM_ACCESS_LAB_DATABASE_URL ?? fail("LAB_DATABASE_MISMATCH");
  if (!value || value !== env.DATABASE_URL) fail("LAB_DATABASE_MISMATCH");
  let url: URL; try { url = new URL(value); } catch { return fail("LAB_DATABASE_INVALID"); }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      url.pathname !== "/pingo_hotel_room_access_lab_test" || url.hash) fail("LAB_DATABASE_INVALID");
  for (const [key, item] of url.searchParams) {
    if (!((key === "schema" && item === "public") || (["connection_limit", "pool_timeout"].includes(key) && /^\d+$/.test(item)))) fail("LAB_DATABASE_OVERRIDE_FORBIDDEN");
  }
  for (const [key, item] of Object.entries(env)) {
    if (!item) continue;
    if (/^(STRIPE_|TTLOCK_|CHANNEX_|TWILIO_|RESEND_)/.test(key)) fail("LAB_PROVIDER_CONFIGURATION_FORBIDDEN");
    // node --test adds this process identifier; it does not start an app worker.
    if (key === "NODE_TEST_WORKER_ID" && /^\d+$/.test(item)) continue;
    if (/(^|_)WORKERS?(_|$)/.test(key) && !["0", "false", "off", "disabled"].includes(item.toLowerCase())) fail("LAB_WORKER_CONFIGURATION_FORBIDDEN");
  }
  return value;
}

export async function createHotelRoomAccessLab(env: LabEnvironment = process.env, clock: () => Date = () => new Date()) {
  const url = assertHotelRoomAccessLabEnvironment(env);
  const db = new PrismaClient({ datasources: { db: { url } }, log: [] });
  try {
    const rows = await db.$queryRaw<Array<{ name: string }>>`SELECT current_database() AS name`;
    if (rows[0]?.name !== "pingo_hotel_room_access_lab_test") fail("LAB_DATABASE_MISMATCH");
    return new HotelRoomAccessLab(db, clock);
  } catch (error) { await db.$disconnect(); throw error; }
}

class HotelRoomAccessLab {
  constructor(private readonly db: PrismaClient, private readonly clock: () => Date) {}
  async init() {
    const sql = await readFile(new URL("./schema.sql", import.meta.url), "utf8");
    await this.db.$transaction(async tx => {
      for (const statement of sql.split(";").map(item => item.trim()).filter(Boolean)) await tx.$executeRawUnsafe(statement);
    });
  }
  async close() { await this.db.$disconnect(); }
  private async run<T>(scope: LabScope, work: (tx: Db) => Promise<T>): Promise<T> {
    id(scope.organizationId); id(scope.hotelId);
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.db.$transaction(async tx => {
          // Deliberately bounded laboratory concurrency: serialize commands for
          // a hotel. No provider operation happens inside this transaction.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${scope.organizationId + ":" + scope.hotelId}, 0))`;
          return work(tx);
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 20_000 });
      } catch (error) {
        const retryable = error instanceof Prisma.PrismaClientKnownRequestError && (error.code === "P2034" ||
          (error.code === "P2010" && ["40001", "40P01"].includes(String(error.meta?.code))));
        if (!retryable || attempt >= 3) throw error;
      }
    }
  }
  private async audit(tx: Db, scope: LabScope, action: string, subject: string, evidence: unknown = {}) {
    await tx.$executeRaw`INSERT INTO hotel_room_access_lab.audit (organization_id,hotel_id,action,subject_id,evidence,recorded_at)
      VALUES (${scope.organizationId},${scope.hotelId},${action},${subject},${JSON.stringify(evidence)}::jsonb,${this.clock()})`;
  }
  private async command<T extends object>(scope: LabScope, requestId: string, action: string, input: unknown, work: (tx: Db) => Promise<T>) {
    id(requestId); const hash = fingerprint({ action, input });
    return this.run(scope, async tx => {
      const prior = await tx.$queryRaw<Row[]>`SELECT * FROM hotel_room_access_lab.command WHERE organization_id=${scope.organizationId} AND hotel_id=${scope.hotelId} AND request_id=${requestId}`;
      if (prior[0]) {
        if (prior[0].fingerprint !== hash) fail("LAB_REQUEST_CONFLICT");
        // Recover the same operation while re-reading current gates. Saved
        // command results cannot resurrect credentials or old room assignments.
        const saved = prior[0].result as Row;
        const current = ["ROOM_CREATED", "ROOM_READINESS_CHANGED"].includes(action)
          ? await this.roomView(tx, scope, saved.id)
          : ["DIRECT_BOOKING_SIMULATED", "PRECHECKIN_COMPLETED", "BOOKING_CANCELLED"].includes(action)
            ? await this.bookingView(tx, scope, saved.id) : await this.lineView(tx, scope, saved.id);
        return { ...(withoutCredentials(current) as unknown as T), replayed: true };
      }
      const result = await work(tx);
      const safe = withoutCredentials(result);
      await tx.$executeRaw`INSERT INTO hotel_room_access_lab.command (organization_id,hotel_id,request_id,fingerprint,result)
        VALUES (${scope.organizationId},${scope.hotelId},${requestId},${hash},${JSON.stringify(safe)}::jsonb)`;
      await this.audit(tx, scope, action, requestId);
      return { ...(safe as T), replayed: false };
    });
  }
  private version(row: Row, expected: number) { if (!Number.isSafeInteger(expected) || expected < 0 || row.version !== expected) fail("LAB_VERSION_CONFLICT"); }
  private async booking(tx: Db, scope: LabScope, bookingId: string) {
    const rows = await tx.$queryRaw<Row[]>`SELECT * FROM hotel_room_access_lab.booking WHERE id=${id(bookingId)} AND organization_id=${scope.organizationId} AND hotel_id=${scope.hotelId}`;
    return rows[0] ?? fail("LAB_NOT_FOUND");
  }
  private async line(tx: Db, scope: LabScope, lineId: string) {
    const rows = await tx.$queryRaw<Row[]>`SELECT l.*, b.status AS booking_status,b.precheckin_complete,b.eligible
      FROM hotel_room_access_lab.line l JOIN hotel_room_access_lab.booking b ON b.id=l.booking_id
      WHERE l.id=${id(lineId)} AND l.organization_id=${scope.organizationId} AND l.hotel_id=${scope.hotelId}`;
    return rows[0] ?? fail("LAB_NOT_FOUND");
  }
  private async room(tx: Db, scope: LabScope, roomId: string) {
    const rows = await tx.$queryRaw<Row[]>`SELECT * FROM hotel_room_access_lab.room WHERE id=${id(roomId)} AND organization_id=${scope.organizationId} AND hotel_id=${scope.hotelId}`;
    return rows[0] ?? fail("LAB_NOT_FOUND");
  }
  private async assignment(tx: Db, lineId: string) {
    const rows = await tx.$queryRaw<Row[]>`SELECT a.*,r.readiness,r.ready_assignment_id FROM hotel_room_access_lab.assignment a
      JOIN hotel_room_access_lab.room r ON r.id=a.room_id WHERE a.line_id=${lineId} AND a.state='ACTIVE'`;
    return rows[0] ?? null;
  }
  private async pending(tx: Db, lineId: string, roomId: string | null = null) {
    // A delayed callback from a previous room occupant quarantines the physical
    // room too, including a later stay that was already assigned to that room.
    const rows = await tx.$queryRaw<Row[]>`SELECT id FROM hotel_room_access_lab.operation
      WHERE (line_id=${lineId} OR room_id=${roomId}) AND kind='REVOKE' AND status<>'APPLIED' LIMIT 1`;
    return rows.length > 0;
  }
  private gate(line: Row, assignment: Row | null, pending: boolean): LabLineState | null {
    if (line.status !== "ACTIVE" || line.booking_status !== "ACTIVE") return "CANCELLED";
    if (!line.precheckin_complete) return "PRECHECKIN_PENDING";
    if (!line.eligible) return "ELIGIBILITY_PENDING";
    if (!assignment) return "UNASSIGNED";
    if (pending) return "WAITING_REVOCATION";
    if (assignment.readiness !== "READY" || assignment.ready_assignment_id !== assignment.id) return "WAITING_CLEANING";
    const now = this.clock().getTime();
    if (now < new Date(line.starts_at).getTime()) return "BEFORE_WINDOW";
    if (now >= new Date(line.ends_at).getTime()) return "EXPIRED";
    return null;
  }
  private async lineView(tx: Db, scope: LabScope, lineId: string): Promise<LabLineView> {
    const line = await this.line(tx, scope, lineId), assignment = await this.assignment(tx, line.id), pending = await this.pending(tx, line.id, assignment?.room_id ?? null);
    const latestIssue = assignment ? (await tx.$queryRaw<Row[]>`SELECT id FROM hotel_room_access_lab.operation WHERE assignment_id=${assignment.id} AND kind='ISSUE' ORDER BY sequence DESC LIMIT 1`)[0] : undefined;
    const issue = latestIssue ? await this.operation(tx, scope, latestIssue.id) : undefined;
    const revoked = issue ? (await tx.$queryRaw<Row[]>`SELECT id FROM hotel_room_access_lab.operation WHERE credential_id=${issue.credential_id} AND kind='REVOKE' LIMIT 1`).length > 0 : false;
    let state = this.gate(line, assignment, pending), credential: LabCredential | null = null;
    if (!state) {
      state = !issue || revoked || issue.status === "CANCELLED" ? "READY_TO_PREPARE" : issue.status === "FAILED" ? "ACCESS_FAILED" : issue.status === "APPLIED" ? "RELEASED" : "PREPARING";
      if (state === "RELEASED" && issue?.credential_token) credential = { id: issue.credential_id, token: issue.credential_token };
      if (state === "RELEASED" && !credential) state = "ACCESS_FAILED";
    }
    return { id: line.id, bookingId: line.booking_id, version: line.version, state, assignmentId: assignment?.id ?? null,
      roomId: assignment?.room_id ?? null, pendingRevocation: pending, credential, precheckinComplete: line.precheckin_complete,
      eligible: line.eligible, operationId: issue?.id ?? null };
  }
  private async roomView(tx: Db, scope: LabScope, roomId: string): Promise<LabRoomView> {
    const room = await this.room(tx, scope, roomId);
    const pending = await tx.$queryRaw<Row[]>`SELECT id FROM hotel_room_access_lab.operation WHERE room_id=${room.id} AND kind='REVOKE' AND status<>'APPLIED' LIMIT 1`;
    return { id: room.id, categoryId: room.category_id, label: room.label, version: room.version, readiness: room.readiness,
      readyAssignmentId: room.ready_assignment_id, quarantined: pending.length > 0 };
  }
  private async bookingView(tx: Db, scope: LabScope, bookingId: string): Promise<LabBookingView> {
    const booking = await this.booking(tx, scope, bookingId);
    const lines = await tx.$queryRaw<Row[]>`SELECT id FROM hotel_room_access_lab.line WHERE booking_id=${booking.id} ORDER BY id`;
    return { id: booking.id, reference: booking.reference, source: "DIRECT_BOOKING", synthetic: true, version: booking.version,
      status: booking.status, precheckinComplete: booking.precheckin_complete, eligible: booking.eligible,
      lines: await Promise.all(lines.map(row => this.lineView(tx, scope, row.id))) };
  }
  async getBooking(scope: LabScope, bookingId: string) { return this.run(scope, tx => this.bookingView(tx, scope, bookingId)); }
  async getLine(scope: LabScope, lineId: string) { return this.run(scope, tx => this.lineView(tx, scope, lineId)); }
  async getRoom(scope: LabScope, roomId: string) { return this.run(scope, tx => this.roomView(tx, scope, roomId)); }
  async getAudit(scope: LabScope) { return this.run(scope, tx => tx.$queryRaw<Row[]>`SELECT action,subject_id,evidence,recorded_at FROM hotel_room_access_lab.audit WHERE organization_id=${scope.organizationId} AND hotel_id=${scope.hotelId} ORDER BY id`); }
  private operationView(row: Row): LabOperation { return { id: row.id, kind: row.kind, bookingId: row.booking_id, lineId: row.line_id,
    assignmentId: row.assignment_id, roomId: row.room_id, credentialId: row.credential_id, startsAt: iso(row.starts_at), endsAt: iso(row.ends_at), status: row.status }; }
  private async operation(tx: Db, scope: LabScope, operationId: string) {
    const rows = await tx.$queryRaw<Row[]>`SELECT o.*,l.booking_id,a.starts_at,a.ends_at,a.line_id AS assignment_line_id,a.room_id AS assignment_room_id,
      a.organization_id AS assignment_organization_id,a.hotel_id AS assignment_hotel_id,l.organization_id AS line_organization_id,l.hotel_id AS line_hotel_id
      FROM hotel_room_access_lab.operation o
      JOIN hotel_room_access_lab.line l ON l.id=o.line_id JOIN hotel_room_access_lab.assignment a ON a.id=o.assignment_id
      WHERE o.id=${id(operationId)} AND o.organization_id=${scope.organizationId} AND o.hotel_id=${scope.hotelId}`;
    const row = rows[0] ?? fail("LAB_NOT_FOUND");
    if (row.line_id !== row.assignment_line_id || row.room_id !== row.assignment_room_id ||
        [row.assignment_organization_id,row.line_organization_id].some(value => value !== scope.organizationId) ||
        [row.assignment_hotel_id,row.line_hotel_id].some(value => value !== scope.hotelId)) fail("LAB_OPERATION_SCOPE_INVALID");
    return row;
  }
  async getOperations(scope: LabScope) {
    return this.run(scope, async tx => {
      const rows = await tx.$queryRaw<Row[]>`SELECT id FROM hotel_room_access_lab.operation
        WHERE organization_id=${scope.organizationId} AND hotel_id=${scope.hotelId} ORDER BY sequence`;
      return Promise.all(rows.map(async row => this.operationView(await this.operation(tx, scope, row.id))));
    });
  }
  async createRoom(scope: LabScope, input: { requestId: string; roomId: string; categoryId: string; label: string }) {
    id(input.roomId); id(input.categoryId); if (!input.label?.trim() || input.label.length > 80) fail("LAB_INPUT_INVALID");
    return this.command(scope, input.requestId, "ROOM_CREATED", input, async tx => {
      await tx.$executeRaw`INSERT INTO hotel_room_access_lab.room (id,organization_id,hotel_id,category_id,label) VALUES (${input.roomId},${scope.organizationId},${scope.hotelId},${input.categoryId},${input.label})`;
      return this.roomView(tx, scope, input.roomId);
    });
  }
  async createDirectBooking(scope: LabScope, input: LabBookingInput) {
    id(input.bookingId); id(input.reference);
    if (typeof input.eligible !== "boolean" || !Array.isArray(input.lines) || input.lines.length < 1 || input.lines.length > 10 || new Set(input.lines.map(line => line.lineId)).size !== input.lines.length) fail("LAB_INPUT_INVALID");
    for (const line of input.lines) {
      id(line.lineId); id(line.categoryId);
      if (!Number.isInteger(line.guestCount) || line.guestCount < 1 || line.guestCount > 50 ||
          !Number.isFinite(Date.parse(line.arrivalAt)) || !Number.isFinite(Date.parse(line.departureAt)) || Date.parse(line.departureAt) <= Date.parse(line.arrivalAt)) fail("LAB_INPUT_INVALID");
    }
    return this.command(scope, input.requestId, "DIRECT_BOOKING_SIMULATED", input, async tx => {
      await tx.$executeRaw`INSERT INTO hotel_room_access_lab.booking (id,organization_id,hotel_id,reference,source,eligible) VALUES (${input.bookingId},${scope.organizationId},${scope.hotelId},${input.reference},'DIRECT_BOOKING',${input.eligible})`;
      for (const line of input.lines) await tx.$executeRaw`INSERT INTO hotel_room_access_lab.line (id,organization_id,hotel_id,booking_id,category_id,guest_count,starts_at,ends_at)
        VALUES (${line.lineId},${scope.organizationId},${scope.hotelId},${input.bookingId},${line.categoryId},${line.guestCount},${new Date(line.arrivalAt)},${new Date(line.departureAt)})`;
      return this.bookingView(tx, scope, input.bookingId);
    });
  }
  async completePreCheckin(scope: LabScope, bookingId: string, input: { requestId: string; expectedVersion: number }) {
    return this.command(scope, input.requestId, "PRECHECKIN_COMPLETED", { bookingId, ...input }, async tx => {
      const booking = await this.booking(tx, scope, bookingId); this.version(booking, input.expectedVersion);
      if (booking.status !== "ACTIVE") fail("LAB_BOOKING_INACTIVE");
      await tx.$executeRaw`UPDATE hotel_room_access_lab.booking SET precheckin_complete=true,version=version+1 WHERE id=${booking.id}`;
      return this.bookingView(tx, scope, booking.id);
    });
  }
  private async revokeAssignment(tx: Db, scope: LabScope, assignmentId: string, retire: boolean) {
    const issues = await tx.$queryRaw<Row[]>`SELECT * FROM hotel_room_access_lab.operation WHERE assignment_id=${assignmentId} AND kind='ISSUE'`;
    let pending = false;
    for (const issue of issues) {
      if (issue.status === "QUEUED") { await tx.$executeRaw`UPDATE hotel_room_access_lab.operation SET status='CANCELLED' WHERE id=${issue.id}`; continue; }
      if (issue.status === "CANCELLED") continue;
      let revoke = (await tx.$queryRaw<Row[]>`SELECT * FROM hotel_room_access_lab.operation WHERE kind='REVOKE' AND credential_id=${issue.credential_id}`)[0];
      if (!revoke) {
        const operationId = randomUUID();
        await tx.$executeRaw`INSERT INTO hotel_room_access_lab.operation (id,organization_id,hotel_id,line_id,assignment_id,room_id,credential_id,kind,depends_on_issue_id,created_at)
          VALUES (${operationId},${scope.organizationId},${scope.hotelId},${issue.line_id},${assignmentId},${issue.room_id},${issue.credential_id},'REVOKE',${issue.id},${this.clock()})`;
        revoke = { status: "QUEUED" }; await this.audit(tx, scope, "REVOCATION_REQUESTED", operationId, { assignmentId });
      }
      if (revoke.status !== "APPLIED") pending = true;
    }
    if (retire) await tx.$executeRaw`UPDATE hotel_room_access_lab.assignment SET state=${pending ? "RETIRING" : "RETIRED"} WHERE id=${assignmentId}`;
  }
  async assignRoom(scope: LabScope, lineId: string, input: { requestId: string; expectedVersion: number; roomId: string }) {
    return this.command(scope, input.requestId, "ROOM_ASSIGNED", { lineId, ...input }, async tx => {
      const line = await this.line(tx, scope, lineId), room = await this.room(tx, scope, input.roomId); this.version(line, input.expectedVersion);
      if (line.status !== "ACTIVE" || line.booking_status !== "ACTIVE") fail("LAB_BOOKING_INACTIVE");
      if (room.category_id !== line.category_id) fail("LAB_CATEGORY_MISMATCH");
      if ((await this.roomView(tx, scope, room.id)).quarantined) fail("LAB_ROOM_QUARANTINED");
      const existing = await this.assignment(tx, line.id);
      if (existing?.room_id === room.id) return this.lineView(tx, scope, line.id);
      const overlap = await tx.$queryRaw<Row[]>`SELECT id FROM hotel_room_access_lab.assignment WHERE room_id=${room.id} AND state IN ('ACTIVE','RETIRING')
        AND starts_at < ${line.ends_at} AND ends_at > ${line.starts_at} AND line_id<>${line.id} LIMIT 1`;
      if (overlap.length) fail("LAB_ROOM_OVERLAP");
      if (existing) await this.revokeAssignment(tx, scope, existing.id, true);
      const generations = await tx.$queryRaw<Array<{ generation: number }>>`SELECT COALESCE(MAX(generation),0)::integer+1 AS generation FROM hotel_room_access_lab.assignment WHERE line_id=${line.id}`;
      await tx.$executeRaw`INSERT INTO hotel_room_access_lab.assignment (id,organization_id,hotel_id,line_id,room_id,generation,state,starts_at,ends_at)
        VALUES (${randomUUID()},${scope.organizationId},${scope.hotelId},${line.id},${room.id},${generations[0]!.generation},'ACTIVE',${line.starts_at},${line.ends_at})`;
      await tx.$executeRaw`UPDATE hotel_room_access_lab.line SET version=version+1 WHERE id=${line.id}`;
      return this.lineView(tx, scope, line.id);
    });
  }
  async setRoomReadiness(scope: LabScope, roomId: string, input: { requestId: string; expectedVersion: number; assignmentId: string; state: "READY" | "CLEANING" }) {
    if (!["READY", "CLEANING"].includes(input.state)) fail("LAB_INPUT_INVALID");
    return this.command(scope, input.requestId, "ROOM_READINESS_CHANGED", { roomId, ...input }, async tx => {
      const room = await this.room(tx, scope, roomId); this.version(room, input.expectedVersion);
      const assignment = (await tx.$queryRaw<Row[]>`SELECT a.*,l.status AS line_status,b.status AS booking_status FROM hotel_room_access_lab.assignment a
        JOIN hotel_room_access_lab.line l ON l.id=a.line_id JOIN hotel_room_access_lab.booking b ON b.id=l.booking_id
        WHERE a.id=${id(input.assignmentId)} AND a.room_id=${room.id} AND a.state='ACTIVE'`)[0] ?? fail("LAB_ASSIGNMENT_MISMATCH");
      if (assignment.line_status !== "ACTIVE" || assignment.booking_status !== "ACTIVE") fail("LAB_ASSIGNMENT_MISMATCH");
      const occupied = await tx.$queryRaw<Row[]>`SELECT id FROM hotel_room_access_lab.assignment WHERE room_id=${room.id} AND id<>${assignment.id}
        AND state='ACTIVE' AND starts_at<=${this.clock()} AND ends_at>${this.clock()} LIMIT 1`;
      if (occupied.length || (await this.roomView(tx, scope, room.id)).quarantined) fail("LAB_ROOM_QUARANTINED");
      await tx.$executeRaw`UPDATE hotel_room_access_lab.room SET readiness=${input.state},ready_assignment_id=${input.state === "READY" ? assignment.id : null},version=version+1 WHERE id=${room.id}`;
      if (input.state === "CLEANING") await this.revokeAssignment(tx, scope, assignment.id, false);
      return this.roomView(tx, scope, room.id);
    });
  }
  async requestRelease(scope: LabScope, lineId: string, input: { requestId: string; expectedVersion: number }) {
    return this.command(scope, input.requestId, "ACCESS_PREPARATION_REQUESTED", { lineId, ...input }, async tx => {
      const line = await this.line(tx, scope, lineId); this.version(line, input.expectedVersion);
      const view = await this.lineView(tx, scope, line.id);
      if (!["READY_TO_PREPARE", "ACCESS_FAILED", "PREPARING", "RELEASED"].includes(view.state)) fail("LAB_RELEASE_BLOCKED");
      if (view.state === "READY_TO_PREPARE") {
        await tx.$executeRaw`INSERT INTO hotel_room_access_lab.operation (id,organization_id,hotel_id,line_id,assignment_id,room_id,credential_id,kind,created_at)
          VALUES (${randomUUID()},${scope.organizationId},${scope.hotelId},${line.id},${view.assignmentId},${view.roomId},${"lab-credential-" + randomUUID()},'ISSUE',${this.clock()})`;
        await tx.$executeRaw`UPDATE hotel_room_access_lab.line SET version=version+1 WHERE id=${line.id}`;
      }
      const result = await this.lineView(tx, scope, line.id);
      return { ...result, credential: null }; // Only a current gated lab read supplies a released lab credential.
    });
  }
  async cancelLine(scope: LabScope, lineId: string, input: { requestId: string; expectedVersion: number }) {
    return this.command(scope, input.requestId, "ROOM_STAY_CANCELLED", { lineId, ...input }, async tx => {
      const line = await this.line(tx, scope, lineId); this.version(line, input.expectedVersion);
      const assignment = await this.assignment(tx, line.id); if (assignment) await this.revokeAssignment(tx, scope, assignment.id, true);
      await tx.$executeRaw`UPDATE hotel_room_access_lab.line SET status='CANCELLED',version=version+1 WHERE id=${line.id}`;
      return this.lineView(tx, scope, line.id);
    });
  }
  async cancelBooking(scope: LabScope, bookingId: string, input: { requestId: string; expectedVersion: number }) {
    return this.command(scope, input.requestId, "BOOKING_CANCELLED", { bookingId, ...input }, async tx => {
      const booking = await this.booking(tx, scope, bookingId); this.version(booking, input.expectedVersion);
      const lines = await tx.$queryRaw<Row[]>`SELECT id FROM hotel_room_access_lab.line WHERE booking_id=${booking.id}`;
      for (const line of lines) { const assignment = await this.assignment(tx, line.id); if (assignment) await this.revokeAssignment(tx, scope, assignment.id, true); }
      await tx.$executeRaw`UPDATE hotel_room_access_lab.line SET status='CANCELLED',version=version+1 WHERE booking_id=${booking.id}`;
      await tx.$executeRaw`UPDATE hotel_room_access_lab.booking SET status='CANCELLED',version=version+1 WHERE id=${booking.id}`;
      return this.bookingView(tx, scope, booking.id);
    });
  }
  async claimOperation(scope: LabScope, operationId: string) {
    return this.run(scope, async tx => {
      const operation = await this.operation(tx, scope, operationId);
      if (["APPLIED", "CANCELLED"].includes(operation.status)) fail("LAB_OPERATION_TERMINAL");
      if (operation.kind === "ISSUE") {
        const line = await this.line(tx, scope, operation.line_id), assignment = await this.assignment(tx, line.id);
        if (assignment?.id !== operation.assignment_id || this.gate(line, assignment, await this.pending(tx, line.id, assignment?.room_id ?? null))) fail("LAB_RELEASE_BLOCKED");
      } else {
        const dependency = await this.operation(tx, scope, operation.depends_on_issue_id);
        if (["QUEUED", "CLAIMED"].includes(dependency.status)) fail("LAB_DEPENDENCY_PENDING");
      }
      if (operation.status === "CLAIMED") return { attemptId: operation.attempt_id as string, operation: this.operationView(operation) };
      const attemptId = randomUUID();
      await tx.$executeRaw`UPDATE hotel_room_access_lab.operation SET status='CLAIMED',attempt_id=${attemptId},attempt_count=attempt_count+1,acknowledged_fingerprint=NULL WHERE id=${operation.id}`;
      await this.audit(tx, scope, "OPERATION_CLAIMED", operation.id, { attemptId });
      return { attemptId, operation: this.operationView({ ...operation, status: "CLAIMED" }) };
    });
  }
  /** Crash recovery may inspect a persisted in-flight attempt after its room
   * assignment changed. RECONCILE authorizes receipt lookup only, never ISSUE.
   * A missing/uncertain device receipt keeps the revocation barrier closed. */
  async recoverOperation(scope: LabScope, operationId: string) {
    return this.run(scope, async tx => {
      const operation = await this.operation(tx, scope, operationId);
      if (operation.status !== "CLAIMED" || !operation.attempt_id) fail("LAB_OPERATION_NOT_IN_FLIGHT");
      return { attemptId: operation.attempt_id as string, operation: this.operationView(operation), mode: "RECONCILE" as const };
    });
  }
  async acknowledgeOperation(scope: LabScope, operationId: string, input: { attemptId: string; result: "APPLIED" | "FAILED"; credential?: LabCredential }) {
    id(input.attemptId); if (!["APPLIED", "FAILED"].includes(input.result)) fail("LAB_INPUT_INVALID");
    return this.run(scope, async tx => {
      const operation = await this.operation(tx, scope, operationId), hash = fingerprint(input);
      if (operation.attempt_id !== input.attemptId) {
        await this.audit(tx, scope, "STALE_ACK_IGNORED", operation.id, { attemptId: input.attemptId });
        return { ignored: true, line: withoutCredentials(await this.lineView(tx, scope, operation.line_id)) };
      }
      if (operation.acknowledged_fingerprint) {
        if (operation.acknowledged_fingerprint !== hash) fail("LAB_ACK_CONFLICT");
        return { ignored: false, replayed: true, line: withoutCredentials(await this.lineView(tx, scope, operation.line_id)) };
      }
      if (operation.status !== "CLAIMED") fail("LAB_OPERATION_TERMINAL");
      if (operation.kind === "ISSUE" && input.result === "APPLIED" &&
          (!input.credential || input.credential.id !== operation.credential_id || !input.credential.token?.startsWith("lab-token-") || input.credential.token.length > 256)) fail("LAB_CREDENTIAL_INVALID");
      await tx.$executeRaw`UPDATE hotel_room_access_lab.operation SET status=${input.result},acknowledged_fingerprint=${hash},credential_token=${operation.kind === "ISSUE" && input.result === "APPLIED" ? input.credential!.token : null} WHERE id=${operation.id}`;
      if (operation.kind === "ISSUE" && input.result === "APPLIED") {
        const line = await this.line(tx, scope, operation.line_id), assignment = await this.assignment(tx, line.id);
        if (assignment?.id !== operation.assignment_id || this.gate(line, assignment, await this.pending(tx, line.id, assignment?.room_id ?? null))) await this.revokeAssignment(tx, scope, operation.assignment_id, assignment?.id !== operation.assignment_id);
      }
      if (operation.kind === "REVOKE" && input.result === "APPLIED") {
        const outstanding = await tx.$queryRaw<Row[]>`SELECT id FROM hotel_room_access_lab.operation WHERE assignment_id=${operation.assignment_id} AND kind='REVOKE' AND status<>'APPLIED' LIMIT 1`;
        if (!outstanding.length) await tx.$executeRaw`UPDATE hotel_room_access_lab.assignment SET state='RETIRED' WHERE id=${operation.assignment_id} AND state='RETIRING'`;
      }
      await tx.$executeRaw`UPDATE hotel_room_access_lab.line SET version=version+1 WHERE id=${operation.line_id}`;
      await this.audit(tx, scope, input.result === "APPLIED" ? "OPERATION_APPLIED" : "OPERATION_FAILED", operation.id, { attemptId: input.attemptId, kind: operation.kind });
      return { ignored: false, replayed: false, line: withoutCredentials(await this.lineView(tx, scope, operation.line_id)) };
    });
  }
}
