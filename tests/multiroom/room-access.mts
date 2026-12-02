import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { PrismaClient } from "@prisma/client";
import { completeRoomCleaning } from "../../src/services/room-cleaning.service.ts";
import { dispatchLabRoomAccess, readLabRoomInbox } from "../../src/services/lab-room-access.service.ts";


const url = new URL(process.env.DATABASE_URL ?? "");
assert.equal(process.env.NODE_ENV,"test");
assert.equal(url.hostname,"127.0.0.1");
assert.equal(url.pathname,"/pingo_hotel_room_access_lab_test");
const db = new PrismaClient();
const org = await db.organization.create({data:{name:"Synthetic"}});
const p = await db.property.create({data:{name:"Villa",organizationId:org.id,cleaningStartOffsetMinutes:30}});
process.env.MULTIROOM_LAB_PROPERTY_ID = p.id;
process.env.STRIPE_SECRET_KEY = "sk_test_synthetic";
const cat = await db.propertyRoomCategory.create({data:{name:"Double",propertyId:p.id,maxOccupants:2}});
const rooms = [];
for (const n of [101,102]) {
  const lock = await db.lock.create({data:{ttlockLockId:n,propertyId:p.id}});
  rooms.push(await db.propertyRoom.create({data:{lockId:lock.id,categoryId:cat.id,label:String(n)}}));
}
const user = await db.dashboardUser.create({data:{organizationId:org.id,email:"test@example.invalid",role:"CLEANER",passwordHash:"fixture"}});
const cleaner = await db.staffMember.create({data:{organizationId:org.id,fullName:"Fixture",dashboardUserId:user.id}});
await db.propertyStaff.create({data:{propertyId:p.id,staffMemberId:cleaner.id,role:"PRIMARY"}});
const t = (m:number) => new Date(Date.now()+m*60000);
async function book(token:string, checkIn:Date,checkOut:Date) {
  const snap = await db.directBookingPricingSnapshot.create({data:{propertyId:p.id,checkIn,checkOut,pricing:{}}});
  return db.reservation.create({data:{guestName:"Synthetic",guestToken:token,guestTokenExpiresAt:t(1700),
    checkIn,checkOut,propertyId:p.id,source:"DIRECT_BOOKING",externalProvider:"PIN_GO_DIRECT",paymentState:"PAID",
    verificationStatus:"NOT_REQUIRED",verificationAcceptedRulesAt:t(-300),guestAgreementSignedAt:t(-300),
    guestAgreementSnapshot:{requiresIdentityVerification:false},guestAgreementAcceptance:{accepted:true},
    roomStays:{create:rooms.map(room=>({snapshotId:snap.id,lineId:room.label,categoryId:cat.id,roomId:room.id,occupants:2}))}},
    include:{roomStays:{orderBy:{lineId:"asc"}}}});
}
const prior = await book("prior",t(-1500),t(-150));
const current = await book("current",t(-15),t(1200));
const clean = (i:number, when:Date) => completeRoomCleaning(db,cleaner,prior.roomStays[i].id,
  {roomId:rooms[i].id,departure:prior.checkOut.toISOString()},when);
process.env.RESEND_API_KEY = "re_test_synthetic";
const {buildGuestRouter} = await import("../../src/routes/guest.routes.ts");
const app=express();
app.use(buildGuestRouter(db));
const server=app.listen(0,"127.0.0.1");
await once(server,"listening");
try {
  const page = async (token:string) => (await fetch('http://127.0.0.1:'+server.address().port+'/guest/'+token)).text();
  assert.ok(await clean(0,t(-30)));
  await dispatchLabRoomAccess(db,p.id,t(-29));
  assert.equal(await db.labRoomAccessDelivery.count(),0);
  await db.reservation.update({where:{id:current.id},data:{guestAgreementSignedAt:null}});
  await dispatchLabRoomAccess(db,p.id);
  assert.equal(await db.labRoomAccessDelivery.count(),0);
  await db.reservation.update({where:{id:current.id},data:{guestAgreementSignedAt:t(-20)}});
  await Promise.all([dispatchLabRoomAccess(db,p.id),dispatchLabRoomAccess(db,p.id)]);
  const inbox = () => readLabRoomInbox(db,current.id,"current");
  let view=await inbox();
  assert.deepEqual(view.map(x=>!!x.code),[true,false]);
  const firstCode=view[0].code!;
  assert.ok((await page("current")).includes(firstCode));
  assert.ok(!(await page("prior")).includes(firstCode));
  assert.equal(await clean(0,new Date()),null);
  assert.ok(await clean(1,new Date()));
  await dispatchLabRoomAccess(db,p.id);
  view=await inbox();
  assert.equal(view[0].code,firstCode);
  assert.ok(view[1].code && view[1].code!==firstCode);
  assert.equal(await db.labRoomAccessDelivery.count(),2);
  await db.propertyRoom.update({where:{id:rooms[0].id},data:{lockId:null}});
  assert.deepEqual((await inbox()).map(x=>!!x.code),[false,true]);
  assert.ok(!(await page("current")).includes(firstCode));
  assert.deepEqual(await readLabRoomInbox(db,current.id,"current",current.checkOut),[]);
  await db.reservation.update({where:{id:current.id},data:{status:"CANCELLED"}});
  assert.deepEqual(await inbox(),[]);
  assert.equal(await db.accessGrant.count(),0);
  console.log("PASS automatic simulated delivery by physical room, late cleaning, guest portal, timing, pre-check-in, retry, remapping, expiry, cancellation");
} finally { server.close(); await db.$disconnect(); }
