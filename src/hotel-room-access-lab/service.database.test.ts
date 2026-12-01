import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createHotelRoomAccessLab } from "./service.js";
import { HotelRoomAccessLabError, type LabBookingInput, type LabScope, type LabOperation } from "./model.js";
import { FakeLockBank, SimulatedLockUnavailable } from "./fake-lock-bank.js";

const ARRIVAL = "2030-06-01T15:00:00.000Z";
const DEPARTURE = "2030-06-02T11:00:00.000Z";
const id = () => randomUUID();
const errorCode = (code: string) => (error: unknown) =>
  error instanceof HotelRoomAccessLabError && error.code === code;

// This test deliberately does not load .env or fall back to an application DB.
// The explicit local PostgreSQL harness supplies both equal database URLs.
test("persisted hotel room access: distinct rooms, release gates, races and device revocation", { timeout: 90_000 }, async t => {
  let now = new Date(ARRIVAL);
  const lab = await createHotelRoomAccessLab(process.env, () => new Date(now));
  t.after(async () => lab.close());
  await lab.init();

  async function fixture(options: { precheckin?: boolean; eligible?: boolean } = {}) {
    now = new Date(ARRIVAL);
    const scope: LabScope = { organizationId: id(), hotelId: id() };
    const categoryId = id();
    const rooms = [id(), id(), id()] as const;
    const lines = [id(), id()] as const;
    for (const [index, roomId] of rooms.entries()) {
      await lab.createRoom(scope, { requestId: id(), roomId, categoryId, label: String(101 + index) });
    }
    const input: LabBookingInput = {
      requestId: id(), bookingId: id(), reference: `SYNTHETIC-${id()}`, eligible: options.eligible ?? true,
      lines: lines.map(lineId => ({ lineId, categoryId, arrivalAt: ARRIVAL, departureAt: DEPARTURE, guestCount: 2 })),
    };
    const created = await lab.createDirectBooking(scope, input);
    if (options.precheckin !== false) {
      await lab.completePreCheckin(scope, input.bookingId, { requestId: id(), expectedVersion: created.version });
    }
    for (const [index, lineId] of lines.entries()) {
      const line = await lab.getLine(scope, lineId);
      await lab.assignRoom(scope, lineId, { requestId: id(), expectedVersion: line.version, roomId: rooms[index]! });
    }
    const result = { scope, categoryId, rooms, lines, bookingId: input.bookingId, input, bank: new FakeLockBank() };
    await ready(result, lines[0]);
    return result;
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  async function ready(f: Pick<Fixture, "scope">, lineId: string) {
    const line = await lab.getLine(f.scope, lineId);
    assert.ok(line.roomId); assert.ok(line.assignmentId);
    const room = await lab.getRoom(f.scope, line.roomId);
    return lab.setRoomReadiness(f.scope, room.id, {
      requestId: id(), expectedVersion: room.version, assignmentId: line.assignmentId, state: "READY",
    });
  }
  async function move(f: Fixture, lineId: string, roomId: string) {
    const line = await lab.getLine(f.scope, lineId);
    return lab.assignRoom(f.scope, lineId, { requestId: id(), expectedVersion: line.version, roomId });
  }
  async function release(f: Fixture, lineId: string) {
    const line = await lab.getLine(f.scope, lineId);
    return lab.requestRelease(f.scope, lineId, { requestId: id(), expectedVersion: line.version });
  }
  async function blocked(f: Fixture, lineId: string) {
    await assert.rejects(release(f, lineId), errorCode("LAB_RELEASE_BLOCKED"));
    assert.equal((await lab.getLine(f.scope, lineId)).credential, null);
  }
  async function operations(f: Fixture, kind: LabOperation["kind"], lineId?: string) {
    return (await lab.getOperations(f.scope)).filter(operation =>
      operation.kind === kind && (!lineId || operation.lineId === lineId));
  }
  async function pendingOperation(f: Fixture, kind: LabOperation["kind"], lineId: string) {
    const pending = (await operations(f, kind, lineId)).filter(operation =>
      operation.status === "QUEUED" || operation.status === "CLAIMED" || operation.status === "FAILED");
    assert.equal(pending.length, 1, `exactly one pending ${kind} for this line`);
    return pending[0]!;
  }
  async function apply(f: Fixture, operation: LabOperation) {
    const claim = await lab.claimOperation(f.scope, operation.id);
    const receipt = f.bank.execute(claim.operation);
    await lab.acknowledgeOperation(f.scope, operation.id, { attemptId: claim.attemptId, ...receipt });
    return { claim, receipt };
  }
  async function issue(f: Fixture, lineId: string) {
    await release(f, lineId);
    await apply(f, await pendingOperation(f, "ISSUE", lineId));
    const line = await lab.getLine(f.scope, lineId);
    assert.equal(line.state, "RELEASED"); assert.ok(line.credential); assert.ok(line.roomId);
    assert.equal(f.bank.accepts(line.roomId, line.credential.token, now), true);
    return line.credential;
  }
  async function extraBooking(f: Fixture) {
    const lineId = id(), bookingId = id();
    await lab.createDirectBooking(f.scope, { requestId: id(), bookingId, reference: `SYNTHETIC-${id()}`, eligible: true,
      lines: [{ lineId, categoryId: f.categoryId, arrivalAt: ARRIVAL, departureAt: DEPARTURE, guestCount: 1 }],
    });
    return { lineId, bookingId };
  }

  await t.test("pre-check-in persists before arrival; same-category rooms release independently only when ready", async () => {
    const f = await fixture({ precheckin: false });
    now = new Date("2030-06-01T14:00:00.000Z");
    const booking = await lab.getBooking(f.scope, f.bookingId);
    assert.equal(booking.source, "DIRECT_BOOKING"); assert.equal(booking.synthetic, true);
    assert.equal(booking.lines.length, 2);
    assert.notEqual(booking.lines[0]!.assignmentId, booking.lines[1]!.assignmentId);
    assert.deepEqual(new Set(booking.lines.map(line => line.roomId)), new Set(f.rooms.slice(0, 2)));
    await blocked(f, f.lines[0]);
    await lab.completePreCheckin(f.scope, f.bookingId, { requestId: id(), expectedVersion: booking.version });
    assert.equal((await lab.getBooking(f.scope, f.bookingId)).precheckinComplete, true);
    assert.equal((await lab.getLine(f.scope, f.lines[0])).state, "BEFORE_WINDOW");
    assert.equal((await lab.getLine(f.scope, f.lines[1])).state, "WAITING_CLEANING");
    await blocked(f, f.lines[0]); await blocked(f, f.lines[1]);
    assert.equal((await lab.getOperations(f.scope)).length, 0);
    assert.equal(f.bank.appliedOperations.length, 0);

    now = new Date(ARRIVAL); // The arrival boundary is inclusive.
    await release(f, f.lines[0]);
    assert.equal((await lab.getLine(f.scope, f.lines[0])).state, "PREPARING");
    assert.equal((await lab.getLine(f.scope, f.lines[0])).credential, null, "queueing is not delivery");
    await apply(f, await pendingOperation(f, "ISSUE", f.lines[0]));
    assert.equal((await lab.getLine(f.scope, f.lines[0])).state, "RELEASED");
    await blocked(f, f.lines[1]);
    assert.equal((await operations(f, "ISSUE", f.lines[1])).length, 0);

    await ready(f, f.lines[1]);
    const second = await issue(f, f.lines[1]);
    const first = await lab.getLine(f.scope, f.lines[0]);
    assert.ok(first.credential); assert.notEqual(second.token, first.credential.token);
    assert.equal(f.bank.accepts(f.rooms[0], second.token, now), false);
    assert.equal(f.bank.accepts(f.rooms[1], first.credential.token, now), false);
  });

  await t.test("booking and release retries are durable and concurrent commands cannot issue twice", async () => {
    const f = await fixture();
    const [bookingA, bookingB] = await Promise.all([
      lab.createDirectBooking(f.scope, f.input), lab.createDirectBooking(f.scope, f.input),
    ]);
    assert.equal(bookingA.id, f.bookingId); assert.equal(bookingB.id, f.bookingId);
    assert.equal(bookingA.replayed, true); assert.equal(bookingB.replayed, true);
    await assert.rejects(lab.createDirectBooking(f.scope, { ...f.input, reference: "CHANGED" }), errorCode("LAB_REQUEST_CONFLICT"));
    const before = await lab.getLine(f.scope, f.lines[0]);
    const input = { requestId: id(), expectedVersion: before.version };
    const [one, two] = await Promise.all([
      lab.requestRelease(f.scope, before.id, input), lab.requestRelease(f.scope, before.id, input),
    ]);
    assert.deepEqual([one.replayed, two.replayed].sort(), [false, true]);
    assert.equal(one.operationId, two.operationId);
    assert.equal((await operations(f, "ISSUE", before.id)).length, 1);
    await assert.rejects(lab.requestRelease(f.scope, before.id, { ...input, expectedVersion: before.version + 100 }), errorCode("LAB_REQUEST_CONFLICT"));
    const operation = await pendingOperation(f, "ISSUE", before.id);
    const [claimA, claimB] = await Promise.all([
      lab.claimOperation(f.scope, operation.id), lab.claimOperation(f.scope, operation.id),
    ]);
    assert.equal(claimA.attemptId, claimB.attemptId, "lost response retries keep the same device command");
    const receipt = f.bank.execute(claimA.operation);
    assert.deepEqual(f.bank.execute(claimB.operation), receipt);
    await Promise.all([
      lab.acknowledgeOperation(f.scope, operation.id, { attemptId: claimA.attemptId, ...receipt }),
      lab.acknowledgeOperation(f.scope, operation.id, { attemptId: claimB.attemptId, ...receipt }),
    ]);
    assert.equal(f.bank.appliedOperations.length, 1);
    assert.equal((await lab.getLine(f.scope, before.id)).state, "RELEASED");

    await ready(f, f.lines[1]);
    const other = await lab.getLine(f.scope, f.lines[1]);
    const results = await Promise.allSettled([
      lab.requestRelease(f.scope, other.id, { requestId: id(), expectedVersion: other.version }),
      lab.requestRelease(f.scope, other.id, { requestId: id(), expectedVersion: other.version }),
    ]);
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    const rejected = results.find(result => result.status === "rejected");
    assert.ok(rejected && rejected.status === "rejected");
    assert.ok(errorCode("LAB_VERSION_CONFLICT")(rejected.reason));
    assert.equal((await operations(f, "ISSUE", other.id)).length, 1);
  });

  await t.test("organization and hotel scopes fence every lookup, mutation, worker claim and callback", async () => {
    const f = await fixture();
    await release(f, f.lines[0]);
    const operation = await pendingOperation(f, "ISSUE", f.lines[0]);
    const claim = await lab.claimOperation(f.scope, operation.id);
    const receipt = f.bank.execute(claim.operation);
    for (const wrongScope of [
      { ...f.scope, organizationId: id() }, { ...f.scope, hotelId: id() },
    ]) {
      await assert.rejects(lab.getBooking(wrongScope, f.bookingId), errorCode("LAB_NOT_FOUND"));
      await assert.rejects(lab.getLine(wrongScope, f.lines[0]), errorCode("LAB_NOT_FOUND"));
      await assert.rejects(lab.getRoom(wrongScope, f.rooms[0]), errorCode("LAB_NOT_FOUND"));
      await assert.rejects(lab.assignRoom(wrongScope, f.lines[0], { requestId: id(), expectedVersion: 0, roomId: f.rooms[2] }), errorCode("LAB_NOT_FOUND"));
      await assert.rejects(lab.claimOperation(wrongScope, operation.id), errorCode("LAB_NOT_FOUND"));
      await assert.rejects(lab.acknowledgeOperation(wrongScope, operation.id, { attemptId: claim.attemptId, ...receipt }), errorCode("LAB_NOT_FOUND"));
      assert.deepEqual(await lab.getOperations(wrongScope), []);
    }
    assert.equal((await lab.getLine(f.scope, f.lines[0])).credential, null);
    await lab.acknowledgeOperation(f.scope, operation.id, { attemptId: claim.attemptId, ...receipt });
    assert.equal((await lab.getLine(f.scope, f.lines[0])).state, "RELEASED");
    const foreign = await fixture();
    await assert.rejects(move(f, f.lines[1], foreign.rooms[2]), errorCode("LAB_NOT_FOUND"));
  });

  await t.test("two lines cannot share an occupied room and competing bookings cannot win the same free room", async () => {
    const f = await fixture();
    await assert.rejects(move(f, f.lines[1], f.rooms[0]), errorCode("LAB_ROOM_OVERLAP"));
    assert.equal((await lab.getLine(f.scope, f.lines[1])).roomId, f.rooms[1]);
    const a = await extraBooking(f), b = await extraBooking(f);
    const outcomes = await Promise.allSettled([move(f, a.lineId, f.rooms[2]), move(f, b.lineId, f.rooms[2])]);
    assert.equal(outcomes.filter(result => result.status === "fulfilled").length, 1);
    const rejection = outcomes.find(result => result.status === "rejected");
    assert.ok(rejection && rejection.status === "rejected");
    assert.ok(errorCode("LAB_ROOM_OVERLAP")(rejection.reason));
    const rooms = await Promise.all([lab.getLine(f.scope, a.lineId), lab.getLine(f.scope, b.lineId)]);
    assert.equal(rooms.filter(line => line.roomId === f.rooms[2]).length, 1);
  });

  await t.test("readiness evidence must match the current room version and assignment turnover", async () => {
    const f = await fixture();
    const oldLine = await lab.getLine(f.scope, f.lines[0]); assert.ok(oldLine.assignmentId);
    const oldRoom = await lab.getRoom(f.scope, f.rooms[0]);
    await assert.rejects(lab.setRoomReadiness(f.scope, oldRoom.id, {
      requestId: id(), expectedVersion: oldRoom.version - 1, assignmentId: oldLine.assignmentId, state: "READY",
    }), errorCode("LAB_VERSION_CONFLICT"));
    const otherLine = await lab.getLine(f.scope, f.lines[1]); assert.ok(otherLine.assignmentId);
    const otherRoom = await lab.getRoom(f.scope, f.rooms[1]);
    await assert.rejects(lab.setRoomReadiness(f.scope, otherRoom.id, {
      requestId: id(), expectedVersion: otherRoom.version, assignmentId: oldLine.assignmentId, state: "READY",
    }), errorCode("LAB_ASSIGNMENT_MISMATCH"));
    await move(f, f.lines[0], f.rooms[2]);
    const retiredRoom = await lab.getRoom(f.scope, f.rooms[0]);
    await assert.rejects(lab.setRoomReadiness(f.scope, retiredRoom.id, {
      requestId: id(), expectedVersion: retiredRoom.version, assignmentId: oldLine.assignmentId, state: "READY",
    }), errorCode("LAB_ASSIGNMENT_MISMATCH"));
    assert.equal((await lab.getLine(f.scope, f.lines[0])).state, "WAITING_CLEANING");
    await blocked(f, f.lines[0]); await blocked(f, f.lines[1]);
    assert.equal((await lab.getOperations(f.scope)).length, 0);
  });

  await t.test("reassignment hides the old token immediately, quarantines the old room and requires revoke ACK", async () => {
    const f = await fixture();
    const oldCredential = await issue(f, f.lines[0]);
    const beforeMove = await lab.getLine(f.scope, f.lines[0]);
    const deliveryRetry = { requestId: id(), expectedVersion: beforeMove.version };
    await lab.requestRelease(f.scope, f.lines[0], deliveryRetry);
    const moved = await move(f, f.lines[0], f.rooms[2]);
    assert.equal(moved.credential, null); assert.equal(moved.pendingRevocation, true);
    assert.equal(moved.state, "WAITING_REVOCATION");
    assert.equal((await lab.getRoom(f.scope, f.rooms[0])).quarantined, true);
    assert.equal(f.bank.accepts(f.rooms[0], oldCredential.token, now), true,
      "software removal is not evidence that the simulated device already revoked");
    const retry = await lab.requestRelease(f.scope, f.lines[0], deliveryRetry);
    assert.equal(retry.replayed, true); assert.equal(retry.credential, null,
      "stored command responses must not replay an obsolete secret");
    await ready(f, f.lines[0]); await blocked(f, f.lines[0]);
    assert.equal((await operations(f, "ISSUE", f.lines[0])).length, 1);
    const another = await extraBooking(f);
    await assert.rejects(move(f, another.lineId, f.rooms[0]), errorCode("LAB_ROOM_QUARANTINED"));
    const revoke = await pendingOperation(f, "REVOKE", f.lines[0]);
    const claim = await lab.claimOperation(f.scope, revoke.id);
    const receipt = f.bank.execute(claim.operation);
    assert.equal(f.bank.accepts(f.rooms[0], oldCredential.token, now), false);
    assert.equal((await lab.getLine(f.scope, f.lines[0])).pendingRevocation, true, "device result needs persisted ACK");
    await lab.acknowledgeOperation(f.scope, revoke.id, { attemptId: claim.attemptId, ...receipt });
    assert.equal((await lab.getRoom(f.scope, f.rooms[0])).quarantined, false);
    await move(f, another.lineId, f.rooms[0]);
    const replacement = await issue(f, f.lines[0]);
    assert.notEqual(replacement.id, oldCredential.id);
    assert.equal(f.bank.accepts(f.rooms[2], replacement.token, now), true);
    assert.equal(f.bank.accepts(f.rooms[0], oldCredential.token, now), false);
    assert.equal(f.bank.accepts(f.rooms[0], replacement.token, now), false);
  });

  await t.test("offline revoke remains physically uncertain and blocks replacement and old-room reuse until recovered", async () => {
    const f = await fixture();
    const oldCredential = await issue(f, f.lines[0]);
    await move(f, f.lines[0], f.rooms[2]); await ready(f, f.lines[0]);
    f.bank.setOnline(f.rooms[0], false);
    const revoke = await pendingOperation(f, "REVOKE", f.lines[0]);
    const claim = await lab.claimOperation(f.scope, revoke.id);
    assert.throws(() => f.bank.execute(claim.operation), SimulatedLockUnavailable);
    // A timeout has no ACK: it must not be reported as a definitive failure or success.
    const pending = await lab.getLine(f.scope, f.lines[0]);
    assert.equal(pending.state, "WAITING_REVOCATION"); assert.equal(pending.pendingRevocation, true);
    assert.equal(pending.credential, null);
    assert.equal((await lab.getRoom(f.scope, f.rooms[0])).quarantined, true);
    assert.equal(f.bank.accepts(f.rooms[0], oldCredential.token, now), true);
    await blocked(f, f.lines[0]);
    await assert.rejects(move(f, f.lines[1], f.rooms[0]), errorCode("LAB_ROOM_QUARANTINED"));
    assert.equal((await operations(f, "ISSUE", f.lines[0])).length, 1);
    const recovery = await lab.claimOperation(f.scope, revoke.id);
    assert.equal(recovery.attemptId, claim.attemptId);
    assert.equal(recovery.operation.status, "CLAIMED");
    f.bank.setOnline(f.rooms[0], true);
    const receipt = f.bank.execute(recovery.operation);
    await lab.acknowledgeOperation(f.scope, revoke.id, { attemptId: recovery.attemptId, ...receipt });
    assert.equal(f.bank.accepts(f.rooms[0], oldCredential.token, now), false);
    assert.equal((await lab.getLine(f.scope, f.lines[0])).pendingRevocation, false);
    await issue(f, f.lines[0]);
  });

  await t.test("cancelling one line preserves the other; cancelling the booking retires every remaining access", async () => {
    const f = await fixture(); await ready(f, f.lines[1]);
    const first = await issue(f, f.lines[0]), second = await issue(f, f.lines[1]);
    let line = await lab.getLine(f.scope, f.lines[0]);
    await lab.cancelLine(f.scope, line.id, { requestId: id(), expectedVersion: line.version });
    line = await lab.getLine(f.scope, line.id);
    assert.equal(line.state, "CANCELLED"); assert.equal(line.credential, null); assert.equal(line.pendingRevocation, true);
    assert.equal((await lab.getBooking(f.scope, f.bookingId)).status, "ACTIVE");
    assert.equal((await lab.getLine(f.scope, f.lines[1])).credential?.token, second.token);
    await apply(f, await pendingOperation(f, "REVOKE", f.lines[0]));
    assert.equal(f.bank.accepts(f.rooms[0], first.token, now), false);
    assert.equal(f.bank.accepts(f.rooms[1], second.token, now), true);

    const booking = await lab.getBooking(f.scope, f.bookingId);
    const command = { requestId: id(), expectedVersion: booking.version };
    await lab.cancelBooking(f.scope, booking.id, command);
    const cancelled = await lab.getBooking(f.scope, booking.id);
    assert.equal(cancelled.status, "CANCELLED");
    assert.ok(cancelled.lines.every(item => item.state === "CANCELLED" && item.credential === null));
    await blocked(f, f.lines[1]);
    await apply(f, await pendingOperation(f, "REVOKE", f.lines[1]));
    assert.equal(f.bank.accepts(f.rooms[1], second.token, now), false);
    const retried = await lab.cancelBooking(f.scope, booking.id, command);
    assert.equal(retried.replayed, true); assert.ok(retried.lines.every(item => item.credential === null));
    assert.equal((await operations(f, "REVOKE")).length, 2);
  });

  for (const transition of ["reassign", "cancel"] as const) {
    await t.test(`late device ISSUE after ${transition} is compensated, never delivered, and cannot bypass the revoke barrier`, async () => {
      const f = await fixture();
      await release(f, f.lines[0]);
      const operation = await pendingOperation(f, "ISSUE", f.lines[0]);
      const claim = await lab.claimOperation(f.scope, operation.id);
      const receipt = f.bank.execute(claim.operation); assert.ok(receipt.credential);
      // The device has applied the ISSUE, while its response is delayed.
      assert.equal(f.bank.accepts(f.rooms[0], receipt.credential.token, now), true);
      if (transition === "reassign") await move(f, f.lines[0], f.rooms[2]);
      else {
        const line = await lab.getLine(f.scope, f.lines[0]);
        await lab.cancelLine(f.scope, line.id, { requestId: id(), expectedVersion: line.version });
      }
      assert.equal((await lab.getLine(f.scope, f.lines[0])).credential, null);
      assert.equal((await lab.getRoom(f.scope, f.rooms[0])).quarantined, true);
      const revokeBeforeAck = await pendingOperation(f, "REVOKE", f.lines[0]);
      await assert.rejects(lab.claimOperation(f.scope, revokeBeforeAck.id), errorCode("LAB_DEPENDENCY_PENDING"));
      await lab.acknowledgeOperation(f.scope, operation.id, { attemptId: claim.attemptId, ...receipt });
      await lab.acknowledgeOperation(f.scope, operation.id, { attemptId: claim.attemptId, ...receipt });
      const afterLateAck = await lab.getLine(f.scope, f.lines[0]);
      assert.equal(afterLateAck.credential, null); assert.equal(afterLateAck.pendingRevocation, true);
      const revokes = await operations(f, "REVOKE", f.lines[0]);
      assert.equal(revokes.length, 1, "duplicate late ACKs converge to one compensating revoke");
      assert.equal(revokes[0]!.credentialId, receipt.credential.id);
      await apply(f, revokes[0]!);
      assert.equal(f.bank.accepts(f.rooms[0], receipt.credential.token, now), false);
      f.bank.execute(claim.operation);
      assert.equal(f.bank.accepts(f.rooms[0], receipt.credential.token, now), false, "replayed ISSUE cannot resurrect a retired ID");
      assert.equal((await lab.getRoom(f.scope, f.rooms[0])).quarantined, false);
      if (transition === "reassign") {
        await ready(f, f.lines[0]); await issue(f, f.lines[0]);
      } else assert.equal((await lab.getLine(f.scope, f.lines[0])).state, "CANCELLED");
    });
  }

  for (const transition of ["reassign", "cancel booking"] as const) {
    await t.test(`a restarted worker reconciles a lost ISSUE receipt after ${transition} without reissuing the credential`, async () => {
      const f = await fixture();
      await release(f, f.lines[0]);
      // A separate worker owns the original dispatch. Its attempt identifier
      // never escapes this block; recovery must obtain it from persistence.
      {
        const workerBeforeCrash = await createHotelRoomAccessLab(process.env, () => new Date(now));
        try {
          const queued = (await workerBeforeCrash.getOperations(f.scope)).find(operation => operation.kind === "ISSUE");
          assert.ok(queued);
          const originalDispatch = await workerBeforeCrash.claimOperation(f.scope, queued.id);
          f.bank.execute(originalDispatch.operation);
          // The worker loses the provider response and exits before any ACK.
        } finally { await workerBeforeCrash.close(); }
      }
      if (transition === "reassign") await move(f, f.lines[0], f.rooms[2]);
      else {
        const booking = await lab.getBooking(f.scope, f.bookingId);
        await lab.cancelBooking(f.scope, booking.id, { requestId: id(), expectedVersion: booking.version });
      }
      const restarted = await createHotelRoomAccessLab(process.env, () => new Date(now));
      try {
        const beforeRecovery = await restarted.getOperations(f.scope);
        const uncertainIssue = beforeRecovery.find(operation => operation.kind === "ISSUE" && operation.status === "CLAIMED");
        assert.ok(uncertainIssue);
        await assert.rejects(restarted.claimOperation(f.scope, uncertainIssue.id), errorCode("LAB_RELEASE_BLOCKED"));
        const reconciliation = await restarted.recoverOperation(f.scope, uncertainIssue.id);
        assert.equal(reconciliation.mode, "RECONCILE");
        assert.equal(reconciliation.operation.id, uncertainIssue.id);
        assert.deepEqual(await restarted.getOperations(f.scope), beforeRecovery, "read-only recovery cannot dispatch or replace an attempt");
        const existingReceipt = f.bank.getReceipt(reconciliation.operation.id);
        assert.ok(existingReceipt?.credential, "simulated device receipt survived independently of the crashed worker");
        assert.equal(f.bank.appliedOperations.filter(operation => operation.kind === "ISSUE").length, 1);
        await restarted.acknowledgeOperation(f.scope, reconciliation.operation.id, {
          attemptId: reconciliation.attemptId, ...existingReceipt,
        });
        const blockedLine = await restarted.getLine(f.scope, f.lines[0]);
        assert.equal(blockedLine.credential, null); assert.equal(blockedLine.pendingRevocation, true);
        const compensate = (await restarted.getOperations(f.scope)).filter(operation => operation.kind === "REVOKE");
        assert.equal(compensate.length, 1);
        const revocation = await restarted.claimOperation(f.scope, compensate[0]!.id);
        const receipt = f.bank.execute(revocation.operation);
        await restarted.acknowledgeOperation(f.scope, revocation.operation.id, { attemptId: revocation.attemptId, ...receipt });
        assert.equal(f.bank.accepts(f.rooms[0], existingReceipt.credential.token, now), false);
        assert.equal((await restarted.getRoom(f.scope, f.rooms[0])).quarantined, false);
        assert.equal((await restarted.getLine(f.scope, f.lines[0])).credential, null);
        await assert.rejects(restarted.recoverOperation(f.scope, uncertainIssue.id), errorCode("LAB_OPERATION_NOT_IN_FLIGHT"));
        assert.equal(f.bank.appliedOperations.filter(operation => operation.kind === "ISSUE").length, 1,
          "reconciliation must use receipt lookup, never issue again after assignment/cancellation changed");
      } finally { await restarted.close(); }
    });
  }

  await t.test("quarantine from a prior stay also fences a subsequent stay already assigned to that physical room", async () => {
    for (const nextStayState of ["QUEUED", "RELEASED"] as const) {
      const f = await fixture();
      await release(f, f.lines[0]);
      const firstIssue = await pendingOperation(f, "ISSUE", f.lines[0]);
      const firstClaim = await lab.claimOperation(f.scope, firstIssue.id);
      const firstReceipt = f.bank.execute(firstClaim.operation); assert.ok(firstReceipt.credential);
      const nextBookingId = id(), nextLineId = id();
      const nextBooking = await lab.createDirectBooking(f.scope, {
        requestId: id(), bookingId: nextBookingId, reference: `SYNTHETIC-${id()}`, eligible: true,
        lines: [{ lineId: nextLineId, categoryId: f.categoryId, arrivalAt: DEPARTURE,
          departureAt: "2030-06-03T11:00:00.000Z", guestCount: 1 }],
      });
      await lab.completePreCheckin(f.scope, nextBookingId, { requestId: id(), expectedVersion: nextBooking.version });
      await move(f, nextLineId, f.rooms[0]);
      now = new Date(DEPARTURE); // Adjacent stays do not overlap.
      assert.equal(f.bank.accepts(f.rooms[0], firstReceipt.credential.token, now), false,
        "the previous token has expired; this tests the quarantine contract, not live prior access");
      await ready(f, nextLineId);
      await release(f, nextLineId);
      const nextIssue = await pendingOperation(f, "ISSUE", nextLineId);
      if (nextStayState === "RELEASED") {
        await apply(f, nextIssue);
        assert.ok((await lab.getLine(f.scope, nextLineId)).credential);
      }

      // A's delayed callback arrives after B is assigned and ready. A room-level
      // barrier must apply to B even though B has no revocation of its own.
      await lab.acknowledgeOperation(f.scope, firstIssue.id, { attemptId: firstClaim.attemptId, ...firstReceipt });
      assert.equal((await lab.getRoom(f.scope, f.rooms[0])).quarantined, true);
      const next = await lab.getLine(f.scope, nextLineId);
      assert.equal(next.state, "WAITING_REVOCATION"); assert.equal(next.pendingRevocation, true);
      assert.equal(next.credential, null);
      assert.equal((await lab.getBooking(f.scope, nextBookingId)).lines[0]!.credential, null);
      assert.equal((await operations(f, "REVOKE", nextLineId)).length, 0);
      await blocked(f, nextLineId);
      if (nextStayState === "QUEUED") {
        await assert.rejects(lab.claimOperation(f.scope, nextIssue.id), errorCode("LAB_RELEASE_BLOCKED"));
      }
      await apply(f, await pendingOperation(f, "REVOKE", f.lines[0]));
      assert.equal((await lab.getRoom(f.scope, f.rooms[0])).quarantined, false);
      if (nextStayState === "QUEUED") await apply(f, nextIssue);
      const allowed = await lab.getLine(f.scope, nextLineId);
      assert.equal(allowed.state, "RELEASED"); assert.ok(allowed.credential);
      assert.equal(f.bank.accepts(f.rooms[0], allowed.credential.token, now), true);
      assert.equal(f.bank.accepts(f.rooms[0], firstReceipt.credential.token, now), false);
    }
  });

  await t.test("final delivery rechecks current readiness and the exact arrival/departure window after device ACK", async () => {
    const f = await fixture();
    const credential = await issue(f, f.lines[0]);
    now = new Date(Date.parse(ARRIVAL) - 1);
    assert.equal((await lab.getLine(f.scope, f.lines[0])).state, "BEFORE_WINDOW");
    assert.equal((await lab.getLine(f.scope, f.lines[0])).credential, null);
    now = new Date(DEPARTURE);
    assert.equal((await lab.getLine(f.scope, f.lines[0])).state, "EXPIRED");
    assert.equal((await lab.getLine(f.scope, f.lines[0])).credential, null);
    assert.equal(f.bank.accepts(f.rooms[0], credential.token, now), false);
    now = new Date(ARRIVAL);
    const line = await lab.getLine(f.scope, f.lines[0]); assert.ok(line.assignmentId);
    const room = await lab.getRoom(f.scope, f.rooms[0]);
    await lab.setRoomReadiness(f.scope, room.id, {
      requestId: id(), expectedVersion: room.version, assignmentId: line.assignmentId, state: "CLEANING",
    });
    assert.equal((await lab.getLine(f.scope, line.id)).state, "WAITING_REVOCATION");
    assert.equal((await lab.getLine(f.scope, line.id)).pendingRevocation, true);
    const deliveredBooking = await lab.getBooking(f.scope, f.bookingId);
    assert.equal(deliveredBooking.lines.find(item => item.id === line.id)?.credential, null);
    await apply(f, await pendingOperation(f, "REVOKE", line.id));
    assert.equal((await lab.getLine(f.scope, line.id)).state, "WAITING_CLEANING");
    assert.equal(f.bank.accepts(f.rooms[0], credential.token, now), false);
  });

  await t.test("room readiness cannot bypass incomplete pre-check-in or unmet eligibility requirements", async () => {
    const noPrecheckin = await fixture({ precheckin: false });
    assert.equal((await lab.getLine(noPrecheckin.scope, noPrecheckin.lines[0])).state, "PRECHECKIN_PENDING");
    await blocked(noPrecheckin, noPrecheckin.lines[0]);
    assert.equal((await lab.getOperations(noPrecheckin.scope)).length, 0);
    const ineligible = await fixture({ eligible: false });
    assert.equal((await lab.getLine(ineligible.scope, ineligible.lines[0])).state, "ELIGIBILITY_PENDING");
    await blocked(ineligible, ineligible.lines[0]);
    assert.equal((await lab.getOperations(ineligible.scope)).length, 0);
  });

  await t.test("the same persisted booking is readable through a fresh service instance", async () => {
    const f = await fixture();
    const credential = await issue(f, f.lines[0]);
    const second = await createHotelRoomAccessLab(process.env, () => new Date(now));
    try {
      const booking = await second.getBooking(f.scope, f.bookingId);
      assert.equal(booking.lines.length, 2);
      assert.equal(booking.lines.find(line => line.id === f.lines[0])?.credential?.id, credential.id);
      assert.equal(booking.lines.find(line => line.id === f.lines[1])?.credential, null);
      assert.equal((await second.getOperations(f.scope)).filter(operation => operation.status === "APPLIED").length, 1);
    } finally { await second.close(); }
  });
});
