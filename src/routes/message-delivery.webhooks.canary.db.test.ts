import { normalizeGuestJourneyCoordinationPayload } from "../services/guest-journey-coordination-intent-key";
import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { PrismaClient } from "@prisma/client";
import express from "express";
import { buildMessageDeliveryWebhookRouter } from "./message-delivery.webhooks.routes";
import { resolveTwilioStatusCallback } from "../integrations/twilio/twilio.client";
import { CANARY_EMAIL_TAG, configuredCanaryScope } from "../services/guest-journey-canary-receipt-scope";
import { RESEND_QA_RECIPIENT } from "../services/guest-journey-canary-resend-test-mode";
import { recoverDeliveryReceipts as recover } from "../services/message-delivery-receipt-recovery.service";
import { reconcileGuestJourneyCommunicationEvidence as reconcile } from "../services/guest-journey-communications-recovery.service";

test("signed canary callbacks persist early receipts, deliver after exact bind, and never intercept ordinary Legacy", async t=>{
 const url=new URL(process.env.DATABASE_URL??"");assert.equal(url.hostname,"127.0.0.1");assert.equal(url.pathname,"/pin_go_message_delivery_outcomes");
 const db=new PrismaClient(); t.after(()=>db.$disconnect());
 const org=await db.organization.create({data:{name:"signed-fixture"}});
 const p=await db.property.create({data:{name:"signed-test",organizationId:org.id,isTestProperty:true}});
 const email=RESEND_QA_RECIPIENT,phone="+15005550006";
 const r=await db.reservation.create({data:{propertyId:p.id,guestName:"synthetic",guestEmail:email,guestPhone:phone,checkIn:new Date(Date.now()+3600000),checkOut:new Date(Date.now()+86400000)}});
 const journey=await db.guestJourney.create({data:{reservationId:r.id}});
 const account="AC"+"1".repeat(32),smsToken="synthetic-twilio-token",
  resendSecret=Buffer.from("ordinary-fixture-signing-secret"),pilotSecret=Buffer.from("isolated-fixture-signing-secret");
 const env:NodeJS.ProcessEnv={MESSAGE_DELIVERY_WEBHOOKS_ENABLED:"1",MESSAGE_DELIVERY_RECEIPT_INBOX_MODE:"OFF",
  MESSAGE_DELIVERY_RESEND_ACCOUNT_KEY:"fixture-resend",RESEND_WEBHOOK_SECRET:"whsec_"+resendSecret.toString("base64"),
  GUEST_JOURNEY_CANARY_RESEND_WEBHOOK_SECRET:"whsec_"+pilotSecret.toString("base64"),GUEST_JOURNEY_CANARY_EXECUTE:"1",
  GUEST_JOURNEY_CANARY_EMAIL_CALLBACK_ENABLED:"1",GUEST_JOURNEY_CANARY_SMS_CALLBACK_ENABLED:"1",
  GUEST_JOURNEY_CANARY_ORGANIZATION_ID:org.id,GUEST_JOURNEY_CANARY_PROPERTY_ID:p.id,GUEST_JOURNEY_CANARY_RESERVATION_ID:r.id,
  GUEST_JOURNEY_CANARY_EMAIL:email,GUEST_JOURNEY_CANARY_SMS:phone,TWILIO_ACCOUNT_SID:account,TWILIO_AUTH_TOKEN:smsToken,
  PUBLIC_API_BASE_URL:"https://api.example.invalid",NODE_ENV:"production"};
 const scope={organizationId:org.id,propertyId:p.id,reservationId:r.id,smsCallbackEnabled:true};
 const emId="gjfirst_"+"a".repeat(64), smId="gjfirst_"+"b".repeat(64), smSid="SM"+"2".repeat(32), emSid="synthetic-resend-id";
 const make=async(channel:"sms"|"email",id:string)=>{
  const m=await db.messageLog.create({data:{id,provider:channel==="sms"?"twilio":"resend",organizationId:org.id,
   propertyId:p.id,reservationId:r.id,communicationType:"PRECHECKIN",channel,to:channel==="sms"?phone:email,body:"fixture",status:"E7_SENDING"}});
  const i=await db.guestJourneyCoordinationIntent.create({data:{intentKey:id,reservationId:r.id,journeyId:journey.id,intentType:"REQUEST_COMMUNICATION",
   targetEngine:"COMMUNICATIONS",reasonCode:"PRECHECKIN_CANARY_FIRST_SEND",expectedOutcomeCode:"COMMUNICATION_DELIVERY_FINAL",evidenceFingerprint:id,payload:normalizeGuestJourneyCoordinationPayload("REQUEST_COMMUNICATION",{messageLogId:id,communicationType:"PRECHECKIN",channel})!,claimCount:1,status:"WAITING_FOR_EVIDENCE"}});
  await db.guestJourneyCoordinationIntentAttempt.create({data:{intentId:i.id,attemptNumber:1,targetEngine:"COMMUNICATIONS",intentType:"REQUEST_COMMUNICATION",handlerCode:"COMMUNICATION_RETRY_V1",leaseTokenFingerprint:id.slice(8),inputEvidenceFingerprint:id.slice(8),outcome:"WAITING_FOR_EVIDENCE",startedAt:new Date(Date.now()-120000),leaseExpiresAt:new Date(Date.now()-1000),completedAt:new Date()}});
  return {m,i};
 };
 const em=await make("email",emId),sm=await make("sms",smId);
 const legacy=await db.messageLog.create({data:{provider:"twilio",providerMessageId:"SM"+"9".repeat(32),organizationId:org.id,propertyId:p.id,reservationId:r.id,communicationType:"CHECKOUT",channel:"sms",to:phone,body:"fixture",status:"SENT"}});
 const legacyEmail=await db.messageLog.create({data:{provider:"resend",providerMessageId:"legacy-resend-id",organizationId:org.id,propertyId:p.id,reservationId:r.id,communicationType:"CHECKOUT",channel:"email",to:email,body:"fixture",status:"SENT"}});
 const app=express();app.use(express.json({verify:(req:any,_res,buf)=>{req.rawBody=buf;}}));app.use(express.urlencoded({extended:false}));
 app.use(buildMessageDeliveryWebhookRouter(db,env));
 const server=app.listen(0,"127.0.0.1");await once(server,"listening");
 t.after(()=>new Promise<void>((resolve,reject)=>server.close(err=>err?reject(err):resolve())));
 const base="http://127.0.0.1:"+(server.address() as {port:number}).port;
 const twilio=async(path:string,sid:string,opts:{valid?:boolean;to?:string;account?:string}={})=>{
  const p={AccountSid:opts.account??account,MessageSid:sid,MessageStatus:"delivered",To:opts.to??phone};
  const signature=createHmac("sha1",smsToken).update("https://api.example.invalid"+path+Object.keys(p).sort().map(k=>k+p[k as keyof typeof p]).join("")).digest("base64");
  return fetch(base+path,{method:"POST",body:new URLSearchParams(p),headers:{"x-twilio-signature":opts.valid===false?"invalid":signature}});
 };
 const resendEventAt=new Date().toISOString();
 const resend=async(path:string,id:string,sid:string,tag?:string,opts:{valid?:boolean;to?:string;ordinarySecret?:boolean}={})=>{
  const body=JSON.stringify({type:"email.delivered",created_at:resendEventAt,data:{email_id:sid,to:[opts.to??email],...(tag?{tags:{[CANARY_EMAIL_TAG]:tag}}:{})}});
  const ts=String(Math.floor(Date.now()/1000)),secret=opts.ordinarySecret?resendSecret:pilotSecret;
  const sig=createHmac("sha256",secret).update(id+"."+ts+"."+body).digest("base64");
  return fetch(base+path,{method:"POST",body,headers:{"content-type":"application/json","svix-id":id,"svix-timestamp":ts,"svix-signature":"v1,"+(opts.valid===false?"invalid":sig)}});
 };
 const sp="/webhooks/delivery/twilio/canary/"+smId,rp="/webhooks/delivery/resend/canary",shared="/webhooks/delivery/resend";
 const fullScope={...scope,messageLogId:smId},fullEmailScope={...scope,messageLogId:emId};
 assert.equal(resolveTwilioStatusCallback(env,fullScope,phone),"https://api.example.invalid"+sp);
 assert.equal(resolveTwilioStatusCallback(env,{...fullScope,reservationId:"wrong"},phone),"https://api.example.invalid/webhooks/delivery/twilio");
 assert.equal(configuredCanaryScope(env,"email",fullEmailScope,email),true);
 assert.equal(configuredCanaryScope(env,"email",fullEmailScope,"outside@example.test"),false);
 assert.equal((await twilio(sp,smSid,{valid:false})).status,403);
 assert.equal((await twilio(sp,smSid,{account:"AC"+"3".repeat(32)})).status,403);
 assert.equal((await twilio(sp,smSid,{to:"+15005550007"})).status,404);
 assert.equal((await resend(rp,"invalid",emSid,emId,{valid:false})).status,403);
 assert.equal((await resend(rp,"wrong-key",emSid,emId,{ordinarySecret:true})).status,403);
 assert.equal((await resend(rp,"no-tag",emSid)).status,202);
 assert.equal((await resend(rp,"wrong-recipient",emSid,emId,{to:"outside@example.test"})).status,202);
 // Shared ingress is off by default: the signed early event follows Legacy,
 // finds no bound provider ID, and must not capture or apply evidence.
 const disabled=await resend(shared,"shared-disabled",emSid,emId,{ordinarySecret:true});
 assert.equal(disabled.status,200);assert.deepEqual(await disabled.json(),{ok:true,matched:false,applied:false});
 env.GUEST_JOURNEY_CANARY_EMAIL_SHARED_WEBHOOK_ENABLED="1";
 assert.equal((await resend(shared,"mode-off",emSid,emId,{ordinarySecret:true})).status,202);
 env.GUEST_JOURNEY_CANARY_RESEND_TEST_MODE="1";
 assert.equal((await resend(shared,"binding-off",emSid,emId,{ordinarySecret:true})).status,202);
 env.MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED="1";
 env.GUEST_JOURNEY_CANARY_RESEND_TEST_ACCOUNT_KEY="different-namespace";
 assert.equal((await resend(shared,"wrong-namespace",emSid,emId,{ordinarySecret:true})).status,202);
 env.GUEST_JOURNEY_CANARY_RESEND_TEST_ACCOUNT_KEY="fixture-resend";
 assert.equal((await resend(shared,"invalid-shared",emSid,emId,{ordinarySecret:true,valid:false})).status,403);
 assert.equal((await resend(shared,"wrong-shared-secret",emSid,emId)).status,403);
 assert.equal((await resend(shared,"unknown-tag",emSid,"gjfirst_"+"c".repeat(64),{ordinarySecret:true})).status,202);
 assert.equal((await resend(shared,"malformed-tag",emSid,"invalid",{ordinarySecret:true})).status,202);
 assert.equal((await resend(shared,"wrong-tag-legacy-id",legacyEmail.providerMessageId!,"gjfirst_"+"c".repeat(64),{ordinarySecret:true})).status,202);
 assert.equal((await db.messageLog.findUniqueOrThrow({where:{id:legacyEmail.id}})).providerDeliveryStatus,null);
 assert.equal((await resend(shared,"wrong-shared-recipient",emSid,emId,{ordinarySecret:true,to:"outside@example.test"})).status,202);
 await db.property.update({where:{id:p.id},data:{isTestProperty:false}});
 assert.equal((await resend(shared,"real-property",emSid,emId,{ordinarySecret:true})).status,202);
 await db.property.update({where:{id:p.id},data:{isTestProperty:true}});
 await db.messageLog.update({where:{id:emId},data:{providerAccountKey:"wrong-account"}});
 assert.equal((await resend(shared,"wrong-account-binding",emSid,emId,{ordinarySecret:true})).status,202);
 await db.messageLog.update({where:{id:emId},data:{providerAccountKey:null,providerMessageId:"different-resend-id"}});
 assert.equal((await resend(shared,"wrong-provider-id",emSid,emId,{ordinarySecret:true})).status,202);
 await db.messageLog.update({where:{id:emId},data:{providerMessageId:null}});
 assert.equal(await db.messageDeliveryReceipt.count(),0);
 assert.equal((await twilio(sp,smSid)).status,204);
 const reply=await resend(shared,"email-early",emSid,emId,{ordinarySecret:true});assert.equal(reply.status,200);assert.equal((await reply.json()).retained,true);
 assert.equal(await db.messageDeliveryReceipt.count(),2);
 assert.equal((await recover(db,{MESSAGE_DELIVERY_RECEIPT_RECOVERY_MODE:"APPLY"},scope)).processed,0);
 await db.messageLog.update({where:{id:emId},data:{providerMessageId:emSid,providerAccountKey:"fixture-resend"}});
 await db.messageLog.update({where:{id:smId},data:{providerMessageId:smSid,providerAccountKey:account}});
 const result=await recover(db,{MESSAGE_DELIVERY_RECEIPT_RECOVERY_MODE:"APPLY"},scope);
 assert.equal(result.processed,2);assert.equal(result.providerCalls,0);
 for(const {m,i} of [em,sm]){
  assert.equal((await db.messageLog.findUniqueOrThrow({where:{id:m.id}})).providerDeliveryStatus,"DELIVERED");
  const terminal=await reconcile(db,{intentId:i.id,organizationId:org.id,propertyId:p.id});
  assert.equal(terminal.action,"RECOVERED");assert.equal(terminal.providerCalls,0);
  assert.equal((await db.guestJourneyCoordinationIntent.findUniqueOrThrow({where:{id:i.id}})).status,"SUCCEEDED");
 }
 assert.equal((await twilio(sp,smSid)).status,204);
 // Both authenticated routes deduplicate the exact event. No resend.
 assert.equal((await resend(shared,"email-early",emSid,emId,{ordinarySecret:true})).status,200);
 assert.equal((await resend(rp,"email-early",emSid,emId)).status,200);
 assert.equal(await db.messageDeliveryReceipt.count(),2);
 // Repeat the identical signed-email event body, not a new event with a changed timestamp.
 const duplicate=await recover(db,{MESSAGE_DELIVERY_RECEIPT_RECOVERY_MODE:"APPLY"},scope);assert.equal(duplicate.processed,0);
 assert.equal((await twilio("/webhooks/delivery/twilio",legacy.providerMessageId!)).status,204);
 const normal=await resend("/webhooks/delivery/resend","legacy-email",legacyEmail.providerMessageId!,undefined,{ordinarySecret:true});
 assert.equal(normal.status,200);assert.equal((await normal.json()).matched,true);
 for(const m of [legacy,legacyEmail])assert.equal((await db.messageLog.findUniqueOrThrow({where:{id:m.id}})).providerDeliveryStatus,"DELIVERED");
 assert.equal(await db.messageDeliveryReceipt.count(),2,"ordinary paths did not retain global receipts");
 env.GUEST_JOURNEY_CANARY_EXECUTE="0";
 assert.equal((await twilio(sp,smSid)).status,404);
 assert.equal((await resend(rp,"off",emSid,emId)).status,404);
 assert.equal((await resend(shared,"off-shared",emSid,emId,{ordinarySecret:true})).status,202);
 assert.equal(await db.messageDeliveryReceipt.count(),2);
 // When the shared flag is deliberately off, normal webhook behavior remains.
 env.GUEST_JOURNEY_CANARY_EMAIL_SHARED_WEBHOOK_ENABLED="0";
 const legacyOff=await resend(shared,"ordinary-off",legacyEmail.providerMessageId!,undefined,{ordinarySecret:true});
 assert.equal(legacyOff.status,200);assert.equal((await legacyOff.json()).matched,true);
});
