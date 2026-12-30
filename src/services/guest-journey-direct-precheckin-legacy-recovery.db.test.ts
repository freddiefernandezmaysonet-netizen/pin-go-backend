import assert from "node:assert/strict";
import test from "node:test";
import { createHmac, createHash } from "node:crypto";
import { once } from "node:events";
import express from "express";
import { PrismaClient } from "@prisma/client";
import { buildMessageDeliveryWebhookRouter } from "../routes/message-delivery.webhooks.routes";
import { DIRECT_PRECHECKIN_EMAIL_TAG } from "./guest-journey-direct-precheckin-scope";
import { materializeDirectPrecheckinIfOwned, runDirectPrecheckinOwner } from "./guest-journey-direct-precheckin.service";
import { claimLegacyDirectPrecheckin, reserveLegacyDirectPrecheckin } from "./guest-journey-direct-precheckin-legacy-fence.service";
import { resolveGuestJourneyCommunicationsOwnerConfig } from "./guest-journey-communications-owner.config";
import { runGuestJourneyCommunicationsOwnerCycle } from "./guest-journey-communications-owner-cycle.service";
import { sendLoggedEmail } from "./email-delivery.service";
import { executeGuestJourneyCommunicationDeliveryAdapter } from "./guest-journey-communications-delivery-adapter.service";

test("lost normal email receipt can replay exactly once; permanent loss remains visible; orphan Legacy fence cannot be silently declared recovered", async t=>{
 const url=new URL(process.env.DATABASE_URL??"");
 assert.equal(url.hostname,"127.0.0.1");assert.equal(url.pathname,"/pin_go_message_delivery_outcomes");
 const db=new PrismaClient(),saved={...process.env};
 t.after(async()=>{for(const k of Object.keys(process.env))if(!(k in saved))delete process.env[k];Object.assign(process.env,saved);await db.$disconnect()});
 const org=await db.organization.create({data:{name:"direct failure local fixture"}});
 const p=await db.property.create({data:{organizationId:org.id,name:"synthetic direct",timezone:"America/Puerto_Rico",isPublicBookable:false,distributionEnabled:false}});
 const now=new Date(),email="qa@example.test",secret=Buffer.from("local-qa-no-real-key"),key="local-qa-account";
 const env:NodeJS.ProcessEnv={GUEST_JOURNEY_DIRECT_PRECHECKIN_EXECUTE:"0",GUEST_JOURNEY_DIRECT_PRECHECKIN_RECEIPTS_ENABLED:"1",
 GUEST_JOURNEY_DIRECT_PRECHECKIN_ORGANIZATION_ID:org.id,GUEST_JOURNEY_DIRECT_PRECHECKIN_PROPERTY_ID:p.id,
 GUEST_JOURNEY_DIRECT_PRECHECKIN_SMS_LOOKUP_ENABLED:"0",GUEST_JOURNEY_CANARY_EXECUTE:"0",GUEST_JOURNEY_CANARY_RESEND_TEST_MODE:"0",
 GUEST_JOURNEY_APMS_ACTIVATION_PROFILE:"off",MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED:"1",MESSAGE_DELIVERY_WEBHOOKS_ENABLED:"1",
 MESSAGE_DELIVERY_RECEIPT_INBOX_MODE:"OFF",MESSAGE_DELIVERY_RESEND_ACCOUNT_KEY:key,RESEND_WEBHOOK_SECRET:"whsec_"+secret.toString("base64")};
 Object.assign(process.env,env);
 const make=async()=>db.reservation.create({data:{propertyId:p.id,source:"DIRECT_BOOKING",paymentState:"PAID",status:"ACTIVE",guestName:"Synthetic",guestEmail:email,
  checkIn:new Date(+now+20*3600000),checkOut:new Date(+now+44*3600000),guestJourney:{create:{}}},include:{property:true}});
 const orphan=await make(),replay=await make(),lost=await make(),acceptedLost=await make(),ordinary=await make();
 assert.equal(await reserveLegacyDirectPrecheckin(db,orphan.id,"email"),true);
 // Crash after committing fence, before any provider call. No synthetic message log.
 const claim=await claimLegacyDirectPrecheckin(db,acceptedLost.id,"email");
 assert.deepEqual(claim,{allowed:true,fenced:true});
 let legacySends=0;
 const failed=await sendLoggedEmail({prisma:db,type:"PRECHECKIN",to:email,subject:"Synthetic",reservationId:acceptedLost.id,
   propertyId:p.id,organizationId:org.id,legacyPrecheckinFence:claim.fenced,
   send:async()=>{legacySends++;throw Error("simulated accepted transport but acknowledgement lost")}});
 assert.equal(failed.ok,false);assert.equal(legacySends,1);
 assert.equal((await db.messageLog.findFirstOrThrow({where:{reservationId:acceptedLost.id}})).status,"LEGACY_DELIVERY_UNKNOWN");
 assert.equal(await db.messageLog.count({where:{reservationId:acceptedLost.id,status:"FAILED"}}),0);
 const repeat=await claimLegacyDirectPrecheckin(db,acceptedLost.id,"email");assert.equal(repeat.allowed,false);
 // Ordinary non-fenced caller retains Legacy retry behavior.
 const ordinaryFailed=await sendLoggedEmail({prisma:db,type:"PRECHECKIN",to:email,subject:"Synthetic",reservationId:ordinary.id,
   propertyId:p.id,organizationId:org.id,send:async()=>{throw Error("ordinary fixture failure")}});
 assert.equal(ordinaryFailed.ok,false);
 assert.equal((await db.messageLog.findFirstOrThrow({where:{reservationId:ordinary.id}})).status,"FAILED");
 env.GUEST_JOURNEY_DIRECT_PRECHECKIN_EXECUTE="1";Object.assign(process.env,env);
 for(const r of [orphan,replay,lost,acceptedLost])assert.equal(await materializeDirectPrecheckinIfOwned(db,r,now),true);
 assert.equal(await db.messageLog.count({where:{reservationId:orphan.id}}),0);
 const app=express();app.use(express.json({verify:(req:any,_res,buf)=>{req.rawBody=buf}}));app.use(buildMessageDeliveryWebhookRouter(db,env));
 const server=app.listen(0,"127.0.0.1");await once(server,"listening");t.after(()=>new Promise<void>((resolve,reject)=>server.close(err=>err?reject(err):resolve())));
 const base="http://127.0.0.1:"+(server.address() as {port:number}).port;
 const captured:{event?:{id:string;body:string;providerId:string;messageId:string}}={};let sends=0;
 const post=async(event:{id:string;body:string})=>{
  const ts=String(Math.floor(Date.now()/1000)),sig=createHmac("sha256",secret).update(event.id+"."+ts+"."+event.body).digest("base64");
  return fetch(base+"/webhooks/delivery/resend",{method:"POST",body:event.body,headers:{"content-type":"application/json","svix-id":event.id,"svix-timestamp":ts,"svix-signature":"v1,"+sig}});
 };
 const cfg=resolveGuestJourneyCommunicationsOwnerConfig({}),scoped={...cfg,enabled:true,organizationIds:[org.id],propertyIds:[p.id]};
 const deps={execute:((prisma,claim,opts)=>executeGuestJourneyCommunicationDeliveryAdapter(prisma,claim,opts,{
  sendSms:async()=>{throw Error("unexpected sms")},sendEmail:async(input)=>{
   sends++;assert.ok(input.directScope);assert.equal(input.to,email);
   const reservationId=input.directScope!.reservationId,providerId="local-email-"+reservationId;
   if(reservationId===replay.id){
    const messageId=input.directScope!.messageLogId;
    captured.event={id:org.id+"-missed-receipt",body:JSON.stringify({type:"email.delivered",created_at:new Date().toISOString(),data:{email_id:providerId,to:[email],tags:{[DIRECT_PRECHECKIN_EMAIL_TAG]:messageId}}}),providerId,messageId};
    // Simulate API/worker receipt-scope mismatch, without toggling worker env.
    env.GUEST_JOURNEY_DIRECT_PRECHECKIN_PROPERTY_ID="outside-fixture";
    const initial=await post(captured.event);assert.equal(initial.status,202);assert.equal((await initial.json()).ignored,true);
    env.GUEST_JOURNEY_DIRECT_PRECHECKIN_PROPERTY_ID=p.id;
   }
   return {id:providerId,deliveryAccountKey:key}
  }
 })) as typeof executeGuestJourneyCommunicationDeliveryAdapter};
 const tick=await runGuestJourneyCommunicationsOwnerCycle(db,scoped,{now,directPrecheckin:true,dependencies:deps});
 assert.equal(tick.providerCalls,2);assert.equal(sends,2);assert.ok(captured.event);
 const event=captured.event;
 assert.equal(await db.messageDeliveryReceipt.count({where:{providerMessageId:event!.providerId}}),0);
 const intent=async(id:string)=>db.guestJourneyCoordinationIntent.findFirstOrThrow({where:{reservationId:id}});
 const replayIntent=await intent(replay.id),lostIntent=await intent(lost.id);
 assert.equal(replayIntent.status,"WAITING_FOR_EVIDENCE");assert.equal(lostIntent.status,"WAITING_FOR_EVIDENCE");
 const second=await runGuestJourneyCommunicationsOwnerCycle(db,scoped,{now:new Date(),directPrecheckin:true,dependencies:deps});
 assert.equal(second.providerCalls,0);assert.equal(sends,2);
 // Exact worker receipt reconciliation, no new dispatch allowed.
 process.env.GUEST_JOURNEY_DIRECT_PRECHECKIN_EXECUTE="0";
 await runDirectPrecheckinOwner(db,cfg,new Date());
 const issue=async(id:string)=>db.operationalIssue.findUnique({where:{operationalKey:"GUEST_JOURNEY_COMMUNICATIONS_ESCALATION:"+id}});
 assert.equal(await db.operationalIssue.count({where:{reservationId:orphan.id}}),0,"grace period suppresses premature alert");
 await runDirectPrecheckinOwner(db,cfg,new Date(+now+6*60000));
 const devIssue=await db.operationalIssue.findUniqueOrThrow({where:{operationalKey:"GUEST_JOURNEY_LEGACY_PRECHECKIN_FENCE:"+orphan.id+":email"}});
 assert.equal(devIssue.visibility,"DEVELOPER");assert.equal(devIssue.workflowState,"ACTION_REQUIRED");
 const first=await issue(replayIntent.id);assert.equal(first?.workflowState,"ACTION_REQUIRED");assert.equal(first?.visibility,"HOST");assert.equal(first?.issueCode,"GUEST_JOURNEY_COMMUNICATIONS_OUTCOME_UNKNOWN");
 const accepted=await post(event!);assert.equal(accepted.status,200);assert.equal((await accepted.json()).retained,true);
 const repeated=await post(event!);assert.equal(repeated.status,200);assert.equal((await repeated.json()).retained,true);
 await runDirectPrecheckinOwner(db,cfg,new Date());
 const recovered=await intent(replay.id);assert.equal(recovered.status,"SUCCEEDED");assert.equal(recovered.claimCount,1);
 assert.equal(await db.messageDeliveryReceipt.count({where:{providerMessageId:event!.providerId,processedMessageLogId:event!.messageId}}),1);
 assert.equal((await issue(replayIntent.id))?.workflowState,"RESOLVED");
 assert.equal((await db.messageLog.findUniqueOrThrow({where:{id:event!.messageId}})).retryCount,1);
 // At/after the original arrival deadline, permanent missing evidence remains visible and fenced.
 await runDirectPrecheckinOwner(db,cfg,new Date(+lost.checkIn+3600000));
 const pending=await intent(lost.id),visible=await issue(lostIntent.id);
 assert.equal(pending.status,"WAITING_FOR_EVIDENCE");assert.equal(visible?.workflowState,"ACTION_REQUIRED");assert.equal(visible?.visibility,"HOST");
 assert.equal(sends,2);assert.equal(await db.messageLog.count({where:{reservationId:lost.id}}),1);
 assert.equal(await db.guestJourneyCoordinationIntent.count({where:{reservationId:orphan.id}}),0);
 const orphanIssue=await db.operationalIssue.findUniqueOrThrow({where:{operationalKey:"GUEST_JOURNEY_LEGACY_PRECHECKIN_FENCE:"+orphan.id+":email"}});
 assert.equal(orphanIssue.workflowState,"ACTION_REQUIRED");assert.equal(orphanIssue.visibility,"HOST");
 const uncertain=await db.operationalIssue.findUniqueOrThrow({where:{operationalKey:"GUEST_JOURNEY_LEGACY_PRECHECKIN_FENCE:"+acceptedLost.id+":email"}});
 assert.equal(uncertain.workflowState,"ACTION_REQUIRED");assert.equal(uncertain.visibility,"HOST");
 assert.equal(legacySends,1);
 let orphanVisible=await db.operationalIssue.count({where:{reservationId:orphan.id,workflowState:"ACTION_REQUIRED"}});
 assert.equal(orphanVisible,1);
 // Exact persisted receipt can close an orphan, not an acknowledgement or fake send.
 const marker=await db.messageDispatchLog.findFirstOrThrow({where:{reservationId:orphan.id,status:"LEGACY_IN_FLIGHT"}});
 await db.messageLog.create({data:{reservationId:orphan.id,propertyId:p.id,organizationId:org.id,
  communicationType:"PRECHECKIN",channel:"email",provider:"resend",providerMessageId:"local-correlated-original",
  status:"SENT",providerDeliveryStatus:"DELIVERED",providerStatusUpdatedAt:new Date(),deliveredAt:new Date(),
  to:email,body:"synthetic evidence"}});
 await runDirectPrecheckinOwner(db,cfg,new Date(+orphan.checkIn+3600000));
 const closed=await db.operationalIssue.findUniqueOrThrow({where:{operationalKey:orphanIssue.operationalKey}});
 assert.equal(closed.workflowState,"RESOLVED");assert.equal(closed.resolutionCode,"DELIVERY_CONFIRMED");
 assert.equal(await db.messageDispatchLog.count({where:{id:marker.id,status:"LEGACY_IN_FLIGHT"}}),1);
 assert.equal(await db.messageDispatchLog.count({where:{reservationId:orphan.id,status:"LEGACY_IN_FLIGHT"}}),1);
 console.log("LOCAL_FAILURE_PROOF",{simulatedEmails:sends,realProviderCalls:0,replaySucceeded:true,waitingVisibleAtArrival:true,legacyFenceOrphanVisible:orphanVisible,legacyAmbiguousSendCount:legacySends});
});

test("fence reconciliation is scoped, bounded, idempotent, default off and never treats acceptance as delivery",async t=>{
 const url=new URL(process.env.DATABASE_URL??"");assert.equal(url.hostname,"127.0.0.1");assert.equal(url.pathname,"/pin_go_message_delivery_outcomes");
 const db=new PrismaClient(),saved={...process.env};t.after(async()=>{for(const k of Object.keys(process.env))if(!(k in saved))delete process.env[k];Object.assign(process.env,saved);await db.$disconnect()});
 const org=await db.organization.create({data:{name:"fence-local-scope"}}),otherOrg=await db.organization.create({data:{name:"outside"}});
 const p=await db.property.create({data:{organizationId:org.id,name:"scoped",distributionEnabled:false}}),outside=await db.property.create({data:{organizationId:otherOrg.id,name:"other",distributionEnabled:false}});
 const now=new Date(),old=new Date(+now-10*60000);
 const make=async(propertyId:string,source:"DIRECT_BOOKING"|"MANUAL"="DIRECT_BOOKING")=>db.reservation.create({data:{propertyId,source,paymentState:"PAID",status:"ACTIVE",guestName:"Synthetic",guestEmail:"qa@example.test",checkIn:new Date(+now+3600000),checkOut:new Date(+now+86400000)}});
 const scoped=await make(p.id),out=await make(outside.id),manual=await make(p.id,"MANUAL"),ack=await make(p.id),cancel=await make(p.id);
 for(const r of [scoped,out,manual,ack,cancel])await db.messageDispatchLog.create({data:{reservationId:r.id,type:"PRECHECKIN",channel:"email",status:"LEGACY_IN_FLIGHT",createdAt:old}});
 await db.messageLog.create({data:{reservationId:ack.id,propertyId:p.id,organizationId:org.id,communicationType:"PRECHECKIN",channel:"email",status:"SENT",provider:"resend",providerMessageId:"local-ack-"+ack.id,to:"qa@example.test",body:"fixture",createdAt:new Date(+old+1000)}});
 const env={GUEST_JOURNEY_DIRECT_PRECHECKIN_EXECUTE:"0",GUEST_JOURNEY_DIRECT_PRECHECKIN_RECEIPTS_ENABLED:"0",GUEST_JOURNEY_DIRECT_PRECHECKIN_ORGANIZATION_ID:org.id,GUEST_JOURNEY_DIRECT_PRECHECKIN_PROPERTY_ID:p.id,GUEST_JOURNEY_CANARY_EXECUTE:"0",GUEST_JOURNEY_CANARY_RESEND_TEST_MODE:"0",GUEST_JOURNEY_APMS_ACTIVATION_PROFILE:"off",MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED:"1"};
 Object.assign(process.env,env);
 const cfg=resolveGuestJourneyCommunicationsOwnerConfig({});
 await runDirectPrecheckinOwner(db,cfg,now);
 assert.equal(await db.operationalIssue.count({where:{reservationId:{in:[scoped.id,out.id,manual.id,ack.id,cancel.id]}}}),0);
 process.env.GUEST_JOURNEY_DIRECT_PRECHECKIN_RECEIPTS_ENABLED="1";
 await runDirectPrecheckinOwner(db,cfg,now);
 const issue=await db.operationalIssue.findUniqueOrThrow({where:{operationalKey:"GUEST_JOURNEY_LEGACY_PRECHECKIN_FENCE:"+scoped.id+":email"}});
 assert.equal(issue.visibility,"DEVELOPER");assert.equal(issue.workflowState,"ACTION_REQUIRED");
 assert.equal(await db.operationalIssue.count({where:{reservationId:{in:[out.id,manual.id,ack.id]}}}),0);
 const before=await db.operationalIssueTransition.count({where:{issueId:issue.id}});
 await runDirectPrecheckinOwner(db,cfg,now);assert.equal(await db.operationalIssueTransition.count({where:{issueId:issue.id}}),before);
 await db.reservation.update({where:{id:cancel.id},data:{status:"CANCELLED",cancelledAt:now}});
 await runDirectPrecheckinOwner(db,cfg,new Date(+now+7200000));
 const ackIssue=await db.operationalIssue.findUniqueOrThrow({where:{operationalKey:"GUEST_JOURNEY_LEGACY_PRECHECKIN_FENCE:"+ack.id+":email"}});
 assert.equal(ackIssue.visibility,"HOST");assert.equal(ackIssue.workflowState,"ACTION_REQUIRED");
 const cancelled=await db.operationalIssue.findUniqueOrThrow({where:{operationalKey:"GUEST_JOURNEY_LEGACY_PRECHECKIN_FENCE:"+cancel.id+":email"}});
 assert.equal(cancelled.workflowState,"RESOLVED");assert.equal(cancelled.resolutionCode,"OBSOLETE");
 const n=await db.messageLog.count({where:{reservationId:{in:[scoped.id,out.id,manual.id,ack.id,cancel.id]}}});assert.equal(n,1);
});
