import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { deliverOtaOperationalCommunication } from "../../src/channex-messaging/ota-operational-guest.service.js";
import type { AirbnbCommunicationType } from "../../src/channex-messaging/airbnb-access.policy.js";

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

for (const source of ["Airbnb","BookingCom"]) {
 test(source+" invitation is link-scoped: revised checkout replays, new link sends once",async()=>{
  const f=fixture(source);
  assert.equal((await f.send("GUEST_APP_ACTIVATION"))?.ok,true);
  const first=f.sentTexts[0];f.reservation.checkOut=new Date(+f.reservation.checkOut+86400000);
  f.reservation.guestTokenExpiresAt=new Date(+f.reservation.checkOut+86400000);
  assert.equal((await f.send("GUEST_APP_ACTIVATION"))?.replayed,true);
  assert.equal(f.posts,1);
  f.reservation.guestToken="replacement_synthetic_stay_token_1234";
  await Promise.all(Array.from({length:12},()=>f.send("GUEST_APP_ACTIVATION")));
  assert.equal(f.posts,2);assert.notEqual(first,f.sentTexts[1]);
  assert.doesNotMatch(JSON.stringify([...f.receipts.values()]),/private_test_stay_token|replacement_synthetic_stay_token|guest\/app/);
  f.reservation.guestStayLink={revokedAt:now};
  assert.equal((await f.send("GUEST_APP_ACTIVATION"))?.error,"OTA_OPERATIONAL_GUEST_APP_LINK_UNAVAILABLE");assert.equal(f.posts,2);
 });
 test(source+" unknown invitation stays fenced through revision",async()=>{
  const f=fixture(source);f.failPost=true;await f.send("GUEST_APP_ACTIVATION");
  f.reservation.checkOut=new Date(+f.reservation.checkOut+86400000);f.failPost=false;
  assert.equal((await f.send("GUEST_APP_ACTIVATION"))?.error,"OTA_OPERATIONAL_SEND_OUTCOME_UNKNOWN");assert.equal(f.posts,1);
 });
 test(source+" confirmed legacy receipt is withheld without asserting a current-link delivery",async()=>{
  const f=fixture(source);
  f.receipts.set("otacomm_old",{id:"otacomm_old",organizationId:"org",propertyId:"prop",reservationId:"res",channel:"channex",provider:"channex",communicationType:"GUEST_APP_ACTIVATION",status:"SENT"});
  const result=await f.send("GUEST_APP_ACTIVATION");assert.equal(result?.ok,false);assert.equal(result?.skipped,true);assert.equal(result?.error,"OTA_OPERATIONAL_GUEST_APP_LEGACY_ACCEPTED_UNVERSIONED");assert.equal(f.posts,0);
  f.receipts.get("otacomm_old").status="CHANNEX_UNKNOWN";assert.equal((await f.send("GUEST_APP_ACTIVATION"))?.error,"OTA_OPERATIONAL_SEND_OUTCOME_UNKNOWN");assert.equal(f.posts,0);
 });
}
test("Airbnb shared invitation is deduplicated if general and canary roles change",async()=>{
 const f=fixture("Airbnb");
 const canary={...env,CHANNEX_AIRBNB_ACCESS_ENABLED:"true",CHANNEX_AIRBNB_ACCESS_ORGANIZATION_IDS:"org",CHANNEX_AIRBNB_ACCESS_PROPERTY_IDS:"prop",CHANNEX_AIRBNB_ACCESS_RESERVATION_IDS:"res"};
 await Promise.all([f.send("GUEST_APP_ACTIVATION",env),f.send("GUEST_APP_ACTIVATION",canary)]);
 assert.equal(f.posts,1);
 f.reservation.checkOut=new Date(+f.reservation.checkOut+86400000);
 assert.equal((await f.send("GUEST_APP_ACTIVATION",canary))?.replayed,true);assert.equal(f.posts,1);
 f.reservation.guestToken="replacement_synthetic_stay_token_1234";
 await Promise.all([f.send("GUEST_APP_ACTIVATION",env),f.send("GUEST_APP_ACTIVATION",canary)]);assert.equal(f.posts,2);
});
