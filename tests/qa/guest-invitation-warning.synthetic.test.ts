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
    reservation: { findUnique: async () => structuredClone(reservation), findMany: async () => [structuredClone(reservation)] },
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


import { processOtaOperationalCommunications } from "../../src/channex-messaging/ota-operational-scan.service.js";
import { reconcileOtaOperationalDeliveryAttention } from "../../src/channex-messaging/ota-operational-attention.service.js";

for (const source of ["Airbnb","BookingCom"]) {
 for (const currentReceipt of [false,true]) {
  test(source+" existing invitation warning; current confirmed receipt="+currentReceipt,async()=>{
   const f=fixture(source);
   const issues=new Map<string,any>(), writes:any[]=[];
   f.prisma.$transaction=async(fn:any)=>fn(f.prisma);f.prisma.$executeRawUnsafe=async()=>0;
   f.prisma.operationalIssue={findUnique:async({where}:any)=>issues.get(where.operationalKey)??null};
   const deps:any={upsert:async(_db:any,payload:any)=>{
    writes.push(payload);issues.set(payload.operationalKey,structuredClone(payload));return {operationalKey:payload.operationalKey};
   },reopen:async()=>{throw Error("unexpected reopen")}};
   f.reservation.reservationNumber="PG-SYNTHETIC";
   const scan = ()=>processOtaOperationalCommunications(f.prisma,env,now,
     async(_db,id,type,opts)=>f.send(type),
     async(db,value)=>reconcileOtaOperationalDeliveryAttention(db,value,deps));
   if(currentReceipt) assert.equal((await f.send("GUEST_APP_ACTIVATION"))?.ok,true);
   f.receipts.set("otacomm_old",{id:"otacomm_old",organizationId:"org",propertyId:"prop",reservationId:"res",channel:"channex",provider:"channex",communicationType:"GUEST_APP_ACTIVATION",status:"SENT"});
   f.reservation.guestStayLink={revokedAt:now};
   const first=await scan();
   const key="OTA_CHANNEX_GUEST_MESSAGE:res:GUEST_APP_ACTIVATION";
   const old=issues.get(key);
   assert.equal(first.blocked,1);assert.equal(old.workflowState,"ACTION_REQUIRED");
   assert.equal(old.metadata.errorCode,"OTA_OPERATIONAL_GUEST_APP_LINK_UNAVAILABLE");
   const baseline=f.posts;
   f.reservation.guestStayLink=null;
   const second=await scan();const third=await scan();
   const follow=issues.get(key);
   assert.equal(f.posts,baseline);assert.equal(issues.size,1);
   assert.equal(second.accepted,currentReceipt?3:2);assert.deepEqual(second,third);
   if(currentReceipt) {
    assert.equal(follow.workflowState,"RESOLVED");
    assert.equal(follow.resolutionCode,"OTA_CHANNEX_PROVIDER_ACCEPTED");
    assert.equal(writes.length,2);
   } else {
    assert.equal(follow.workflowState,"RESOLVED");
    assert.equal(follow.resolutionCode,"OTA_GUEST_APP_LINK_RESTORED_LEGACY_UNVERIFIED");
    assert.equal(follow.metadata.currentLinkAcceptanceVerified,false);
    assert.equal(follow.actionRequired,false);
    assert.equal(writes.length,2);assert.equal(writes[0].metadata.errorCode,"OTA_OPERATIONAL_GUEST_APP_LINK_UNAVAILABLE");
    assert.notEqual(follow.resolutionCode,"OTA_CHANNEX_PROVIDER_ACCEPTED");
   }
   console.log("OBSERVED",JSON.stringify({source,currentReceipt,initialBlocked:first.blocked,restoredAccepted:second.accepted,extraPosts:f.posts-baseline,issueState:follow.workflowState,error:follow.metadata.errorCode??null,actionRequired:follow.actionRequired,writes:writes.length,action:follow.recommendedAction}));
  });
 }
}

for (const source of ["Airbnb","BookingCom"]) {
 for (const prior of ["ABSENT","RESOLVED","UNRELATED","PASSCODE_ONLY"]) {
  test(source+" legacy invitation must not create, reopen or clear another issue: "+prior,async()=>{
   const f=fixture(source);
   f.reservation.reservationNumber="PG-SYNTHETIC";
   const key="OTA_CHANNEX_GUEST_MESSAGE:res:GUEST_APP_ACTIVATION";
   const passkey="OTA_CHANNEX_GUEST_MESSAGE:res:GUEST_ACCESS_PASSCODE";
   const issues=new Map<string,any>();let writes=0;
   if(prior==="RESOLVED") issues.set(key,{workflowState:"RESOLVED",metadata:{errorCode:"OTA_OPERATIONAL_GUEST_APP_LINK_UNAVAILABLE"},firstDetectedAt:now});
   if(prior==="UNRELATED") issues.set(key,{workflowState:"ACTION_REQUIRED",metadata:{errorCode:"OTA_OPERATIONAL_SEND_OUTCOME_UNKNOWN"},firstDetectedAt:now});
   if(prior==="PASSCODE_ONLY") issues.set(passkey,{workflowState:"ACTION_REQUIRED",metadata:{errorCode:"OTA_OPERATIONAL_MAPPING_MISSING"},firstDetectedAt:now});
   const before=structuredClone(issues);
   f.prisma.$transaction=async(fn:any)=>fn(f.prisma);f.prisma.$executeRawUnsafe=async()=>0;
   f.prisma.operationalIssue={findUnique:async({where}:any)=>issues.get(where.operationalKey)??null};
   const deps:any={upsert:async(_db:any,payload:any)=>{writes++;issues.set(payload.operationalKey,payload);return {operationalKey:payload.operationalKey}},reopen:async()=>{throw Error("unexpected reopen")}};
   f.receipts.set("otacomm_old",{id:"otacomm_old",organizationId:"org",propertyId:"prop",reservationId:"res",channel:"channex",provider:"channex",communicationType:"GUEST_APP_ACTIVATION",status:"SENT"});
   const scan = ()=>processOtaOperationalCommunications(f.prisma,env,now,async(_db,id,type)=>f.send(type),async(db,value)=>reconcileOtaOperationalDeliveryAttention(db,value,deps));
   assert.deepEqual(await scan(),{candidates:1,accepted:2,blocked:0});
   const count=f.posts;
   assert.deepEqual(await scan(),{candidates:1,accepted:2,blocked:0});assert.equal(f.posts,count);
   if(prior==="PASSCODE_ONLY") {assert.equal(writes,1);assert.equal(issues.get(passkey).resolutionCode,"OTA_CHANNEX_PROVIDER_ACCEPTED");assert.equal(issues.has(key),false);}
   else {assert.equal(writes,0);assert.deepEqual(issues,before);}
  });
 }
}
