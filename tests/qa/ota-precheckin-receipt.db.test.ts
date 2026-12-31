import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { PrismaClient, Prisma } from "@prisma/client";
import { otaPrecheckinReceiptId, readOtaPrecheckinReceipt } from "../../src/channex-messaging/ota-precheckin-receipt.js";

const url = new URL(process.env.DATABASE_URL ?? "");
assert.equal(url.hostname,"127.0.0.1");
assert.equal(url.pathname,"/pingo_ota_revision");
const p=new PrismaClient();
const a={organizationId:"lab_org",propertyId:"lab_prop",id:"lab_res",externalId:"synthetic_booking",
 provider:"AIRBNB" as const,checkIn:new Date("2027-01-03T18:00:00Z"),checkOut:new Date("2027-01-06T15:00:00Z")};
const base={organizationId:a.organizationId,propertyId:a.propertyId,reservationId:a.id,provider:"channex",channel:"channex",
 communicationType:"PRECHECKIN",to:"synthetic_thread",body:"synthetic_non_sensitive_metadata"};

test("native receipt claim protects concurrent producers, migration mode and changed dates",async()=>{
 try {
  const id=otaPrecheckinReceiptId(a), extension={...a,checkOut:new Date(+a.checkOut+86400000)};
  assert.equal(otaPrecheckinReceiptId(extension),id);
  assert.notEqual(otaPrecheckinReceiptId({...a,checkIn:new Date(+a.checkIn+7200000)}),id);
  assert.equal(await readOtaPrecheckinReceipt(p,a),null);
  const claims=await Promise.all(Array.from({length:12},async()=>{try{await p.messageLog.create({data:{...base,id,status:"CHANNEX_SENDING"}});return true;}catch(e){if(e instanceof Prisma.PrismaClientKnownRequestError&&e.code==="P2002")return false;throw e;}}));
  assert.equal(claims.filter(Boolean).length,1);
  assert.equal(await readOtaPrecheckinReceipt(p,extension),"UNKNOWN");
  await p.messageLog.update({where:{id},data:{status:"SENT"}});
  assert.equal(await readOtaPrecheckinReceipt(p,extension),"SENT");
  assert.equal(await readOtaPrecheckinReceipt(p,{...a,checkIn:new Date(+a.checkIn+7200000)}),null);
  await p.messageLog.delete({where:{id}});
  const oldId="abcomm_"+createHash("sha256").update(JSON.stringify([a.organizationId,a.propertyId,a.id,a.externalId,"PRECHECKIN",a.checkIn.toISOString(),a.checkOut.toISOString(),null,null])).digest("hex");
  await p.messageLog.create({data:{...base,id:oldId,status:"SENT"}});
  assert.equal(await readOtaPrecheckinReceipt(p,a),"SENT");
  assert.equal(await readOtaPrecheckinReceipt(p,extension),"UNKNOWN");
  assert.equal(await readOtaPrecheckinReceipt(p,{...a,organizationId:"different_org"}),null);
  assert.equal(await p.messageLog.count(),1);
  console.log("NATIVE_PRECHECKIN_RECEIPT_PROOF",JSON.stringify({concurrentClaims:claims.filter(Boolean).length,legacyExact:"SENT",legacyAmbiguous:"UNKNOWN",newArrival:"ELIGIBLE",otherOrganization:"ISOLATED"}));
 } finally {await p.$disconnect();}
});
