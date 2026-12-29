import { recoverDirectPrecheckinSms } from "./guest-journey-direct-precheckin-sms-lookup.service";
import assert from "node:assert/strict";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import { resolveGuestJourneyCommunicationsOwnerConfig } from "./guest-journey-communications-owner.config";
import { runGuestJourneyCommunicationsOwnerCycle } from "./guest-journey-communications-owner-cycle.service";
import { executeGuestJourneyCommunicationDeliveryAdapter } from "./guest-journey-communications-delivery-adapter.service";
import { materializeDirectPrecheckinIfOwned,runDirectPrecheckinOwner } from "./guest-journey-direct-precheckin.service";
import { reserveLegacyDirectPrecheckin } from "./guest-journey-direct-precheckin-legacy-fence.service";
import { DIRECT_PRECHECKIN_REASON, DIRECT_PRECHECKIN_EMAIL_TAG, directPrecheckinScope } from "./guest-journey-direct-precheckin-scope";
import { buildMessageDeliveryWebhookRouter } from "../routes/message-delivery.webhooks.routes";
import { resolveTwilioStatusCallback } from "../integrations/twilio/twilio.client";
import express from "express";
import { createHmac, createHash } from "node:crypto";
import { once } from "node:events";

test("native Direct Booking scoped transition: legacy ownership, real E7 claims, signed early receipts, one attempt per channel, safe rollback", async t=>{
 const url=new URL(process.env.DATABASE_URL??"");assert.equal(url.hostname,"127.0.0.1");
 assert.ok(url.pathname==="/pin_go_message_delivery_outcomes"||(url.pathname==="/postgres"&&url.username==="qa_local"&&url.port==="56547"));
 const db=new PrismaClient(),saved={...process.env};t.after(async()=>{for(const key of Object.keys(process.env))if(!(key in saved))delete process.env[key];Object.assign(process.env,saved);await db.$disconnect()});
 const org=await db.organization.create({data:{name:"direct-handoff-lab"}});
 const prop=await db.property.create({data:{organizationId:org.id,name:"real-class synthetic",isTestProperty:false,isPublicBookable:false,distributionEnabled:false,timezone:"America/Puerto_Rico"}});
 const other=await db.property.create({data:{organizationId:org.id,name:"outside scope"}});
 const now=new Date(),email="direct@example.test",phone="+15005550006",account="AC"+"4".repeat(32),emailAccount="direct-fixture",smSid="SM"+createHash("md5").update(org.id+"sms").digest("hex"),emSid="fixture-direct-resend-"+org.id;
 const make=async(data:Record<string,any>={})=>db.reservation.create({data:{propertyId:prop.id,guestName:"Fixture",guestEmail:email,guestPhone:phone,source:"DIRECT_BOOKING",paymentState:"PAID",checkIn:new Date(+now+20*3600000),checkOut:new Date(+now+44*3600000),externalRaw:{consent:{smsConsent:true,acceptedAt:now.toISOString()}},guestJourney:{create:{}},...data},include:{property:true}});
 const legacy=await make(),r=await make(),wrong=await make({propertyId:other.id}),ota=await make({source:"CHANNEX",externalProvider:"CHANNEX",externalId:"fake-ota"}),manual=await make({source:"MANUAL"}),unpaid=await make({paymentState:"NONE"}),cancelled=await make({status:"CANCELLED",cancelledAt:now}),late=await make({externalRaw:{}}),tooEarly=await make({checkIn:new Date(+now+30*3600000)});
 const config=resolveGuestJourneyCommunicationsOwnerConfig({});
 const env={GUEST_JOURNEY_DIRECT_PRECHECKIN_RECEIPTS_ENABLED:"1",GUEST_JOURNEY_DIRECT_PRECHECKIN_ORGANIZATION_ID:org.id,
 GUEST_JOURNEY_DIRECT_PRECHECKIN_PROPERTY_ID:prop.id,GUEST_JOURNEY_DIRECT_PRECHECKIN_EXECUTE:"0",GUEST_JOURNEY_CANARY_EXECUTE:"0",GUEST_JOURNEY_CANARY_RESEND_TEST_MODE:"0",
 GUEST_JOURNEY_APMS_ACTIVATION_PROFILE:"off",MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED:"1",MESSAGE_DELIVERY_WEBHOOKS_ENABLED:"1",MESSAGE_DELIVERY_RECEIPT_INBOX_MODE:"OFF",
 MESSAGE_DELIVERY_RESEND_ACCOUNT_KEY:emailAccount,TWILIO_ACCOUNT_SID:account,TWILIO_AUTH_TOKEN:"fixture-token",NODE_ENV:"test",PUBLIC_API_BASE_URL:"https://api.example.invalid",
 RESEND_WEBHOOK_SECRET:"whsec_"+Buffer.from("direct-fixture-secret").toString("base64")};
 Object.assign(process.env,env);
 assert.equal(directPrecheckinScope(process.env),null);
 assert.equal(await materializeDirectPrecheckinIfOwned(db,r,now),false);
 // No duplicate while an OFF-but-staged old Legacy instance still owns email.
 const fences=await Promise.all(Array.from({length:5},()=>reserveLegacyDirectPrecheckin(db,legacy.id,"email")));
 assert.equal(fences.filter(Boolean).length,1);
 assert.equal(await db.messageDispatchLog.count({where:{reservationId:legacy.id,status:"LEGACY_IN_FLIGHT"}}),1);
 process.env.GUEST_JOURNEY_DIRECT_PRECHECKIN_EXECUTE="1";
 env.GUEST_JOURNEY_DIRECT_PRECHECKIN_EXECUTE="1";
 assert.equal(await reserveLegacyDirectPrecheckin(db,r.id,"email"),false);
 assert.equal(await reserveLegacyDirectPrecheckin(db,wrong.id,"email"),true);
 for(const q of [wrong,ota,manual])assert.equal(await materializeDirectPrecheckinIfOwned(db,q,now),false);
 for(const q of [unpaid,cancelled,tooEarly])assert.equal(await materializeDirectPrecheckinIfOwned(db,q,now),true);
 assert.equal(await db.messageLog.count({where:{reservationId:{in:[wrong.id,ota.id,manual.id,unpaid.id,cancelled.id,tooEarly.id]}}}),0);
 // The other channel for an old Legacy reservation is already covered too.
 await db.messageDispatchLog.create({data:{reservationId:legacy.id,channel:"sms",type:"PRECHECKIN",status:"SENT"}});
 await materializeDirectPrecheckinIfOwned(db,legacy,now);
 assert.equal(await db.messageLog.count({where:{reservationId:legacy.id}}),0);
 await Promise.all(Array.from({length:5},()=>materializeDirectPrecheckinIfOwned(db,r,now)));
 assert.equal(await db.messageLog.count({where:{reservationId:r.id}}),2);
 assert.equal(await db.messageDispatchLog.count({where:{reservationId:r.id,status:"E7_OWNED"}}),2);
 assert.equal(await db.guestJourneyCoordinationIntent.count({where:{reservationId:r.id,reasonCode:DIRECT_PRECHECKIN_REASON}}),2);
 // Unconsented SMS must not be materialized; later consent adds only SMS.
 await materializeDirectPrecheckinIfOwned(db,late,now);
 assert.equal(await db.messageLog.count({where:{reservationId:late.id,channel:"sms"}}),0);
 await db.reservation.update({where:{id:late.id},data:{externalRaw:{consent:{smsConsent:true,acceptedAt:now.toISOString()}}}});
 await materializeDirectPrecheckinIfOwned(db,late,now);
 assert.equal(await db.messageLog.count({where:{reservationId:late.id}}),2);
 // Retire this extra fixture before any simulator call, keeping the test isolated.
 await db.guestJourneyCoordinationIntent.updateMany({where:{reservationId:late.id},data:{status:"SUPERSEDED"}});
 const scopedConfig={...config,enabled:true,organizationIds:[org.id],propertyIds:[prop.id]};
 const legacyOwner=await runGuestJourneyCommunicationsOwnerCycle(db,scopedConfig,{now});
 assert.equal(legacyOwner.providerCalls,0);assert.equal(legacyOwner.selected,0);
 const secret=Buffer.from("direct-fixture-secret");
 const app=express();app.use(express.json({verify:(req:any,_res,buf)=>{req.rawBody=buf}}));app.use(express.urlencoded({extended:false}));
 app.use(buildMessageDeliveryWebhookRouter(db,env));const server=app.listen(0,"127.0.0.1");await once(server,"listening");
 t.after(()=>new Promise<void>((resolve,reject)=>server.close(err=>err?reject(err):resolve())));
 const base="http://127.0.0.1:"+(server.address() as {port:number}).port;
 const resend=async(id:string,providerId:string,msgId:string|null,to=email,valid=true)=>{
   id=org.id+"-"+id; const ts=String(Math.floor(Date.now()/1000)),body=JSON.stringify({type:"email.delivered",created_at:new Date().toISOString(),data:{email_id:providerId,to:[to],...(msgId?{tags:{[DIRECT_PRECHECKIN_EMAIL_TAG]:msgId}}:{})}});
   const sig=createHmac("sha256",secret).update(id+"."+ts+"."+body).digest("base64");
   return fetch(base+"/webhooks/delivery/resend",{method:"POST",body,headers:{"content-type":"application/json","svix-id":id,"svix-timestamp":ts,"svix-signature":"v1,"+(valid?sig:"bad")}});
 };
 const sms=async(msgId:string,sid:string,to=phone,acct=account)=>{
   const path="/webhooks/delivery/twilio/direct/"+msgId,p={AccountSid:acct,MessageSid:sid,MessageStatus:"delivered",To:to};
   const sig=createHmac("sha1",env.TWILIO_AUTH_TOKEN).update(env.PUBLIC_API_BASE_URL+path+Object.keys(p).sort().map(k=>k+p[k as keyof typeof p]).join("")).digest("base64");
   return fetch(base+path,{method:"POST",body:new URLSearchParams(p),headers:{"x-twilio-signature":sig}});
 };
 let calls=0;
 const lost=await make({guestEmail:null});
 await materializeDirectPrecheckinIfOwned(db,lost,now);
 const lostSid="SM"+createHash("md5").update(org.id+"lost").digest("hex");
 const deps={execute:((prisma,claim,opts)=>executeGuestJourneyCommunicationDeliveryAdapter(prisma,claim,opts,{
   sendEmail:async input=>{
     calls++;assert.ok(input.directScope);assert.equal(input.canaryScope,undefined);assert.equal(input.to,email);
     const id=input.directScope!.messageLogId;
     assert.equal((await resend("wrong-scope",emSid,id,"outside@example.test")).status,202);
     assert.equal((await resend("wrong-signature",emSid,id,email,false)).status,403);
     const res=await resend("early",emSid,id);assert.equal(res.status,200);assert.equal((await res.json()).retained,true);
     return {id:emSid,deliveryAccountKey:emailAccount};
   },
   sendSms:async(to,_body,canary,direct)=>{
     calls++;assert.equal(canary,undefined);assert.ok(direct);assert.equal(to,phone);
     if (direct!.reservationId===lost.id) return {sid:lostSid,status:"queued",deliveryAccountKey:account};
     assert.equal(resolveTwilioStatusCallback(env,undefined,to,direct),"https://api.example.invalid/webhooks/delivery/twilio/direct/"+direct!.messageLogId);
     assert.equal((await sms(direct!.messageLogId,smSid,phone,"AC"+"9".repeat(32))).status,403);
     assert.equal((await sms(direct!.messageLogId,smSid,"+15005550007")).status,404);
     assert.equal((await sms(direct!.messageLogId,smSid)).status,204);
     return {sid:smSid,status:"queued",deliveryAccountKey:account};
   }
 })) as typeof executeGuestJourneyCommunicationDeliveryAdapter};
 const tick=await runGuestJourneyCommunicationsOwnerCycle(db,scopedConfig,{now,directPrecheckin:true,dependencies:deps});
 assert.equal(tick.providerCalls,3,JSON.stringify(tick));assert.equal(tick.waitingForEvidence,3);assert.equal(calls,3);
 for(const m of await db.messageLog.findMany({where:{reservationId:r.id}})){assert.equal(m.status,"E7_SENDING");assert.equal(m.retryCount,1)}
 await runDirectPrecheckinOwner(db,config,new Date());
 const intents=await db.guestJourneyCoordinationIntent.findMany({where:{reservationId:r.id}});
 assert.equal(intents.length,2);assert.ok(intents.every(i=>i.status==="SUCCEEDED"&&i.claimCount===1));
 const messages=await db.messageLog.findMany({where:{reservationId:r.id}});
 assert.ok(messages.every(m=>m.status==="SENT"&&m.providerDeliveryStatus==="DELIVERED"&&m.retryCount===1));
 assert.equal(await db.messageDeliveryReceipt.count({where:{processedMessageLogId:{in:messages.map(m=>m.id)}}}),2);
 await runDirectPrecheckinOwner(db,config,new Date());assert.equal(calls,3);
 const lostIntent=await db.guestJourneyCoordinationIntent.findFirstOrThrow({where:{reservationId:lost.id}});
 assert.equal(lostIntent.status,"WAITING_FOR_EVIDENCE");
 const attempt=await db.guestJourneyCoordinationIntentAttempt.findUniqueOrThrow({where:{intentId_attemptNumber:{intentId:lostIntent.id,attemptNumber:1}}});
 await db.guestJourneyCoordinationIntentAttempt.update({where:{id:attempt.id},data:{completedAt:new Date(Date.now()-180000),startedAt:new Date(Date.now()-181000)}});
 const lookupEnv={...env,GUEST_JOURNEY_DIRECT_PRECHECKIN_SMS_LOOKUP_ENABLED:"1",TWILIO_FROM_NUMBER:"+15005550009",TWILIO_API_KEY:"fixture",TWILIO_API_SECRET:"fixture"};
 let reads=0;
 const lookup=async(ac:string,sid:string)=>{reads++;assert.equal(ac,account);assert.equal(sid,lostSid);return {sid,accountSid:ac,to:phone,from:lookupEnv.TWILIO_FROM_NUMBER,status:"delivered",errorCode:null,dateUpdated:new Date()}};
 const looked=await recoverDirectPrecheckinSms(db,lostIntent.id,new Date(),lookupEnv,lookup);assert.equal(looked.action,"DELIVERY_RECORDED");assert.equal(reads,1);assert.equal(looked.providerSends,0);
 await recoverDirectPrecheckinSms(db,lostIntent.id,new Date(),lookupEnv,lookup);assert.equal(reads,1);
 await runDirectPrecheckinOwner(db,config,new Date());
 assert.equal((await db.guestJourneyCoordinationIntent.findUniqueOrThrow({where:{id:lostIntent.id}})).status,"SUCCEEDED");
 assert.equal(await db.messageDeliveryReceipt.count({where:{providerMessageId:lostSid}}),0);
 assert.equal(await db.apmsAuditEntry.count({where:{reservationId:lost.id,reason:"COMMUNICATION_DIRECT_SMS_LOOKUP_CLAIM"}}),1);
 assert.equal(calls,3);
 assert.equal(await db.messageLog.count({where:{reservationId:r.id}}),2);
 process.env.GUEST_JOURNEY_DIRECT_PRECHECKIN_EXECUTE="0";
 assert.equal(await reserveLegacyDirectPrecheckin(db,r.id,"email"),false);
 assert.equal(await materializeDirectPrecheckinIfOwned(db,r,new Date()),false);
 console.log("DIRECT_HANDOFF_DB_PROOF",{simulatedCalls:calls,terminalIntents:intents.length+1,receipts:2,simulatedProviderReads:reads,externalProviderCalls:0});
});

test("normal handoff does not send stale, cancelled, or newly non-consenting materialized obligations",async t=>{
 const u=new URL(process.env.DATABASE_URL??"");
 assert.equal(u.hostname,"127.0.0.1");assert.ok(u.pathname==="/pin_go_message_delivery_outcomes"||(u.pathname==="/postgres"&&u.username==="qa_local"&&u.port==="56547"));
 const db=new PrismaClient(), old={...process.env};
 t.after(async()=>{for(const key of Object.keys(process.env))if(!(key in old))delete process.env[key];Object.assign(process.env,old);await db.$disconnect()});
 const org=await db.organization.create({data:{name:"direct-stale-lab"}}),p=await db.property.create({data:{organizationId:org.id,name:"direct test",timezone:"America/Puerto_Rico"}});
 Object.assign(process.env,{GUEST_JOURNEY_DIRECT_PRECHECKIN_EXECUTE:"1",GUEST_JOURNEY_DIRECT_PRECHECKIN_RECEIPTS_ENABLED:"1",GUEST_JOURNEY_DIRECT_PRECHECKIN_ORGANIZATION_ID:org.id,
 GUEST_JOURNEY_DIRECT_PRECHECKIN_PROPERTY_ID:p.id,GUEST_JOURNEY_CANARY_EXECUTE:"0",GUEST_JOURNEY_CANARY_RESEND_TEST_MODE:"0",GUEST_JOURNEY_APMS_ACTIVATION_PROFILE:"off",MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED:"1"});
 const now=new Date(), make=async()=>db.reservation.create({data:{propertyId:p.id,source:"DIRECT_BOOKING",status:"ACTIVE",paymentState:"PAID",guestName:"Synthetic",guestPhone:"+15005550006",checkIn:new Date(+now+12*3600000),checkOut:new Date(+now+36*3600000),externalRaw:{consent:{smsConsent:true,acceptedAt:now.toISOString()}}},include:{property:true}});
 const rows=await Promise.all([make(),make(),make()]);
 for(const r of rows)assert.equal(await materializeDirectPrecheckinIfOwned(db,r,now),true);
 assert.equal(await db.guestJourney.count({where:{reservationId:{in:rows.map(r=>r.id)}}}),3,"missing journey initialized using existing confirmed-reservation service");
 await db.reservation.update({where:{id:rows[0].id},data:{status:"CANCELLED",cancelledAt:now}});
 await db.reservation.update({where:{id:rows[1].id},data:{externalRaw:{consent:{smsConsent:false}}}});
 await db.reservation.update({where:{id:rows[2].id},data:{checkIn:new Date(+now+13*3600000)}});
 let calls=0;
 const deny=async()=>{calls++;throw Error("Unexpected external send")};
 const cfg={...resolveGuestJourneyCommunicationsOwnerConfig({}),enabled:true,organizationIds:[org.id],propertyIds:[p.id]};
 const tick=await runGuestJourneyCommunicationsOwnerCycle(db,cfg,{now,directPrecheckin:true,dependencies:{
   execute:(prisma,claim,opts)=>executeGuestJourneyCommunicationDeliveryAdapter(prisma,claim,opts,{sendSms:deny,sendEmail:deny})
 }});
 assert.equal(tick.providerCalls,0);assert.equal(calls,0);
 assert.equal(await db.messageLog.count({where:{reservationId:{in:rows.map(r=>r.id)},providerDeliveryStatus:"DELIVERED"}}),0);
 assert.equal(await db.guestJourneyCoordinationIntent.count({where:{reservationId:{in:rows.map(r=>r.id)},status:"WAITING_FOR_EVIDENCE"}}),3);
});
