import { createHash } from "node:crypto";
import { normalizeGuestJourneyCoordinationPayload } from "./guest-journey-coordination-intent-key";
import assert from "node:assert/strict";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import { recoverDeliveryReceipts as recover } from "./message-delivery-receipt-recovery.service";
import { reconcileGuestJourneyCommunicationEvidence as reconcile } from "./guest-journey-communications-recovery.service";
import { runPrecheckinCanary } from "./guest-journey-precheckin-canary.service";
const enabled={MESSAGE_DELIVERY_RECEIPT_RECOVERY_MODE:"APPLY"};
const goodTime=new Date(Date.now()-60000);
test("exact test-property receipt recovery, both channels, no replay or cross-scope touch",async()=>{
 const url=new URL(process.env.DATABASE_URL??"");
 assert.equal(url.hostname,"127.0.0.1"); assert.equal(url.pathname,"/pin_go_message_delivery_outcomes");
 const db=new PrismaClient();
 const org=await db.organization.create({data:{name:"lab-org"}});
 const org2=await db.organization.create({data:{name:"other-org"}});
 const testProperty=await db.property.create({data:{name:"test",organizationId:org.id,isTestProperty:true}});
 const otherProperty=await db.property.create({data:{name:"outside",organizationId:org2.id,isTestProperty:true}});
 const realClass=await db.property.create({data:{name:"synthetic-real-class",organizationId:org.id,isTestProperty:false}});
 const makeRes=async(propertyId:string)=>db.reservation.create({data:{propertyId,guestName:"fixture",checkIn:new Date(Date.now()+3600000),checkOut:new Date(Date.now()+86400000)}});
 const stay=await makeRes(testProperty.id), otherStay=await makeRes(otherProperty.id), samePropOtherStay=await makeRes(testProperty.id), realStay=await makeRes(realClass.id);
 const journeys=new Map<string,string>();
 for(const r of [stay,otherStay,samePropOtherStay,realStay]) journeys.set(r.id,(await db.guestJourney.create({data:{reservationId:r.id}})).id);
 const smsAccount="AC"+"a".repeat(32), emailAccount="fixture-resend";
 const create=async(label:string,channel:"sms"|"email",r:typeof stay,p:typeof testProperty,reason="PRECHECKIN_CANARY_FIRST_SEND",state:"WAITING_FOR_EVIDENCE"|"PENDING"="WAITING_FOR_EVIDENCE",wrongAccount=false)=>{
   const provider=channel==="sms"?"twilio":"resend", account=channel==="sms"?smsAccount:emailAccount;
   const message=await db.messageLog.create({data:{provider,providerAccountKey:account,providerMessageId:label,organizationId:p.organizationId,propertyId:p.id,reservationId:r.id,communicationType:"PRECHECKIN",channel,to:"fixture@example.test",body:"fixture",status:"E7_SENDING"}});
   const intent=await db.guestJourneyCoordinationIntent.create({data:{intentKey:label,reservationId:r.id,journeyId:journeys.get(r.id)!,intentType:"REQUEST_COMMUNICATION",targetEngine:"COMMUNICATIONS",reasonCode:reason,expectedOutcomeCode:"COMMUNICATION_DELIVERY_FINAL",evidenceFingerprint:label,payload:normalizeGuestJourneyCoordinationPayload("REQUEST_COMMUNICATION",{messageLogId:message.id,communicationType:"PRECHECKIN",channel})!,claimCount:1,status:state}});
   await db.guestJourneyCoordinationIntentAttempt.create({data:{intentId:intent.id,attemptNumber:1,targetEngine:"COMMUNICATIONS",intentType:"REQUEST_COMMUNICATION",handlerCode:"COMMUNICATION_RETRY_V1",leaseTokenFingerprint:createHash("sha256").update(label).digest("hex"),inputEvidenceFingerprint:createHash("sha256").update(label).digest("hex"),outcome:"WAITING_FOR_EVIDENCE",startedAt:new Date(goodTime.getTime()-60000),leaseExpiresAt:new Date(goodTime.getTime()-1000),completedAt:goodTime}});
   const receipt=await db.messageDeliveryReceipt.create({data:{id:label,provider,accountKey:wrongAccount?emailAccount+"_different":account,eventKey:label,fingerprint:label,providerMessageId:label,deliveryStatus:"DELIVERED",eventAt:goodTime,deliveredAt:goodTime}});
   return {message,intent,receipt};
 };
 try {
  const email=await create("allowed-email","email",stay,testProperty);
  const sms=await create("allowed-sms","sms",stay,testProperty);
  const excluded=await Promise.all([
   create("other-org","email",otherStay,otherProperty),
   create("other-reservation","email",samePropOtherStay,testProperty),
   create("real-property","email",realStay,realClass),
   create("ordinary-message","email",stay,testProperty,"PRECHECKIN_FIRST_SEND_REQUIRED"),
   create("pending-intent","email",stay,testProperty,"PRECHECKIN_CANARY_FIRST_SEND","PENDING"),
   create("wrong-account","email",stay,testProperty,"PRECHECKIN_CANARY_FIRST_SEND","WAITING_FOR_EVIDENCE",true),
  ]);
  const scope={organizationId:org.id,propertyId:testProperty.id,reservationId:stay.id,smsCallbackEnabled:false};
  const off=await recover(db,{},scope);assert.equal(off.processed,0);
  await assert.rejects(recover(db,enabled,{...scope,reservationId:""}),/SCOPE_INVALID/);
  const first=await recover(db,enabled,scope);assert.deepEqual(first,{examined:1,processed:1,providerCalls:0});
  assert.equal((await db.messageDeliveryReceipt.findUniqueOrThrow({where:{id:email.receipt.id}})).processedMessageLogId,email.message.id);
  assert.equal((await db.messageDeliveryReceipt.findUniqueOrThrow({where:{id:sms.receipt.id}})).processedAt,null);
  const second=await recover(db,enabled,{...scope,smsCallbackEnabled:true});assert.deepEqual(second,{examined:1,processed:1,providerCalls:0});
  assert.equal((await db.messageDeliveryReceipt.findUniqueOrThrow({where:{id:sms.receipt.id}})).processedMessageLogId,sms.message.id);
  for(const x of excluded){const receipt=await db.messageDeliveryReceipt.findUniqueOrThrow({where:{id:x.receipt.id}});assert.equal(receipt.attempts,0);assert.equal(receipt.processedAt,null);assert.equal((await db.messageLog.findUniqueOrThrow({where:{id:x.message.id}})).deliveredAt,null);}
  assert.equal((await recover(db,enabled,{...scope,smsCallbackEnabled:true})).processed,0);
  for (const x of [email,sms]) {
   const row=await db.messageLog.findUniqueOrThrow({where:{id:x.message.id}});assert.equal(row.providerDeliveryStatus,"DELIVERED");assert.equal(row.status,"E7_SENDING");assert.equal(row.retryCount,0);
   const result=await reconcile(db,{intentId:x.intent.id,organizationId:org.id,propertyId:testProperty.id});
   assert.equal(result.action,"RECOVERED");assert.equal(result.providerCalls,0);
   assert.equal((await db.guestJourneyCoordinationIntent.findUniqueOrThrow({where:{id:x.intent.id}})).status,"SUCCEEDED");
   const replay=await reconcile(db,{intentId:x.intent.id,organizationId:org.id,propertyId:testProperty.id});
   assert.equal(replay.action,"NOT_REQUIRED");assert.equal(replay.providerCalls,0);
  }
 } finally {await db.$disconnect();}
});
test("disabled canary has no DB access; real-property scope refuses materialization",async()=>{
 const original={...process.env};
 const config={} as any;
 const db=new Proxy({}, {get(){throw Error("unexpected DB access");}}) as PrismaClient;
 try{
  process.env.GUEST_JOURNEY_CANARY_EXECUTE="0"; await runPrecheckinCanary(db,config,new Date());
  Object.assign(process.env,{GUEST_JOURNEY_CANARY_EXECUTE:"1",GUEST_JOURNEY_CANARY_ORGANIZATION_ID:"org",GUEST_JOURNEY_CANARY_PROPERTY_ID:"property",GUEST_JOURNEY_CANARY_RESERVATION_ID:"reservation",GUEST_JOURNEY_CANARY_EMAIL:"fixture@example.test",GUEST_JOURNEY_CANARY_SMS:"fixture",MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED:"1"});
  const fake={reservation:{findFirst:async(a:any)=>{assert.equal(a.where.property.isTestProperty,true);return null;}}} as unknown as PrismaClient;
  await assert.rejects(runPrecheckinCanary(fake,config,new Date()),/TEST_RESERVATION_REQUIRED/);
 } finally{for(const k of Object.keys(process.env)){if(!(k in original))delete process.env[k];}Object.assign(process.env,original);}
});
