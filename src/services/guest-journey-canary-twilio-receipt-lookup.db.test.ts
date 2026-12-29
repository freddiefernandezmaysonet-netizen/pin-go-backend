import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { fetchTwilioMessage, makeScopedTwilioReceiptLookup } from "./guest-journey-canary-twilio-receipt-lookup.service.js";
import { materializeScopedPrecheckin } from "./guest-journey-precheckin-materialization.service.js";
import { reconcileGuestJourneyCommunicationEvidence } from "./guest-journey-communications-recovery.service.js";

test("canary GET recovers a lost SMS callback from provider evidence, preserves dispatch, never sends or fabricates receipt", async t => {
  const url = new URL(process.env.DATABASE_URL ?? "");
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.pathname, "/pin_go_message_delivery_outcomes");
  const db = new PrismaClient(); t.after(()=>db.$disconnect());
  const org = await db.organization.create({data:{name:"lookup-qa"}});
  const p = await db.property.create({data:{organizationId:org.id,name:"lookup test",isTestProperty:true,timezone:"America/Puerto_Rico"}});
  const phone="+15005550006", sender="+15005550007", account="AC"+"c".repeat(32), sid="SM"+"d".repeat(32);
  const seedTime = new Date(Date.now()-600_000);
  const r=await db.reservation.create({data:{propertyId:p.id,guestName:"synthetic",guestPhone:phone,
    source:"DIRECT_BOOKING",status:"ACTIVE",paymentState:"PAID",checkIn:new Date(Date.now()+3600000),checkOut:new Date(Date.now()+86400000),
    externalRaw:{consent:{smsConsent:true,acceptedAt:seedTime.toISOString()}},guestJourney:{create:{}}}});
  const scope={organizationId:org.id,propertyId:p.id,reservationId:r.id};
  const env:NodeJS.ProcessEnv={GUEST_JOURNEY_CANARY_SMS_LOOKUP_ENABLED:"1",GUEST_JOURNEY_CANARY_EXECUTE:"1",
    GUEST_JOURNEY_CANARY_SMS_CALLBACK_ENABLED:"1",MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED:"1",
    GUEST_JOURNEY_CANARY_ORGANIZATION_ID:org.id,GUEST_JOURNEY_CANARY_PROPERTY_ID:p.id,GUEST_JOURNEY_CANARY_RESERVATION_ID:r.id,
    GUEST_JOURNEY_CANARY_SMS:phone,GUEST_JOURNEY_CANARY_EMAIL:"unused@example.test",TWILIO_ACCOUNT_SID:account,
    TWILIO_API_KEY:"synthetic-key",TWILIO_API_SECRET:"synthetic-secret",TWILIO_FROM_NUMBER:sender};
  await materializeScopedPrecheckin(db,{organizationId:org.id,propertyId:p.id},r.id,new Date(),undefined,{email:"unused@example.test",sms:phone});
  const m=await db.messageLog.findFirstOrThrow({where:{reservationId:r.id,channel:"sms"}});
  const i=await db.guestJourneyCoordinationIntent.findFirstOrThrow({where:{reservationId:r.id}});
  assert.equal((i.payload as {channel?:string}).channel,"SMS","materialization uses the real canonical payload");
  const dispatch=await db.messageDispatchLog.findFirstOrThrow({where:{reservationId:r.id,channel:"sms",type:"PRECHECKIN"}});
  assert.equal(dispatch.status,"E7_OWNED");
  const hash=createHash("sha256").update("lookup attempt").digest("hex");
  await db.messageLog.update({where:{id:m.id},data:{status:"E7_SENDING",providerAccountKey:account,providerMessageId:sid,retryCount:1}});
  await db.guestJourneyCoordinationIntent.update({where:{id:i.id},data:{status:"WAITING_FOR_EVIDENCE",claimCount:1,nextActionAt:null}});
  await db.guestJourneyCoordinationIntentAttempt.create({data:{intentId:i.id,attemptNumber:1,targetEngine:"COMMUNICATIONS",intentType:"REQUEST_COMMUNICATION",
    handlerCode:"COMMUNICATION_RETRY_V1",leaseTokenFingerprint:hash,inputEvidenceFingerprint:hash,outcome:"WAITING_FOR_EVIDENCE",
    startedAt:seedTime,leaseExpiresAt:new Date(+seedTime+1000),completedAt:new Date(+seedTime+2000)}});
  const delivered={sid,accountSid:account,to:phone,from:sender,status:"delivered",errorCode:null,dateUpdated:new Date()};
  let reads=0;
  const inspect=(value=delivered)=>makeScopedTwilioReceiptLookup(async(a,s)=>{
    assert.equal(a,account);assert.equal(s,sid);reads++;return value;
  });
  const disabled=inspect();
  assert.equal((await disabled(db,{...env,GUEST_JOURNEY_CANARY_SMS_LOOKUP_ENABLED:"0"},new Date())).action,"OFF");
  assert.equal((await disabled(db,{...env,GUEST_JOURNEY_CANARY_RESERVATION_ID:"other"},new Date())).providerReads,0);
  await db.property.update({where:{id:p.id},data:{isTestProperty:false}});
  assert.equal((await disabled(db,env,new Date())).providerReads,0);
  await db.property.update({where:{id:p.id},data:{isTestProperty:true}});
  assert.equal(reads,0);
  assert.equal((await disabled(db,env,new Date(+seedTime+3000))).action,"GRACE_OR_ATTEMPT");
  const duplicate=await db.messageLog.create({data:{channel:"sms",to:phone,body:"synthetic duplicate",provider:"twilio",providerMessageId:sid}});
  assert.equal((await disabled(db,env,new Date())).action,"CORRELATION_AMBIGUOUS");
  await db.messageLog.update({where:{id:duplicate.id},data:{providerMessageId:"SM"+"e".repeat(32)}});
  assert.equal(reads,0);
  assert.equal((await inspect({...delivered,to:"+15005550008"})(db,env,new Date())).action,"PROVIDER_CORRELATION_MISMATCH");
  assert.equal((await inspect({...delivered,accountSid:"AC"+"f".repeat(32)})(db,env,new Date())).action,"PROVIDER_CORRELATION_MISMATCH");
  const pending=inspect({...delivered,status:"sent"});
  assert.equal((await pending(db,env,new Date())).action,"NOT_DELIVERED");
  assert.equal((await pending(db,env,new Date())).action,"LOOKUP_LIMIT");
  assert.equal((await db.messageLog.findUniqueOrThrow({where:{id:m.id}})).providerDeliveryStatus,null);
  const lookup=inspect(), first=await lookup(db,env,new Date());
  assert.deepEqual(first,{action:"DELIVERY_RECORDED",providerReads:1,providerSends:0});
  const updated=await db.messageLog.findUniqueOrThrow({where:{id:m.id}});
  assert.equal(updated.providerDeliveryStatus,"DELIVERED");assert.equal(updated.retryCount,1);
  assert.ok(updated.deliveredAt);
  assert.equal(await db.messageDeliveryReceipt.count({where:{providerMessageId:sid}}),0,"no fake webhook receipt");
  const audit=await db.apmsAuditEntry.findUniqueOrThrow({where:{decisionId:`guest-journey:communications:${i.id}:1:twilio-status-observed`}});
  assert.equal((audit.metadata as {source?:string}).source,"TWILIO_MESSAGE_RESOURCE_GET");
  assert.equal((audit.metadata as {providerSends?:number}).providerSends,0);
  const recon=await reconcileGuestJourneyCommunicationEvidence(db,{intentId:i.id,organizationId:org.id,propertyId:p.id});
  assert.equal(recon.action,"RECOVERED");assert.equal(recon.providerCalls,0);
  assert.equal((await db.guestJourneyCoordinationIntent.findUniqueOrThrow({where:{id:i.id}})).status,"SUCCEEDED");
  assert.equal((await db.messageDispatchLog.findUniqueOrThrow({where:{id:dispatch.id}})).status,"E7_OWNED");
  assert.equal(await db.messageLog.count({where:{reservationId:r.id,channel:"sms"}}),1);
  assert.equal((await lookup(db,env,new Date())).providerReads,0);
  assert.equal(reads,4);
});


test("Twilio recovery transport authenticates one exact fixed-host GET, with timeout and no redirects", async()=>{
  const account="AC"+"a".repeat(32), sid="SM"+"b".repeat(32), phone="+15005550006", from="+15005550007";
  const env={TWILIO_ACCOUNT_SID:account,TWILIO_API_KEY:"fixture-key",TWILIO_API_SECRET:"fixture-secret"};
  let calls=0;
  const transport=(async(url,options)=>{
    calls++;
    assert.equal(String(url),`https://api.twilio.com/2010-04-01/Accounts/${account}/Messages/${sid}.json`);
    assert.equal(options?.method,"GET");assert.equal(options?.redirect,"error");assert.ok(options?.signal instanceof AbortSignal);
    assert.equal(new Headers(options?.headers).get("authorization"),"Basic "+Buffer.from("fixture-key:fixture-secret").toString("base64"));
    return Response.json({sid,account_sid:account,to:phone,from,status:"delivered",error_code:null,date_updated:"Tue, 29 Dec 2026 16:22:47 +0000"});
  }) as typeof fetch;
  const r=await fetchTwilioMessage(account,sid,env,transport);
  assert.equal(r.status,"delivered");assert.equal(r.accountSid,account);assert.equal(r.dateUpdated?.toISOString(),"2026-12-29T16:22:47.000Z");
  await assert.rejects(fetchTwilioMessage(account,"invalid",env,transport),/IDENTITY_INVALID/);
  assert.equal(calls,1);
});
