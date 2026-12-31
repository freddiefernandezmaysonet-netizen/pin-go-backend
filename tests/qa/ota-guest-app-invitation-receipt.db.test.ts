import assert from "node:assert/strict";
import test from "node:test";
import { PrismaClient, Prisma } from "@prisma/client";
import { otaGuestAppInvitationReceiptId, readOtaGuestAppInvitationReceipt } from "../../src/channex-messaging/ota-guest-app-invitation-receipt.js";
const dburl=new URL(process.env.DATABASE_URL??"");
assert.equal(dburl.hostname,"127.0.0.1");assert.equal(dburl.pathname,"/pingo_ota_revision");assert.equal(process.env.NODE_ENV,"test");
const db=new PrismaClient();
const scope={organizationId:"lab_org",propertyId:"lab_prop",id:"lab_res",externalId:"synthetic_booking",provider:"AIRBNB" as const};
const url="https://synthetic.invalid/guest/app/synthetic_token_1234567",next="https://synthetic.invalid/guest/app/synthetic_replacement_456789";
const base={organizationId:scope.organizationId,propertyId:scope.propertyId,reservationId:scope.id,channel:"channex",provider:"channex",communicationType:"GUEST_APP_ACTIVATION",to:"synthetic_thread",body:"synthetic_metadata_only"};
test("native link-scoped receipt, cross-route atomic claim, replacement and historical uncertainty",async()=>{
 try{
 const id=otaGuestAppInvitationReceiptId(scope,url),nextId=otaGuestAppInvitationReceiptId(scope,next);
 assert.notEqual(id,nextId);assert.notEqual(id,otaGuestAppInvitationReceiptId({...scope,provider:"BOOKING_COM"},url));
 assert.notEqual(id,otaGuestAppInvitationReceiptId({...scope,organizationId:"other"},url));
 assert.doesNotMatch(id,/synthetic_token|https|guest\/app/);
 assert.equal(await readOtaGuestAppInvitationReceipt(db,scope,url),null);
 const claims=await Promise.all(Array.from({length:12},async(_,i)=>{try{await db.messageLog.create({data:{...base,id,status:i%2?"CHANNEX_SENDING":"AIRBNB_SENDING"}});return true;}catch(e){if(e instanceof Prisma.PrismaClientKnownRequestError&&e.code==="P2002")return false;throw e;}}));
 assert.equal(claims.filter(Boolean).length,1);assert.equal(await readOtaGuestAppInvitationReceipt(db,scope,url),"UNKNOWN");
 await db.messageLog.update({where:{id},data:{status:"SENT"}});assert.equal(await readOtaGuestAppInvitationReceipt(db,scope,url),"SENT");
 assert.equal(await readOtaGuestAppInvitationReceipt(db,scope,next),null);
 await db.messageLog.create({data:{...base,id:nextId,status:"SENT"}});
 assert.equal(await readOtaGuestAppInvitationReceipt(db,scope,next),"SENT");
 assert.equal(await readOtaGuestAppInvitationReceipt(db,{...scope,organizationId:"other"},url),null);
 await db.messageLog.deleteMany({where:{id:{in:[id,nextId]}}});
 await db.messageLog.create({data:{...base,id:"otacomm_legacy_test",status:"SENT"}});
 assert.equal(await readOtaGuestAppInvitationReceipt(db,scope,url),"LEGACY_ACCEPTED");
 assert.equal(await readOtaGuestAppInvitationReceipt(db,scope,next),"LEGACY_ACCEPTED");
 await db.messageLog.update({where:{id:"otacomm_legacy_test"},data:{status:"CHANNEX_UNKNOWN"}});
 assert.equal(await readOtaGuestAppInvitationReceipt(db,scope,next),"UNKNOWN");
 console.log("NATIVE_INVITE_PROOF",JSON.stringify({claims:1,changedLink:"NEW",legacy:"UNVERSIONED_HELD",uncertain:"HELD",otherOrg:"ISOLATED"}));
 }finally{await db.$disconnect();}
});
