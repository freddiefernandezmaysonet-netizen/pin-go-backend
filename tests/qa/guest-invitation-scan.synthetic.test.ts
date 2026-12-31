import assert from "node:assert/strict";
import test from "node:test";
import { processOtaOperationalCommunications } from "../../src/channex-messaging/ota-operational-scan.service.js";
import type { deliverOtaOperationalCommunication } from "../../src/channex-messaging/ota-operational-guest.service.js";
import type { reconcileOtaOperationalDeliveryAttention } from "../../src/channex-messaging/ota-operational-attention.service.js";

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

test("accepted unversioned optional invitation is skipped without false delivery or host attention",async()=>{
 const f=fixture([row("a")]);const reconciled:string[]=[];
 const deliver=(async(_db:unknown,_id:string,type:string)=>type==="GUEST_APP_ACTIVATION"?{ok:false,status:"FAILED",skipped:true,error:"OTA_OPERATIONAL_GUEST_APP_LEGACY_ACCEPTED_UNVERSIONED"}:{ok:true,status:"SENT"}) as typeof deliverOtaOperationalCommunication;
 const reconcile=(async(_db:unknown,value:any)=>{reconciled.push(value.type);return "UNCHANGED"}) as typeof reconcileOtaOperationalDeliveryAttention;
 const result=await processOtaOperationalCommunications(f.db,env,now,deliver,reconcile);
 assert.deepEqual(result,{candidates:1,accepted:2,blocked:0});assert.deepEqual(reconciled,["PRECHECKIN","GUEST_ACCESS_PASSCODE","GUEST_APP_ACTIVATION"]);
});
