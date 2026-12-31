import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { deliverOtaOperationalCommunication } from "./ota-operational-guest.service.js";
import type { AirbnbCommunicationType } from "./airbnb-access.policy.js";

const booking = "11111111-1111-4111-8111-111111111111";
const remote = "22222222-2222-4222-8222-222222222222";
const thread = "33333333-3333-4333-8333-333333333333";
const message = "44444444-4444-4444-8444-444444444444";
const now = new Date("2026-10-03T18:00:00Z");
const env = {
  OTA_GUEST_EXTERNAL_MESSAGING_BLOCKED_PROVIDERS: "AIRBNB,BOOKING_COM",
  CHANNEX_AIRBNB_ACCESS_ENABLED: "false",
} as NodeJS.ProcessEnv;
const rel = (type: string, id: string) => ({ data: { type, id } });

function fixture(source = "BookingCom") {
  const checkIn = new Date("2026-10-03T19:00:00Z");
  const checkOut = new Date("2026-10-04T15:00:00Z");
  const reservation: any = {
    id: "res", propertyId: "prop", source, externalProvider: "CHANNEX", externalId: booking,
    guestEmail: null, guestPhone: null, preferredLanguage: "es",
    guestToken: "private_test_stay_token_123456", guestTokenExpiresAt: checkOut, guestStayLink: null,
    checkIn, checkOut, status: "ACTIVE", paymentState: "PAID", cancelledAt: null,
    guestAccessReleaseStatus: "RELEASED", guestAccessReleasedAt: now,
    property: {
      id: "prop", organizationId: "org", status: "ACTIVE", name: "Property",
      timezone: "America/Puerto_Rico", address1: "Test address",
    },
    accessGrants: [{
      id: "grant", type: "GUEST", method: "PASSCODE_TIMEBOUND", status: "ACTIVE",
      startsAt: checkIn, endsAt: checkOut, lastAppliedAt: now,
      unlockKey: "#", secureAccessCode: { accessCodeHash: "hash", accessCodeEnc: "encrypted",
        startDate: BigInt(checkIn.getTime()), endDate: BigInt(checkOut.getTime()) },
    }],
  };
  const threadData: any = {
    id: thread, type: "message_thread",
    attributes: {
      title: "Test", provider: source, is_closed: false,
      message_count: 0, last_message: null, updated_at: now.toISOString(),
    },
    relationships: { property: rel("property", remote), booking: rel("booking", booking) },
  };
  const sentTexts: string[] = [];
  let posts = 0, failPost = false, failSave = false;
  const receipts = new Map<string, any>();
  const prisma: any = {
    reservation: { findUnique: async () => structuredClone(reservation) },
    distributionProperty: { findFirst: async () => ({ externalPropertyId: remote }) },
    messageLog: {
      findUnique: async ({ where }: any) => receipts.get(where.id) ?? null,
      findMany: async ({ where }: any) => [...receipts.values()].filter(row =>
        row.organizationId === where.organizationId && row.propertyId === where.propertyId &&
        row.reservationId === where.reservationId && row.channel === where.channel &&
        row.provider === where.provider && row.communicationType === where.communicationType &&
        where.OR.some((q: any) => row.id.startsWith(q.id.startsWith))),
      create: async ({ data }: any) => {
        if (receipts.has(data.id)) {
          throw new Prisma.PrismaClientKnownRequestError("duplicate", {
            code: "P2002", clientVersion: "test",
          });
        }
        receipts.set(data.id, structuredClone(data));
        return data;
      },
      updateMany: async ({ where, data }: any) => {
        if (failSave) throw Error("database unavailable");
        const row = receipts.get(where.id);
        if (!row || row.status !== where.status) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
  };
  const request: any = async (input: any) => {
    if (input.method === "POST") {
      posts++;
      sentTexts.push(input.body.message.message);
      if (failPost) throw Error("private provider failure");
      return {
        data: {
          id: message, type: "message",
          attributes: { sender: "property", message: input.body.message.message },
          relationships: { message_thread: rel("message_thread", thread) },
        },
      };
    }
    if (input.path.endsWith("/messages"))
      return { data: [], meta: { page: 1, limit: 1, total: 0 } };
    if (input.path.endsWith(thread)) return { data: threadData };
    return { data: [threadData], meta: { page: 1, limit: 100, total: 1 } };
  };
  const send = (type: AirbnbCommunicationType = "GUEST_ACCESS_PASSCODE",
    providedEnv = env,
    activationVerification?: { challengeId: string; code: string },
  ) => deliverOtaOperationalCommunication(prisma, "res", type, {
    env: providedEnv, now, request, decrypt: () => "987654", ...(activationVerification ? { activationVerification } : {}),
  });
  return {
    reservation, threadData, receipts, prisma, send, sentTexts,
    get posts() { return posts; },
    set failPost(v: boolean) { failPost = v; },
    set failSave(v: boolean) { failSave = v; },
  };
}

for (const source of ["Airbnb", "BookingCom"]) {
  test(`${source}: device verification uses the verified booking thread, a challenge-scoped receipt and no logged code`, async () => {
    const f = fixture(source);
    const verification = { challengeId: "c".repeat(32), code: "123456" };
    assert.equal((await f.send("GUEST_APP_DEVICE_VERIFICATION", env, verification))?.ok, true);
    assert.equal((await f.send("GUEST_APP_DEVICE_VERIFICATION", env, verification))?.ok, true);
    assert.equal(f.posts, 1);
    assert.match(f.sentTexts[0]!, /123456/);
    assert.match(f.sentTexts[0]!, /No es el código de la puerta/);
    assert.doesNotMatch(f.sentTexts[0]!, /987654|guest\/app|pingo-guest:/);
    assert.ok(!JSON.stringify([...f.receipts.values()]).includes("123456"));
    assert.equal((await f.send("GUEST_APP_DEVICE_VERIFICATION", env, { ...verification, challengeId: "d".repeat(32) }))?.ok, true);
    assert.equal(f.posts, 2);
  });
}
test("uncertain device verification sends are not repeated and malformed verification cannot send", async () => {
  const f = fixture(); f.failPost = true;
  const verification = { challengeId: "c".repeat(32), code: "123456" };
  assert.equal((await f.send("GUEST_APP_DEVICE_VERIFICATION", env, verification))?.ok, false);
  assert.equal((await f.send("GUEST_APP_DEVICE_VERIFICATION", env, verification))?.ok, false);
  assert.equal(f.posts, 1);
  assert.equal((await f.send("GUEST_APP_DEVICE_VERIFICATION", env, { ...verification, code: "bad" }))?.ok, false);
  assert.equal(f.posts, 1);
});

test("preflight identifies invalid thread metadata without exposing payloads", async () => {
  const f = fixture();
  f.threadData.attributes.last_message = { private: "do not log this" };
  const result = await f.send();
  assert.equal(result?.error, "OTA_OPERATIONAL_PREFLIGHT_THREAD_LIST_HOST_INBOX_RESPONSE_INVALID");
  assert.equal(f.posts, 0);
  assert.doesNotMatch(JSON.stringify(result), /private|do not log/);
});

test("preflight categorizes internal failures without revealing exception details", async () => {
  const f = fixture();
  let reads = 0;
  f.prisma.reservation.findUnique = async () => {
    if (++reads > 1) throw Error("private database credential");
    return structuredClone(f.reservation);
  };
  const result = await f.send();
  assert.equal(result?.error, "OTA_OPERATIONAL_PREFLIGHT_RESERVATION_RECHECK_INTERNAL");
  assert.equal(f.posts, 0);
  assert.doesNotMatch(JSON.stringify(result), /private|credential/);
});

for (const source of ["BookingCom", "Airbnb"]) {
  test(source + " sends access once without a phone/email", async () => {
    const f = fixture(source);
    assert.equal((await f.send())?.status, "SENT");
    assert.equal((await f.send())?.replayed, true);
    assert.equal(f.posts, 1);
    assert.doesNotMatch(JSON.stringify([...f.receipts.values()]), /987654|encrypted/);
  });
  test(source + " concurrent producers send once", async () => {
    const f = fixture(source);
    await Promise.all(Array.from({ length: 8 }, () => f.send()));
    assert.equal(f.posts, 1);
  });
}

test("existing paths remain unchanged when OTA switch is unset", async () => {
  const f = fixture();
  assert.equal(await f.send("GUEST_ACCESS_PASSCODE", {
    OTA_GUEST_EXTERNAL_MESSAGING_BLOCKED_PROVIDERS: "",
    CHANNEX_AIRBNB_ACCESS_ENABLED: "false",
  }), null);
  assert.equal(f.posts, 0);
});

test("Booking.com sends scheduled pre-checkin but not premature checkout", async () => {
  const f = fixture();
  assert.equal((await f.send("PRECHECKIN"))?.status, "SENT");
  assert.equal((await f.send("CHECKOUT"))?.ok, false);
  assert.equal(f.posts, 1);
});

test("unknown transport outcome is not retried", async () => {
  const f = fixture();
  f.failPost = true;
  assert.equal((await f.send())?.error, "OTA_OPERATIONAL_SEND_OUTCOME_UNKNOWN");
  assert.equal((await f.send())?.ok, false);
  assert.equal(f.posts, 1);
});

test("receipt persistence failure is not retried", async () => {
  const f = fixture();
  f.failSave = true;
  assert.equal((await f.send())?.error, "OTA_OPERATIONAL_SEND_OUTCOME_UNKNOWN");
  assert.equal((await f.send())?.ok, false);
  assert.equal(f.posts, 1);
});

for (const [name, mutate] of [
  ["unsupported provider", (f: ReturnType<typeof fixture>) => { f.reservation.source = "VRBO"; }],
  ["wrong channel on thread", (f: ReturnType<typeof fixture>) => { f.threadData.attributes.provider = "Airbnb"; }],
  ["missing booking relation", (f: ReturnType<typeof fixture>) => { f.threadData.relationships.booking = { data: null }; }],
  ["closed thread", (f: ReturnType<typeof fixture>) => { f.threadData.attributes.is_closed = true; }],
  ["cancelled reservation", (f: ReturnType<typeof fixture>) => { f.reservation.status = "CANCELLED"; }],
  ["unpaid reservation", (f: ReturnType<typeof fixture>) => { f.reservation.paymentState = "NONE"; }],
  ["revoked grant", (f: ReturnType<typeof fixture>) => { f.reservation.accessGrants[0].status = "REVOKED"; }],
  ["retracted access", (f: ReturnType<typeof fixture>) => { f.reservation.guestAccessReleaseStatus = "PENDING"; }],
] as const) {
  test(name + " does not send to Channex", async () => {
    const f = fixture();
    mutate(f);
    assert.notEqual((await f.send())?.ok, true);
    assert.equal(f.posts, 0);
  });
}

test("changed access code invalidates the send", async () => {
  const f = fixture();
  let reads = 0;
  f.prisma.reservation.findUnique = async () => {
    const r = structuredClone(f.reservation);
    if (++reads >= 2) r.accessGrants[0].secureAccessCode.accessCodeHash = "changed";
    return r;
  };
  assert.equal((await f.send())?.error, "OTA_OPERATIONAL_RESERVATION_CHANGED");
  assert.equal(f.posts, 0);
});

test("changed BigInt access validity blocks dispatch without rounding", async () => {
  const f = fixture();
  let reads = 0;
  f.prisma.reservation.findUnique = async () => {
    const r = structuredClone(f.reservation);
    if (++reads >= 2) r.accessGrants[0].secureAccessCode.endDate += 1n;
    return r;
  };
  assert.equal((await f.send())?.error, "OTA_OPERATIONAL_RESERVATION_CHANGED");
  assert.equal(f.posts, 0);
});

for (const source of ["BookingCom", "Airbnb"]) {
  test(source + " activation uses existing token once after an already-sent access message", async () => {
    const f = fixture(source);
    assert.equal((await f.send())?.ok, true);
    assert.equal((await f.send("GUEST_APP_ACTIVATION"))?.ok, true);
    assert.equal((await f.send("GUEST_APP_ACTIVATION"))?.replayed, true);
    assert.equal(f.posts, 2);
    assert.equal(f.sentTexts.filter(text => text.includes("987654")).length, 1);
    assert.ok(f.sentTexts[1]!.includes("https://api.pin-ngo.com/guest/app/private_test_stay_token_123456"));
    assert.match(f.sentTexts[1]!, /vuelve a abrir/);
    assert.doesNotMatch(JSON.stringify([...f.receipts.values()]), /private_test_stay_token|987654/);
  });
}
for (const state of ["missing", "expired", "revoked"] as const) {
  test(state + " stay token blocks activation but preserves access delivery", async () => {
    const f = fixture();
    if (state === "missing") f.reservation.guestToken = null;
    if (state === "expired") f.reservation.guestTokenExpiresAt = now;
    if (state === "revoked") f.reservation.guestStayLink = { revokedAt: now };
    assert.equal((await f.send())?.ok, true);
    assert.equal((await f.send("GUEST_APP_ACTIVATION"))?.error, "OTA_OPERATIONAL_GUEST_APP_LINK_UNAVAILABLE");
    assert.equal(f.posts, 1);
  });
}
test("activation timeout never repeats the provider POST", async () => {
  const f = fixture(); f.failPost = true;
  assert.equal((await f.send("GUEST_APP_ACTIVATION"))?.error, "OTA_OPERATIONAL_SEND_OUTCOME_UNKNOWN");
  await f.send("GUEST_APP_ACTIVATION");
  assert.equal(f.posts, 1);
});

for (const source of ["Airbnb", "BookingCom"]) {
  test(`${source}: at 24 hours send instructions and released code once per thread`, async () => {
    const f = fixture(source);
    const r = f.reservation;
    r.checkOut = r.accessGrants[0].endsAt = new Date(+now + 48 * 3600000);
    r.checkIn = r.accessGrants[0].startsAt = new Date(+now + 86400001);
    assert.equal((await f.send("PRECHECKIN"))?.error, "OTA_OPERATIONAL_PRECHECKIN_NOT_DUE");
    assert.equal(f.posts, 0);
    r.checkIn = r.accessGrants[0].startsAt = new Date(+now + 86400000);
    r.accessGrants[0].secureAccessCode.startDate = BigInt(+r.checkIn);
    r.accessGrants[0].secureAccessCode.endDate = BigInt(+r.checkOut);
    r.guestAccessReleasedAt = null;
    assert.equal((await f.send("PRECHECKIN"))?.status, "SENT");
    assert.equal((await f.send())?.error, "OTA_OPERATIONAL_ACCESS_NOT_RELEASED");
    assert.doesNotMatch(f.sentTexts[0]!, /987654|guest\/verify/);
    r.guestAccessReleasedAt = now;
    assert.equal((await f.send())?.status, "SENT");
    assert.match(f.sentTexts[1]!, /987654/);
    await f.send("PRECHECKIN");
    await f.send();
    assert.equal(f.posts, 2);
  });
}

// Laboratory only: no real provider, reservation, or credentials.
for (const source of ["Airbnb", "BookingCom"]) {
  for (const lang of ["es", "en"]) {
    for (const outcome of ["accepted", "unknown"]) {
      test(`${source} ${lang} ${outcome}: checkout-only revision cannot cause a second identical arrival message`, async () => {
        const f = fixture(source);
        f.reservation.preferredLanguage = lang;
        f.reservation.checkIn = new Date(+now + 12 * 3600000);
        f.reservation.checkOut = new Date(+now + 36 * 3600000);
        f.failPost = outcome === "unknown";
        const initial = await f.send("PRECHECKIN");
        assert.equal(initial?.ok, outcome === "accepted");
        assert.equal(f.posts, 1);
        f.failPost = false;
        f.reservation.checkOut = new Date(+f.reservation.checkOut + 24 * 3600000);
        const revision = await f.send("PRECHECKIN");
        await f.send("PRECHECKIN");
        assert.ok(f.sentTexts.every(text => text === f.sentTexts[0]));
        assert.equal(f.posts, 1, `Duplicate transport attempts (${outcome}), same arrival, changed checkout only; result ${revision?.status}, receipts ${f.receipts.size}`);
      });
    }
    test(`${source} ${lang}: revised arrival time sends materially different updated text once`, async () => {
      const f = fixture(source);
      f.reservation.preferredLanguage = lang;
      f.reservation.checkIn = new Date(+now + 12 * 3600000);
      f.reservation.checkOut = new Date(+now + 36 * 3600000);
      assert.equal((await f.send("PRECHECKIN"))?.ok, true);
      f.reservation.checkIn = new Date(+f.reservation.checkIn + 2 * 3600000);
      assert.equal((await f.send("PRECHECKIN"))?.ok, true);
      await f.send("PRECHECKIN");
      assert.equal(f.posts, 2);
      assert.notEqual(f.sentTexts[0], f.sentTexts[1]);
    });
  }
}

const canary = {
  ...env, CHANNEX_AIRBNB_ACCESS_ENABLED: "true",
  CHANNEX_AIRBNB_ACCESS_ORGANIZATION_IDS: "org",
  CHANNEX_AIRBNB_ACCESS_PROPERTY_IDS: "prop",
  CHANNEX_AIRBNB_ACCESS_RESERVATION_IDS: "res",
};
for (const outcome of ["accepted","unknown"]) {
  test(`Airbnb scoped legacy canary ${outcome}: checkout-only revision cannot cause second arrival send`, async () => {
    const f = fixture("Airbnb");
    f.failPost = outcome === "unknown";
    assert.equal((await f.send("PRECHECKIN", canary))?.ok,outcome === "accepted");
    f.failPost = false;
    f.reservation.checkOut = new Date(+f.reservation.checkOut + 24*3600000);
    await f.send("PRECHECKIN", canary);
    assert.ok(f.sentTexts.every(t => t === f.sentTexts[0]));
    assert.equal(f.posts, 1);
  });
}
for (const source of ["Airbnb","BookingCom"]) {
  test(`${source}: old access window cannot be sent after change; corrected access window is materially different`, async () => {
    const f = fixture(source);
    assert.equal((await f.send("GUEST_ACCESS_PASSCODE"))?.ok,true);
    f.reservation.checkOut = new Date(+f.reservation.checkOut + 24*3600000);
    assert.equal((await f.send("GUEST_ACCESS_PASSCODE"))?.error,"OTA_OPERATIONAL_ACCESS_NOT_RELEASED");
    assert.equal(f.posts, 1);
    f.reservation.accessGrants[0].endsAt = f.reservation.checkOut;
    f.reservation.accessGrants[0].secureAccessCode.endDate = BigInt(+f.reservation.checkOut);
    assert.equal((await f.send("GUEST_ACCESS_PASSCODE"))?.ok,true);
    await f.send("GUEST_ACCESS_PASSCODE");
    assert.equal(f.posts, 2);
    assert.notEqual(f.sentTexts[0],f.sentTexts[1]);
  });
}

import { createHash } from "node:crypto";
function legacyArrivalReceipt(f: ReturnType<typeof fixture>, legacy: "general" | "canary", status: string | null) {
  const r = f.reservation;
  const prefix = legacy === "general" ? "otacomm_" : "abcomm_";
  const scope = [r.property.organizationId, r.propertyId, r.id, r.externalId];
  const provider = r.source === "Airbnb" ? "AIRBNB" : "BOOKING_COM";
  const id = prefix + createHash("sha256").update(JSON.stringify([
    ...scope, ...(legacy === "general" ? [provider] : []), "PRECHECKIN",
    r.checkIn.toISOString(), r.checkOut.toISOString(), null, null,
  ])).digest("hex");
  f.receipts.set(id, { id, organizationId: r.property.organizationId, propertyId: r.propertyId,
    reservationId: r.id, channel: "channex", provider: "channex", communicationType: "PRECHECKIN", status });
  return id;
}
for (const mode of ["general","canary"] as const) for (const status of ["SENT","CHANNEX_UNKNOWN","AIRBNB_SENDING",null]) {
  test(`upgrade: ${mode} ${status} legacy receipt does not resend across route or checkout changes`, async () => {
    const f = fixture("Airbnb"); const id = legacyArrivalReceipt(f,mode,status);
    const first = await f.send("PRECHECKIN", mode === "general" ? canary : env);
    assert.equal(first?.ok,status === "SENT");
    if (status === "SENT") assert.equal(first?.replayed,true);
    f.reservation.checkOut = new Date(+f.reservation.checkOut + 86400000);
    assert.equal((await f.send("PRECHECKIN",canary))?.ok,false);
    assert.equal((await f.send("PRECHECKIN",env))?.ok,false);
    assert.equal(f.posts,0);
    assert.equal(f.receipts.size,1);
    assert.equal(f.receipts.get(id).status,status);
  });
}
test("Booking.com upgrade: legacy exact receipt replays; altered checkout requires reconciliation without sending",async()=>{
  const f=fixture("BookingCom");legacyArrivalReceipt(f,"general","SENT");
  assert.equal((await f.send("PRECHECKIN"))?.replayed,true);
  f.reservation.checkOut=new Date(+f.reservation.checkOut+86400000);
  assert.equal((await f.send("PRECHECKIN"))?.error,"OTA_OPERATIONAL_SEND_OUTCOME_UNKNOWN");
  assert.equal(f.posts,0);
});
test("unrelated prior delivery cannot suppress current new arrival",async()=>{
  const f=fixture("Airbnb");const id=legacyArrivalReceipt(f,"general","SENT");
  const row=f.receipts.get(id); row.organizationId="other-org";
  // Different organization uses a different durable id, not an impossible collision.
  f.receipts.delete(id);f.receipts.set("otacomm_other_scope",{...row,id:"otacomm_other_scope"});
  assert.equal((await f.send("PRECHECKIN",canary))?.ok,true);
  assert.equal(f.posts,1);
});
for (const status of ["accepted","unknown"]) test(`new identical-arrival receipt is shared on concurrent general/canary route change: ${status}`,async()=>{
  const f=fixture("Airbnb");f.failPost=status==="unknown";
  await Promise.all(Array.from({length:12},(_,i)=>f.send("PRECHECKIN",i%2===0?env:canary)));
  assert.equal(f.posts,1);
  assert.equal(f.receipts.size,1);
  f.failPost=false;
  f.reservation.checkOut=new Date(+f.reservation.checkOut+86400000);
  await f.send("PRECHECKIN",canary);await f.send("PRECHECKIN",env);
  assert.equal(f.posts,1);
});
test("precheckin receipt does not suppress checkout reminder or access release",async()=>{
  const f=fixture("Airbnb");assert.equal((await f.send("PRECHECKIN"))?.ok,true);
  assert.equal((await f.send("GUEST_ACCESS_PASSCODE"))?.ok,true);
  // New dates with an invalid grant must still fail, then updated grant can send.
  f.reservation.checkOut=new Date(+f.reservation.checkOut+86400000);
  assert.equal((await f.send("GUEST_ACCESS_PASSCODE"))?.error,"OTA_OPERATIONAL_ACCESS_NOT_RELEASED");
  f.reservation.accessGrants[0].endsAt=f.reservation.checkOut;
  f.reservation.accessGrants[0].secureAccessCode.endDate=BigInt(+f.reservation.checkOut);
  assert.equal((await f.send("GUEST_ACCESS_PASSCODE"))?.ok,true);
  assert.equal(f.posts,3);
});
test("checkout reminder has its original independent receipt and timing gate",async()=>{
  const f=fixture("BookingCom");
  assert.equal((await f.send("PRECHECKIN"))?.ok,true);
  assert.equal((await f.send("CHECKOUT"))?.ok,false);
  f.reservation.checkIn=new Date(+now-24*3600000);
  f.reservation.checkOut=new Date(+now-60000);
  assert.equal((await f.send("CHECKOUT"))?.ok,true);
  assert.equal((await f.send("CHECKOUT"))?.replayed,true);
  assert.equal(f.posts,2);
  assert.ok([...f.receipts.keys()].some(id=>id.startsWith("otacomm_")));
});
