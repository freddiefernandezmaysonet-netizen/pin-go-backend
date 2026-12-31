import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { ownsAirbnbCommunication, buildAirbnbAccessText } from "../../src/channex-messaging/airbnb-access.policy.js";
import { deliverAirbnbCommunication } from "../../src/channex-messaging/airbnb-access.service.js";

const booking = "11111111-1111-4111-8111-111111111111";
const remote = "22222222-2222-4222-8222-222222222222";
const thread = "33333333-3333-4333-8333-333333333333";
const message = "44444444-4444-4444-8444-444444444444";
const now = new Date("2026-10-03T18:00:00Z");
const env = { CHANNEX_AIRBNB_ACCESS_ENABLED: "true", CHANNEX_AIRBNB_ACCESS_ORGANIZATION_IDS: "org", CHANNEX_AIRBNB_ACCESS_PROPERTY_IDS: "prop", CHANNEX_AIRBNB_ACCESS_RESERVATION_IDS: "res" };
const relation = (type: string, id: string) => ({ data: { type, id } });
function fixture() {
  const checkIn = new Date("2026-10-03T19:00:00Z"), checkOut = new Date("2026-10-04T15:00:00Z");
  const r: any = { id: "res", propertyId: "prop", source: "AirBNB", externalProvider: "CHANNEX", externalId: booking,
    guestEmail: null, guestPhone: null, preferredLanguage: "es", checkIn, checkOut, status: "ACTIVE", paymentState: "PAID", cancelledAt: null,
    guestAccessReleaseStatus: "RELEASED", guestAccessReleasedAt: now,
    guestToken: "private_test_stay_token_123456", guestTokenExpiresAt: checkOut, guestStayLink: null,
    property: { id: "prop", organizationId: "org", name: "Test property", timezone: "America/Puerto_Rico", address1: "Test address" },
    accessGrants: [{ id: "grant", type: "GUEST", method: "PASSCODE_TIMEBOUND", status: "ACTIVE", startsAt: checkIn, endsAt: checkOut,
      lastAppliedAt: now, unlockKey: "#", secureAccessCode: { accessCodeHash: "hash", accessCodeEnc: "encrypted",
        startDate: BigInt(checkIn.getTime()), endDate: BigInt(checkOut.getTime()) } }],
  };
  const data: any = { id: thread, type: "message_thread", attributes: { title: "Test", provider: "AirBNB", is_closed: false, message_count: 0, last_message: null, updated_at: now.toISOString() },
    relationships: { property: relation("property", remote), booking: relation("booking", booking) } };
  const receipts = new Map<string, any>();
  let posts = 0, failPost = false, failPersist = false;
  const prisma: any = {
    reservation: { findUnique: async () => structuredClone(r) },
    distributionProperty: { findFirst: async () => ({ externalPropertyId: remote }) },
    messageLog: {
      findUnique: async ({ where }: any) => receipts.get(where.id) ?? null,
      findMany: async ({ where }: any) => [...receipts.values()].filter(row =>
        row.organizationId === where.organizationId && row.propertyId === where.propertyId &&
        row.reservationId === where.reservationId && row.channel === where.channel &&
        row.provider === where.provider && row.communicationType === where.communicationType &&
        where.OR.some((q: any) => row.id.startsWith(q.id.startsWith))),
      create: async ({ data }: any) => {
        if (receipts.has(data.id)) throw new Prisma.PrismaClientKnownRequestError("duplicate", { code: "P2002", clientVersion: "test" });
        receipts.set(data.id, structuredClone(data)); return data;
      },
      updateMany: async ({ where, data }: any) => {
        if (failPersist) throw new Error("database unavailable");
        const row = receipts.get(where.id);
        if (!row || row.status !== where.status) return { count: 0 };
        Object.assign(row, data); return { count: 1 };
      },
    },
  };
  const request: any = async (input: any) => {
    if (input.method === "POST") {
      posts++;
      if (failPost) throw new Error("secret provider body should never leak");
      return { data: { type: "message", id: message, attributes: { sender: "property", message: input.body.message.message }, relationships: { message_thread: relation("message_thread", thread) } } };
    }
    if (input.path.endsWith("/messages")) return { data: [], meta: { page: 1, limit: 1, total: 0 } };
    if (input.path.endsWith(thread)) return { data };
    return { data: [data], meta: { page: 1, limit: 100, total: 1 } };
  };
  return { r, data, receipts, prisma, request, get posts() { return posts; }, set failPost(v: boolean) { failPost = v; }, set failPersist(v: boolean) { failPersist = v; },
    send: (type: "PRECHECKIN" | "GUEST_ACCESS_PASSCODE" | "GUEST_APP_ACTIVATION" | "CHECKOUT" = "GUEST_ACCESS_PASSCODE") => deliverAirbnbCommunication(prisma, "res", type, { env, now, request, decrypt: () => "987654" }) };
}

test("scoped Airbnb invitation is tied to link not checkout, and rejects expired replay",async()=>{
 const f=fixture();assert.equal((await f.send("GUEST_APP_ACTIVATION"))?.ok,true);
 f.r.checkOut=new Date(+f.r.checkOut+86400000);f.r.guestTokenExpiresAt=f.r.checkOut;
 assert.equal((await f.send("GUEST_APP_ACTIVATION"))?.replayed,true);assert.equal(f.posts,1);
 f.r.guestToken="replacement_synthetic_stay_token_1234";
 await Promise.all(Array.from({length:12},()=>f.send("GUEST_APP_ACTIVATION")));assert.equal(f.posts,2);
 f.r.guestTokenExpiresAt=now;assert.equal((await f.send("GUEST_APP_ACTIVATION"))?.error,"OTA_OPERATIONAL_GUEST_APP_LINK_UNAVAILABLE");assert.equal(f.posts,2);
});
test("scoped Airbnb unknown and unversioned receipt never cause automatic resend",async()=>{
 const f=fixture();f.failPost=true;await f.send("GUEST_APP_ACTIVATION");f.failPost=false;
 f.r.checkOut=new Date(+f.r.checkOut+86400000);assert.equal((await f.send("GUEST_APP_ACTIVATION"))?.error,"AIRBNB_SEND_OUTCOME_UNKNOWN");assert.equal(f.posts,1);
 const g=fixture();g.receipts.set("abcomm_old",{id:"abcomm_old",organizationId:"org",propertyId:"prop",reservationId:"res",channel:"channex",provider:"channex",communicationType:"GUEST_APP_ACTIVATION",status:"SENT"});
 assert.equal((await g.send("GUEST_APP_ACTIVATION"))?.skipped,true);assert.equal(g.posts,0);
 g.receipts.get("abcomm_old").status="AIRBNB_UNKNOWN";assert.equal((await g.send("GUEST_APP_ACTIVATION"))?.error,"AIRBNB_SEND_OUTCOME_UNKNOWN");assert.equal(g.posts,0);
});
