import assert from "node:assert/strict";
import test from "node:test";
import { processOtaOperationalCommunications } from "./ota-operational-scan.service.js";
import type { deliverOtaOperationalCommunication } from "./ota-operational-guest.service.js";
import type { reconcileOtaOperationalDeliveryAttention } from "./ota-operational-attention.service.js";

const now = new Date("2026-10-03T18:00:00Z");
const env = {
  OTA_GUEST_EXTERNAL_MESSAGING_BLOCKED_PROVIDERS: "AIRBNB,BOOKING_COM",
} as NodeJS.ProcessEnv;

function row(id: string, source = "BookingCom") {
  return {
    id, source, externalProvider: "CHANNEX",
    propertyId: "prop", reservationNumber: "PG-SYNTHETIC", property: { organizationId: "org" },
    externalId: "11111111-1111-4111-8111-111111111111",
    // Crucial: an OTA communication must NOT depend on phone/email.
    guestEmail: null, guestPhone: null,
    checkIn: new Date(now.getTime() + 3600000),
    checkOut: new Date(now.getTime() + 24 * 3600000),
    guestAccessReleaseStatus: "RELEASED",
  };
}

function fixture(rows: ReturnType<typeof row>[]) {
  let queries = 0;
  const db: any = {
    reservation: {
      findMany: async ({ cursor, take }: any) => {
        queries++;
        const start = cursor ? rows.findIndex(r => r.id === cursor.id) + 1 : 0;
        return rows.slice(start, start + take);
      },
    },
  };
  const calls: string[] = [];
  const deliver = (async (_db: unknown, id: string, type: string) => {
    calls.push(id + ":" + type);
    return { ok: true, status: "SENT" };
  }) as typeof deliverOtaOperationalCommunication;
  const reconcile = (async () => "UNCHANGED") as typeof reconcileOtaOperationalDeliveryAttention;
  return { db, deliver, reconcile, calls, get queries() { return queries; } };
}

test("disabling OTA switch avoids all scans", async () => {
  const f = fixture([row("1")]);
  const result = await processOtaOperationalCommunications(f.db, {}, now, f.deliver, f.reconcile);
  assert.deepEqual(result, { candidates: 0, accepted: 0, blocked: 0 });
  assert.equal(f.queries, 0);
});

test("Airbnb and Booking.com without guest contact are scanned; Expedia remains untouched", async () => {
  const f = fixture([row("1", "BookingCom"), row("2", "Airbnb"), row("3", "Expedia")]);
  const result = await processOtaOperationalCommunications(f.db, env, now, f.deliver, f.reconcile);
  assert.deepEqual(result, { candidates: 2, accepted: 6, blocked: 0 });
  assert.equal(f.calls.length, 6);
  assert.ok(f.calls.includes("1:PRECHECKIN"));
  assert.ok(f.calls.includes("1:GUEST_ACCESS_PASSCODE"));
  assert.ok(f.calls.includes("2:PRECHECKIN"));
  assert.ok(f.calls.includes("2:GUEST_ACCESS_PASSCODE"));
  assert.ok(!f.calls.some(call => call.startsWith("3:")));
});

test("pagination visits every candidate across the first 100 rows and beyond", async () => {
  const rows = Array.from({ length: 101 }, (_, index) => row(String(index).padStart(4, "0")));
  const f = fixture(rows);
  const result = await processOtaOperationalCommunications(f.db, env, now, f.deliver, f.reconcile);
  assert.equal(result.candidates, 101);
  assert.equal(result.accepted, 303);
  assert.equal(f.queries, 2);
  assert.equal(new Set(f.calls).size, 303);
});

test("new scan starts at first page; no persistent in-memory cursor", async () => {
  const f = fixture([row("a")]);
  const one = await processOtaOperationalCommunications(f.db, env, now, f.deliver, f.reconcile);
  const two = await processOtaOperationalCommunications(f.db, env, now, f.deliver, f.reconcile);
  assert.equal(one.candidates, 1);
  assert.equal(two.candidates, 1);
  assert.equal(f.queries, 2);
});

test("activation is not attempted until access delivery is accepted", async () => {
  const f = fixture([row("a")]);
  const calls: string[] = [];
  const deliver = (async (_db: unknown, _id: string, type: string) => {
    calls.push(type);
    return { ok: false, status: "FAILED", error: "OTA_OPERATIONAL_SEND_OUTCOME_UNKNOWN" };
  }) as typeof deliverOtaOperationalCommunication;
  await processOtaOperationalCommunications(f.db, env, now, deliver, f.reconcile);
  assert.ok(calls.includes("GUEST_ACCESS_PASSCODE"));
  assert.ok(!calls.includes("GUEST_APP_ACTIVATION"));
});

test("24h boundary respects release and excludes earlier delivery", async () => {
  const at = new Date(+now + 86400000);
  const stay = { checkIn: at, checkOut: new Date(+at + 86400000) };
  const f = fixture([
    { ...row("due"), ...stay },
    { ...row("early"), ...stay, checkIn: new Date(+at + 1) },
    { ...row("pending"), ...stay, guestAccessReleaseStatus: "PENDING" },
  ]);
  await processOtaOperationalCommunications(f.db, env, now, f.deliver, f.reconcile);
  assert.ok(f.calls.includes("due:GUEST_ACCESS_PASSCODE"));
  assert.ok(f.calls.includes("pending:PRECHECKIN"));
  assert.ok(!f.calls.includes("pending:GUEST_ACCESS_PASSCODE"));
  assert.ok(!f.calls.some(call => call.startsWith("early:")));
});
