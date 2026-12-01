import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";
import { assertHotelRoomAccessLabEnvironment, createHotelRoomAccessLab } from "./service.js";
import { FakeLockBank, SimulatedLockUnavailable, type SimulatedLockOperation } from "./fake-lock-bank.js";
import type { LabEnvironment } from "./model.js";

const localUrl = "postgresql://hotel_lab:synthetic-test-password@127.0.0.1:55439/pingo_hotel_room_access_lab_test";
const validEnvironment = (): LabEnvironment => ({
  NODE_ENV: "test", HOTEL_ROOM_ACCESS_LAB: "1", DATABASE_URL: localUrl,
  HOTEL_ROOM_ACCESS_LAB_DATABASE_URL: localUrl,
});

test("laboratory requires its explicit test identity and identical dedicated database URLs", () => {
  assert.equal(assertHotelRoomAccessLabEnvironment(validEnvironment()), localUrl);
  for (const variation of [
    { NODE_ENV: "production" }, { NODE_ENV: undefined },
    { HOTEL_ROOM_ACCESS_LAB: "true" }, { HOTEL_ROOM_ACCESS_LAB: undefined },
    { DATABASE_URL: undefined }, { HOTEL_ROOM_ACCESS_LAB_DATABASE_URL: undefined },
    { DATABASE_URL: localUrl.replace("55439", "55440") },
  ]) {
    assert.throws(() => assertHotelRoomAccessLabEnvironment({ ...validEnvironment(), ...variation }));
  }
});

test("remote, production, malformed and connection-redirecting URLs are rejected before a client can be built", async () => {
  for (const url of [
    "postgresql://hotel_lab:synthetic-test-password@production.example.invalid:5432/pingo_hotel_room_access_lab_test",
    "postgresql://hotel_lab:synthetic-test-password@127.0.0.1:55439/production",
    "postgresql://hotel_lab:synthetic-test-password@127.0.0.1:55439/pingo_hotel_room_access_lab_test_extra",
    `${localUrl}?host=production.example.invalid`, `${localUrl}?schema=production`,
    `${localUrl}?options=-chost%3Dproduction.example.invalid`,
    `${localUrl}#ignored-fragment`,
    "https://127.0.0.1/pingo_hotel_room_access_lab_test", "not-a-url",
  ]) {
    const env = { ...validEnvironment(), DATABASE_URL: url, HOTEL_ROOM_ACCESS_LAB_DATABASE_URL: url };
    const safeError = (error: unknown) => error instanceof Error &&
      /LAB_/.test(error.message) && !error.message.includes("synthetic-test-password");
    assert.throws(() => assertHotelRoomAccessLabEnvironment(env), safeError);
    await assert.rejects(createHotelRoomAccessLab(env), safeError);
  }
});

test("provider configuration and worker activation are rejected without exposing their values", () => {
  for (const key of ["STRIPE_SECRET_KEY", "TTLOCK_CLIENT_SECRET", "CHANNEX_API_KEY", "TWILIO_AUTH_TOKEN", "RESEND_API_KEY"]) {
    assert.throws(() => assertHotelRoomAccessLabEnvironment({ ...validEnvironment(), [key]: "sensitive-placeholder" }), error =>
      error instanceof Error && error.message === "LAB_PROVIDER_CONFIGURATION_FORBIDDEN" && !error.message.includes("sensitive-placeholder"));
  }
  for (const key of ["WORKER_ENABLED", "RESERVATION_WORKER_ENABLED", "RUN_WORKERS", "WORKER_ID", "NODE_TEST_WORKER_ID_EXTRA"]) {
    assert.throws(() => assertHotelRoomAccessLabEnvironment({ ...validEnvironment(), [key]: "true" }), /LAB_WORKER_CONFIGURATION_FORBIDDEN/);
  }
  assert.equal(assertHotelRoomAccessLabEnvironment({ ...validEnvironment(), NODE_TEST_WORKER_ID: "1" }), localUrl);
  assert.throws(() => assertHotelRoomAccessLabEnvironment({ ...validEnvironment(), NODE_TEST_WORKER_ID: "true" }), /LAB_WORKER_CONFIGURATION_FORBIDDEN/);
});

function importsIn(source: string, filename: string): string[] {
  const imports: string[] = [];
  const file = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node): void {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      imports.push(node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      const target = node.arguments[0];
      if (target && ts.isStringLiteral(target)) imports.push(target.text);
      else imports.push("COMPUTED_MODULE_IMPORT");
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return imports;
}

test("lab dependency boundary contains no provider, application Prisma singleton, routes or workers", () => {
  const labDirectory = dirname(fileURLToPath(import.meta.url));
  const allowed = new Set([
    "node:crypto", "node:fs", "node:fs/promises", "node:path", "node:url",
    "@prisma/client", "./model", "./model.js",
  ]);
  for (const name of ["model.ts", "service.ts", "fake-lock-bank.ts"]) {
    const filename = join(labDirectory, name);
    for (const dependency of importsIn(readFileSync(filename, "utf8"), filename)) {
      assert.ok(allowed.has(dependency), `${name} imports outside the lab boundary: ${dependency}`);
    }
  }
  // Adding this laboratory cannot make it executable from the existing API or
  // worker dependency graph. Test files and the explicit local harness are separate.
  function inspect(directory: string): void {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const filename = join(directory, entry.name);
      if (filename === labDirectory) continue;
      if (entry.isDirectory()) inspect(filename);
      else if (/\.(?:[cm]?js|tsx?)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
        for (const dependency of importsIn(readFileSync(filename, "utf8"), filename)) {
          assert.ok(!dependency.includes("hotel-room-access-lab"), `${filename} mounts the laboratory`);
        }
      }
    }
  }
  inspect(resolve(labDirectory, ".."));
});

const issueOperation = (): SimulatedLockOperation => ({
  id: "lab-operation-issue-1", kind: "ISSUE", roomId: "lab-room-101", assignmentId: "lab-assignment-1",
  credentialId: "lab-credential-1", startsAt: "2030-06-01T15:00:00.000Z", endsAt: "2030-06-02T11:00:00.000Z",
});

test("simulated lock distinguishes offline uncertainty from applied revocation and never resurrects a revoked ID", () => {
  const bank = new FakeLockBank();
  const issue = issueOperation();
  const receipt = bank.execute(issue);
  assert.ok(receipt.credential);
  assert.equal(receipt.credential.id, issue.credentialId);
  assert.deepEqual(bank.execute(issue), receipt);
  assert.equal(bank.appliedOperations.length, 1, "same provider command applies only once");
  const duringStay = new Date("2030-06-01T16:00:00.000Z");
  assert.equal(bank.accepts(issue.roomId, receipt.credential.token, duringStay), true);
  assert.equal(bank.accepts("lab-room-102", receipt.credential.token, duringStay), false);
  assert.equal(bank.accepts(issue.roomId, receipt.credential.token, new Date(Date.parse(issue.startsAt) - 1)), false);
  assert.equal(bank.accepts(issue.roomId, receipt.credential.token, new Date(issue.endsAt)), false);

  const revoke = { ...issue, id: "lab-operation-revoke-1", kind: "REVOKE" as const };
  bank.setOnline(issue.roomId, false);
  assert.throws(() => bank.execute(revoke), SimulatedLockUnavailable);
  assert.equal(bank.accepts(issue.roomId, receipt.credential.token, duringStay), true,
    "offline lock can still accept its installed token; software invalidation is insufficient");
  bank.setOnline(issue.roomId, true);
  assert.equal(bank.execute(revoke).result, "APPLIED");
  assert.equal(bank.accepts(issue.roomId, receipt.credential.token, duringStay), false);
  bank.execute(issue); // A cached receipt must never re-apply its previous side effect.
  assert.equal(bank.accepts(issue.roomId, receipt.credential.token, duringStay), false);
  assert.throws(() => bank.execute({ ...issue, id: "lab-operation-replayed-issue" }), /ALREADY_REVOKED/);
  assert.equal(bank.appliedOperations.length, 2);
  assert.throws(() => bank.execute({ ...issue, roomId: "lab-room-102" }), /KEY_REUSED/);
});

test("revoking an as-yet-unseen simulated credential tombstones it against an out-of-order issue", () => {
  const bank = new FakeLockBank();
  const issue = issueOperation();
  bank.execute({ ...issue, id: "lab-operation-revoke-first", kind: "REVOKE" });
  assert.throws(() => bank.execute(issue), /ALREADY_REVOKED/);
  assert.equal(bank.appliedOperations.length, 1);
});

test("simulated provider receipt recovery never dispatches an unknown or a known command", () => {
  const bank = new FakeLockBank(), operation = issueOperation();
  assert.equal(bank.getReceipt(operation.id), null);
  assert.equal(bank.appliedOperations.length, 0);
  const applied = bank.execute(operation);
  assert.deepEqual(bank.getReceipt(operation.id), applied);
  assert.equal(bank.appliedOperations.length, 1);
});
