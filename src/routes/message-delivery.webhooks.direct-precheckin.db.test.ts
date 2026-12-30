import assert from "node:assert/strict";
import test from "node:test";
import {createHmac,createHash} from "node:crypto";
import {once} from "node:events";
import {PrismaClient} from "@prisma/client";
import express from "express";
import {buildMessageDeliveryWebhookRouter} from "./message-delivery.webhooks.routes";
import {DIRECT_PRECHECKIN_REASON,DIRECT_PRECHECKIN_EMAIL_TAG} from "../services/guest-journey-direct-precheckin-scope";

test("exact preproduction API: signed normal Direct Booking receipt ingress retains only the selected owner",async t=>{
 const url=new URL(process.env.DATABASE_URL??"");
 assert.equal(url.hostname,"127.0.0.1");assert.ok(url.pathname==="/pin_go_message_delivery_outcomes"||(url.pathname==="/postgres"&&url.username==="qa_local"&&url.port==="56547"));
 const db=new PrismaClient();t.after(()=>db.$disconnect());
 const o=await db.organization.create({data:{name:"direct api fixture"}}),p=await db.property.create({data:{organizationId:o.id,name:"direct synthetic",isTestProperty:false}}),
 outside=await db.property.create({data:{organizationId:o.id,name:"outside"}});
 const email="qa@example.test",phone="+15005550006",account="AC"+"8".repeat(32),secret=Buffer.from("synthetic-safe-signing-secret"),token="test-twilio-token";
 const env={GUEST_JOURNEY_DIRECT_PRECHECKIN_RECEIPTS_ENABLED:"1",GUEST_JOURNEY_DIRECT_PRECHECKIN_EXECUTE:"1",GUEST_JOURNEY_DIRECT_PRECHECKIN_ORGANIZATION_ID:o.id,GUEST_JOURNEY_DIRECT_PRECHECKIN_PROPERTY_ID:p.id,
 GUEST_JOURNEY_CANARY_EXECUTE:"0",GUEST_JOURNEY_CANARY_RESEND_TEST_MODE:"0",MESSAGE_DELIVERY_WEBHOOKS_ENABLED:"1",MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED:"1",MESSAGE_DELIVERY_RECEIPT_INBOX_MODE:"OFF",
 MESSAGE_DELIVERY_RESEND_ACCOUNT_KEY:"direct-test",RESEND_WEBHOOK_SECRET:"whsec_"+secret.toString("base64"),TWILIO_ACCOUNT_SID:account,TWILIO_AUTH_TOKEN:token,PUBLIC_API_BASE_URL:"https://api.example.invalid"};
 const make=async(propertyId:string,channel:"email"|"sms",label:string)=>{
   const r=await db.reservation.create({data:{propertyId,guestName:"Synthetic",guestEmail:email,guestPhone:phone,source:"DIRECT_BOOKING",paymentState:"PAID",checkIn:new Date(Date.now()+3600000),checkOut:new Date(Date.now()+86400000),guestJourney:{create:{}}},include:{guestJourney:true}});
   const id="gjfirst_"+createHash("sha256").update(r.id+label).digest("hex");
   await db.messageLog.create({data:{id,organizationId:o.id,propertyId,reservationId:r.id,channel,to:channel==="email"?email:phone,provider:channel==="email"?"resend":"twilio",communicationType:"PRECHECKIN",body:"synthetic",status:"E7_SENDING"}});
   await db.messageDispatchLog.create({data:{reservationId:r.id,type:"PRECHECKIN",channel,status:"E7_OWNED"}});
   await db.guestJourneyCoordinationIntent.create({data:{intentKey:id,reservationId:r.id,journeyId:r.guestJourney!.id,targetEngine:"COMMUNICATIONS",intentType:"REQUEST_COMMUNICATION",reasonCode:DIRECT_PRECHECKIN_REASON,expectedOutcomeCode:"COMMUNICATION_DELIVERY_FINAL",evidenceFingerprint:id.slice("gjfirst_".length),payload:{messageLogId:id,communicationType:"PRECHECKIN",channel:channel.toUpperCase()},status:"CLAIMED",claimCount:1,leaseToken:createHash("sha256").update(id+"lease").digest("hex"),claimedAt:new Date(),leaseExpiresAt:new Date(Date.now()+60000)}});
   return {id,r,providerId:channel==="email"?"email-"+r.id:"SM"+createHash("md5").update(r.id).digest("hex")};
 };
 const em=await make(p.id,"email","direct"),sm=await make(p.id,"sms","direct"),wrong=await make(outside.id,"email","outside");
 const app=express();app.use(express.json({verify:(req:any,_res,buf)=>{req.rawBody=buf}}));app.use(express.urlencoded({extended:false}));app.use(buildMessageDeliveryWebhookRouter(db,env));
 const server=app.listen(0,"127.0.0.1");await once(server,"listening");t.after(()=>new Promise<void>((resolve,reject)=>server.close(err=>err?reject(err):resolve())));
 const base="http://127.0.0.1:"+(server.address() as{port:number}).port;
 const when=new Date().toISOString();
 const res=async(id:string,providerId:string,label:string,recipient=email,tagged=true,valid=true)=>{
  const event=o.id+"-"+label,body=JSON.stringify({type:"email.delivered",created_at:when,data:{email_id:providerId,to:[recipient],...(tagged?{tags:{[DIRECT_PRECHECKIN_EMAIL_TAG]:id}}:{})}});
  const ts=String(Math.floor(Date.now()/1000)),sig=createHmac("sha256",secret).update(event+"."+ts+"."+body).digest("base64");
  return fetch(base+"/webhooks/delivery/resend",{method:"POST",body,headers:{"content-type":"application/json","svix-id":event,"svix-timestamp":ts,"svix-signature":"v1,"+(valid?sig:"invalid")}});
 };
 const tw=async(id:string,sid:string,recipient=phone,acct=account,valid=true)=>{
  const path="/webhooks/delivery/twilio/direct/"+id,b={AccountSid:acct,MessageSid:sid,MessageStatus:"delivered",To:recipient};
  const sig=createHmac("sha1",token).update(env.PUBLIC_API_BASE_URL+path+Object.keys(b).sort().map(k=>k+b[k as keyof typeof b]).join("")).digest("base64");
  return fetch(base+path,{method:"POST",body:new URLSearchParams(b),headers:{"x-twilio-signature":valid?sig:"invalid"}});
 };
 assert.equal((await res(em.id,em.providerId,"invalid",email,true,false)).status,403);
 assert.equal((await res(wrong.id,wrong.providerId,"cross")).status,202);
 assert.equal((await res(em.id,em.providerId,"wrong","other@example.test")).status,202);
 assert.equal((await tw(sm.id,sm.providerId,phone,account,false)).status,403);
 assert.equal((await tw(sm.id,sm.providerId,phone,"AC"+"1".repeat(32))).status,403);
 assert.equal((await tw(sm.id,sm.providerId,"+15005550007")).status,404);
 const actual=await res(em.id,em.providerId,"early");assert.equal(actual.status,200);assert.equal((await actual.json()).retained,true);
 assert.equal((await tw(sm.id,sm.providerId)).status,204);
 assert.equal(await db.messageDeliveryReceipt.count({where:{providerMessageId:{in:[em.providerId,sm.providerId,wrong.providerId]}}}),2);
 assert.ok((await db.messageLog.findMany({where:{id:{in:[em.id,sm.id]}}})).every(x=>!x.providerMessageId&&x.status==="E7_SENDING"));
 // Untagged Legacy remains on its existing immediate path.
 const legacy=await db.messageLog.create({data:{channel:"email",to:email,body:"legacy",provider:"resend",providerMessageId:"legacy-"+o.id,status:"SENT",reservationId:em.r.id,organizationId:o.id,propertyId:p.id,communicationType:"CHECKOUT"}});
 const legacyResponse=await res("",legacy.providerMessageId!,"legacy",email,false);assert.equal(legacyResponse.status,200);
 assert.equal((await legacyResponse.json()).matched,true);
 assert.equal(await db.messageDeliveryReceipt.count({where:{providerMessageId:legacy.providerMessageId!}}),0);
 // Receipt-only drain continues after execution OFF, and disabled route won't fall through.
 env.GUEST_JOURNEY_DIRECT_PRECHECKIN_EXECUTE="0";
 const retry=await res(em.id,em.providerId,"early");assert.equal(retry.status,200);
 env.GUEST_JOURNEY_DIRECT_PRECHECKIN_RECEIPTS_ENABLED="0";
 assert.equal((await res(em.id,em.providerId,"off")).status,202);
 assert.equal((await tw(sm.id,sm.providerId)).status,404);
});
