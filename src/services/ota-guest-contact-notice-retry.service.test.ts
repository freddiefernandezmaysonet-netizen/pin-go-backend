import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { retryGuestContactHostNotices } from "./ota-guest-contact-notice-retry.service";
import { notifyHostGuestContactRecoveryRequired } from "./ota-guest-contact-recovery-host-notification.service";

function fixture(overrides: Record<string, any> = {}) {
  const updates: any[] = [], sends: any[] = [], queries: any[] = [];
  const message = { id: "msg", reservationId: "res", propertyId: "prop", organizationId: "org", to: "host@example.com" };
  const reservation = { ...pilotReservation, id: "res", reservationNumber: "PG-1", source: "Airbnb", status: "ACTIVE", checkOut: new Date("2100-01-01"), guestEmail: null, guestPhone: "+17875550100", property: { name: "Property" } };
  const db = {
    messageLog: {
      findMany: async (query: any) => {
        if (Array.isArray(query.where.status?.in)) return [];
        queries.push(query);
        return [{ ...message, ...overrides.message }];
      },
      findFirst: async () => overrides.alreadySent ?? null,
      update: async (query: any) => { updates.push(query); return query; },
    },
    reservation: { findFirst: async (query: any) => {
      queries.push(query); return overrides.reservation === null ? null : { ...reservation, ...overrides.reservation };
    } },
    operationalIssue: { findUnique: async () => ({ workflowState: overrides.workflowState ?? "ACTION_REQUIRED" }) },
    dashboardUser: { findMany: async () => overrides.recipients ?? [{ email: "host@example.com", fullName: "Host" }] },
  };
  const send = async (input: any) => {
    sends.push(input);
    if (overrides.error) throw new Error(overrides.error);
    return overrides.response ?? { data: { id: "provider-id" } };
  };
  return { db: db as any, send: send as any, updates, sends, queries };
}
const options = { maxRetries: 3, batchSize: 20 };
const pilotReservation = { externalId: "verified-fixture", propertyId: "prop", createdAt: new Date("2026-12-08T16:00:00Z") };
test.before(() => {
  process.env.APP_URL = "https://dashboard.example.test";
  process.env.VRBO_CONTACT_NOTICE_PILOT_PROPERTY_ID = pilotReservation.propertyId;
  process.env.VRBO_CONTACT_NOTICE_PILOT_START_UTC = pilotReservation.createdAt.toISOString();
  process.env.VRBO_CONTACT_NOTICE_PILOT_MODE = "TEST_BOOKING";
  process.env.VRBO_CONTACT_NOTICE_PILOT_TEST_BOOKING_ID = pilotReservation.externalId;
});

test("initial notice never falls back to other roles when no active organization admin exists", async () => {
  const queries: any[] = [];
  const db = {
    reservation: { findUnique: async () => ({ id: "res", externalProvider: "CHANNEX", property: { organizationId: "org" } }) },
    operationalIssue: { findUnique: async () => ({ workflowState: "ACTION_REQUIRED" }) },
    dashboardUser: { findMany: async (query: any) => {
      queries.push(query);
      assert.deepEqual(query.where, { organizationId: "org", isActive: true, role: "ORG_ADMIN" });
      return [];
    } },
  };
  assert.deepEqual(await notifyHostGuestContactRecoveryRequired(db as any, { reservationId: "res", missingFields: ["EMAIL"] }),
    { sent: 0, skipped: true, reason: "NO_ACTIVE_ORG_ADMIN" });
  assert.equal(queries.length, 1);
});

test("only selected Vrbo admins receive one notice each, within the same organization", async () => {
  const users = [
    { role: "ADMIN", email: "team-admin@example.test", organizationId: "org", isActive: true },
    { role: "ORG_ADMIN", email: "owner@example.test", organizationId: "org", isActive: true },
    { role: "ADMIN", email: "elsewhere@example.test", organizationId: "other", isActive: true },
    { role: "ADMIN", email: "inactive@example.test", organizationId: "org", isActive: false },
    { role: "MEMBER", email: "member@example.test", organizationId: "org", isActive: true },
    { role: "PLATFORM_ADMIN", email: "platform@example.test", organizationId: "org", isActive: true },
  ];
  const delivered = new Set<string>();
  const db = {
    $queryRaw: async () => [{ ownerId: "owner@example.test", recipientIds: ["owner@example.test", "team-admin@example.test", "elsewhere@example.test", "inactive@example.test", "member@example.test", "platform@example.test"] }],
    reservation: { findUnique: async () => ({ ...pilotReservation, id: "res", externalProvider: "CHANNEX", source: "Vrbo", property: { organizationId: "org" } }) },
    operationalIssue: { findUnique: async () => ({ workflowState: "ACTION_REQUIRED" }) },
    dashboardUser: { findMany: async ({ where }: any) => users.filter((u) =>
      where.organizationId === u.organizationId && where.isActive === u.isActive && where.role.in.includes(u.role) && where.id.in.includes(u.email))
        .map(u => ({ ...u, id: u.email })) },
    messageLog: { findFirst: async ({ where }: any) => delivered.has(where.to) ? { id: "sent" } : null },
  };
  const notice = { reservationId: "res", missingFields: ["EMAIL", "PHONE"] };
  const enqueue = async (_db: unknown, scope: unknown, recipientId: string, payload: { to: string }) => {
    assert.deepEqual(scope, { reservationId: "res", propertyId: "prop", organizationId: "org" });
    assert.equal(recipientId, payload.to);
    if (delivered.has(payload.to)) return false;
    delivered.add(payload.to);
    return true;
  };
  assert.equal((await notifyHostGuestContactRecoveryRequired(db as any, notice, undefined, enqueue)).sent, 2);
  assert.deepEqual([...delivered].sort(), ["owner@example.test", "team-admin@example.test"]);
  assert.equal((await notifyHostGuestContactRecoveryRequired(db as any, notice, undefined, enqueue)).sent, 0);
});

test("an unconfigured or unavailable Vrbo notice never falls back to all admins", async () => {
  for (const offline of [false, true]) {
    const db = {
      reservation: { findUnique: async () => ({ ...pilotReservation, id: "r", source: "Vrbo", externalProvider: "CHANNEX", property: { organizationId: "org" } }) },
      operationalIssue: { findUnique: async () => ({ workflowState: "ACTION_REQUIRED" }) },
      $queryRaw: async () => { if (offline) throw new Error("unavailable"); return []; },
      dashboardUser: { findMany: async () => assert.fail("must not broadcast") },
    };
    const result = await notifyHostGuestContactRecoveryRequired(db as any, { reservationId: "r", missingFields: ["EMAIL"] }, async () => assert.fail("must not send"));
    assert.ok("reason" in result);
    assert.equal(result.reason, offline ? "VRBO_NOTICE_SETTINGS_UNAVAILABLE" : "VRBO_NOTICE_RECIPIENTS_REQUIRED");
  }
});

test("failed pilot notices without a frozen original request never resend", async () => {
  const f = fixture({ reservation: { source: "Vrbo" } });
  f.db.dashboardUser.findMany = async () => assert.fail("no replacement recipient lookup");
  assert.deepEqual(await retryGuestContactHostNotices(f.db, options, f.send), { sent: 0, failed: 0, skipped: 1 });
  assert.equal(f.sends.length, 0);
  assert.equal(f.updates[0].data.error, "VRBO_NOTICE_ORIGINAL_PAYLOAD_UNAVAILABLE");
});

test("retry cannot send to another role when no active organization admin exists", async () => {
  const f = fixture();
  const queries: any[] = [];
  f.db.dashboardUser.findMany = async (query: any) => {
    queries.push(query);
    assert.deepEqual(query.where, { organizationId: "org", isActive: true, role: "ORG_ADMIN" });
    return [];
  };
  assert.deepEqual(await retryGuestContactHostNotices(f.db, options, f.send), { sent: 0, failed: 0, skipped: 1 });
  assert.equal(queries.length, 1);
  assert.equal(f.sends.length, 0);
  assert.equal(f.updates[0].data.error, "CONTACT_NOTICE_RECIPIENT_NO_LONGER_ELIGIBLE");
});

test("retries original failed host row with current fields and provider idempotency", async () => {
  const f = fixture();
  assert.deepEqual(await retryGuestContactHostNotices(f.db, options, f.send), { sent: 1, failed: 0, skipped: 0 });
  assert.deepEqual(f.sends[0].missingFields, ["EMAIL"]);
  assert.equal(f.sends[0].to, "host@example.com");
  assert.equal(f.sends[0].idempotencyKey, "guest-contact-recovery:res:host@example.com");
  assert.equal(f.updates[0].where.id, "msg");
  assert.equal(f.updates[0].data.status, "SENT");
  assert.equal(f.updates[0].data.providerMessageId, "provider-id");
  assert.deepEqual(f.updates[0].data.retryCount, { increment: 1 });
  assert.equal(f.updates[0].data.providerDeliveryStatus, null);
  assert.equal(f.queries[0].where.retryCount.lt, 3);
  assert.equal(f.queries[0].where.status, "FAILED");
  assert.deepEqual(f.queries[1].where, { id: "res", propertyId: "prop", externalProvider: "CHANNEX", property: { organizationId: "org" } });
});

for (const [name, override] of [
  ["missing tenant", { message: { organizationId: null } }],
  ["reservation outside tenant", { reservation: null }],
  ["cancelled reservation", { reservation: { status: "CANCELLED" } }],
  ["finished stay", { reservation: { checkOut: new Date("2000-01-01") } }],
  ["contact already complete", { reservation: { guestEmail: "guest@example.com" } }],
  ["resolved issue", { workflowState: "RESOLVED" }],
  ["removed recipient", { recipients: [] }],
  ["already sent notice", { alreadySent: { id: "other" } }],
] as const) {
  test(`does not resend ${name}`, async () => {
    const f = fixture(override);
    assert.deepEqual(await retryGuestContactHostNotices(f.db, options, f.send), { sent: 0, failed: 0, skipped: 1 });
    assert.equal(f.sends.length, 0);
    assert.equal(f.updates[0].data.status, "SKIPPED");
  });
}

test("counts failed attempts and retains provider error without fabricating delivery", async () => {
  const f = fixture({ error: "Provider unavailable" });
  assert.deepEqual(await retryGuestContactHostNotices(f.db, options, f.send), { sent: 0, failed: 1, skipped: 0 });
  assert.equal(f.updates[0].data.status, "FAILED");
  assert.match(f.updates[0].data.error, /Provider unavailable/);
  assert.deepEqual(f.updates[0].data.retryCount, { increment: 1 });
});

test("console fallback without provider acceptance cannot be recorded as sent", async () => {
  const f = fixture({ response: { ok: true, mode: "console" } });
  assert.equal((await retryGuestContactHostNotices(f.db, options, f.send)).failed, 1);
  assert.match(f.updates[0].data.error, /PROVIDER_ACCEPTANCE_MISSING/);
});

test("deployed retry worker calls contact notice retries independently each tick", async () => {
  const worker = await readFile(new URL("../workers/message.retry.worker.ts", import.meta.url), "utf8");
  assert.match(worker, /await retryGuestContactHostNotices\(prisma,\s*\{\s*maxRetries: MAX_RETRIES, batchSize: BATCH_SIZE/);
});

test("old Vrbo reservations in the pilot are not resent or redirected", async () => {
  const f = fixture({ reservation: { source: "Vrbo", createdAt: new Date(pilotReservation.createdAt.getTime()-1) } });
  f.db.dashboardUser.findMany = async () => assert.fail("old reservations must not query recipients");
  assert.deepEqual(await retryGuestContactHostNotices(f.db, options, f.send), { sent: 0, failed: 0, skipped: 1 });
  assert.equal(f.sends.length, 0);
  assert.equal(f.updates[0].data.error, "VRBO_PILOT_BEFORE_ACTIVATION");
});


test("shared worker entry point drains both queues with independent bounds and failures", async () => {
  const f = fixture();
  const find = f.db.messageLog.findMany;
  const scopes: { take: number; lane: string }[] = [];
  const originalError = console.error;
  const warnings: unknown[][] = [];
  console.error = (...args) => { warnings.push(args); };
  try {
    f.db.messageLog.findMany = async (query: any) => {
      const pilot = Array.isArray(query.where.status?.in);
      scopes.push({ take: query.take, lane: pilot ? "pilot" : "legacy" });
      if (pilot) throw Error("pilot queue read failed");
      return find(query);
    };
    assert.deepEqual(await retryGuestContactHostNotices(f.db, options, f.send), { sent: 1, failed: 0, skipped: 0 });
    assert.deepEqual(scopes, [{ take: 2, lane: "pilot" }, { take: 20, lane: "legacy" }]);
    assert.equal(warnings.length, 1);

    const g = fixture();
    let pilotRead = false;
    g.db.messageLog.findMany = async (query: any) => {
      if (!Array.isArray(query.where.status?.in)) throw Error("legacy queue read failed");
      await new Promise(resolve => setImmediate(resolve));
      pilotRead = true;
      return [];
    };
    await assert.rejects(retryGuestContactHostNotices(g.db, options, g.send), /legacy queue read failed/);
    assert.equal(pilotRead, true);
  } finally {
    console.error = originalError;
  }
});
