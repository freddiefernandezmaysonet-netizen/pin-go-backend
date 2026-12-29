import assert from "node:assert/strict";
import test from "node:test";
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { PrismaClient } from "@prisma/client";
import express from "express";
import { buildMessageDeliveryWebhookRouter } from "./message-delivery.webhooks.routes";
import { CANARY_EMAIL_TAG } from "../services/guest-journey-canary-receipt-scope";
import { RESEND_QA_RECIPIENT } from "../services/guest-journey-canary-resend-test-mode";

test("production-based shared Resend ingress captures only its exact signed QA scope and preserves Legacy", async t => {
  const dbUrl = new URL(process.env.DATABASE_URL ?? "");
  assert.equal(dbUrl.hostname, "127.0.0.1");
  assert.equal(dbUrl.pathname, "/pin_go_message_delivery_outcomes");
  const db = new PrismaClient(); t.after(() => db.$disconnect());
  const org = await db.organization.create({data:{name:"shared-resend-api-fixture"}});
  const property = await db.property.create({data:{name:"shared-api-test",organizationId:org.id,isTestProperty:true}});
  const email = RESEND_QA_RECIPIENT;
  const reservation = await db.reservation.create({data:{propertyId:property.id,guestName:"synthetic",guestEmail:email,checkIn:new Date(Date.now()+3600000),checkOut:new Date(Date.now()+86400000)}});
  const journey = await db.guestJourney.create({data:{reservationId:reservation.id}});
  const scope = {organizationId:org.id,propertyId:property.id,reservationId:reservation.id};
  const messageId = "gjfirst_"+createHash("sha256").update(reservation.id).digest("hex"), providerId = "shared-resend-fixture-"+reservation.id;
  await db.messageLog.create({data:{...scope,id:messageId,provider:"resend",channel:"email",communicationType:"PRECHECKIN",to:email,body:"synthetic",status:"E7_SENDING"}});
  const intent = await db.guestJourneyCoordinationIntent.create({data:{
    reservationId:reservation.id,journeyId:journey.id,intentKey:messageId,intentType:"REQUEST_COMMUNICATION",
    targetEngine:"COMMUNICATIONS",reasonCode:"PRECHECKIN_CANARY_FIRST_SEND",expectedOutcomeCode:"COMMUNICATION_DELIVERY_FINAL",
    evidenceFingerprint:messageId,status:"WAITING_FOR_EVIDENCE",claimCount:1,
    payload:{messageLogId:messageId,communicationType:"PRECHECKIN",channel:"EMAIL"},
  }});
  const legacy = await db.messageLog.create({data:{...scope,provider:"resend",providerMessageId:"shared-legacy-fixture-"+reservation.id,channel:"email",communicationType:"CHECKOUT",to:email,body:"synthetic",status:"SENT"}});
  const secret = Buffer.from("synthetic-shared-signature-secret");
  const env: NodeJS.ProcessEnv = {
    MESSAGE_DELIVERY_WEBHOOKS_ENABLED:"1",MESSAGE_DELIVERY_RECEIPT_INBOX_MODE:"OFF",
    RESEND_WEBHOOK_SECRET:"whsec_"+secret.toString("base64"),
    MESSAGE_DELIVERY_RESEND_ACCOUNT_KEY:"fixture-shared-resend",
    GUEST_JOURNEY_CANARY_RESEND_TEST_ACCOUNT_KEY:"fixture-shared-resend",
    GUEST_JOURNEY_CANARY_EXECUTE:"1",GUEST_JOURNEY_CANARY_EMAIL_CALLBACK_ENABLED:"1",
    GUEST_JOURNEY_CANARY_RESEND_TEST_MODE:"1",MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED:"1",
    GUEST_JOURNEY_CANARY_ORGANIZATION_ID:org.id,GUEST_JOURNEY_CANARY_PROPERTY_ID:property.id,
    GUEST_JOURNEY_CANARY_RESERVATION_ID:reservation.id,GUEST_JOURNEY_CANARY_EMAIL:email,
  };
  const app=express();app.use(express.json({verify:(req:any,_res,buf)=>{req.rawBody=buf;}}));
  app.use(buildMessageDeliveryWebhookRouter(db,env));
  const server=app.listen(0,"127.0.0.1");await once(server,"listening");
  t.after(()=>new Promise<void>((resolve,reject)=>server.close(err=>err?reject(err):resolve())));
  const url="http://127.0.0.1:"+(server.address() as {port:number}).port+"/webhooks/delivery/resend";
  const eventAt=new Date().toISOString();
  const post=async(id:string,opts:{tag?:string;untagged?:boolean;recipient?:string;providerId?:string;invalid?:boolean}={})=>{
    const body=JSON.stringify({type:"email.delivered",created_at:eventAt,data:{created_at:eventAt,email_id:opts.providerId??providerId,
      from:"Pin&Go QA <onboarding@resend.dev>",to:[opts.recipient??email],subject:"synthetic",
      ...(opts.untagged?{}:{tags:{[CANARY_EMAIL_TAG]:opts.tag??messageId}})}});
    const ts=String(Math.floor(Date.now()/1000));
    const signature=createHmac("sha256",secret).update(id+"."+ts+"."+body).digest("base64");
    return fetch(url,{method:"POST",body,headers:{"content-type":"application/json","svix-id":id,"svix-timestamp":ts,"svix-signature":"v1,"+(opts.invalid?"invalid":signature)}});
  };
  const receipts=()=>db.messageDeliveryReceipt.count({where:{providerMessageId:providerId}});
  const disabled=await post("shared-off");
  assert.equal(disabled.status,200);assert.deepEqual(await disabled.json(),{ok:true,matched:false,applied:false});
  env.GUEST_JOURNEY_CANARY_EMAIL_SHARED_WEBHOOK_ENABLED="1";
  assert.equal((await post("bad-signature",{invalid:true})).status,403);
  for(const flag of ["GUEST_JOURNEY_CANARY_EXECUTE","GUEST_JOURNEY_CANARY_EMAIL_CALLBACK_ENABLED","GUEST_JOURNEY_CANARY_RESEND_TEST_MODE","MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED"]){
    env[flag]="0";assert.equal((await post("off-"+flag)).status,202);env[flag]="1";
  }
  env.GUEST_JOURNEY_CANARY_RESEND_TEST_ACCOUNT_KEY="wrong-namespace";
  assert.equal((await post("wrong-namespace")).status,202);
  env.GUEST_JOURNEY_CANARY_RESEND_TEST_ACCOUNT_KEY="fixture-shared-resend";
  assert.equal((await post("invalid-tag",{tag:"invalid"})).status,202);
  assert.equal((await post("unknown-tag",{tag:"gjfirst_"+"b".repeat(64)})).status,202);
  assert.equal((await post("wrong-recipient",{recipient:"outside@example.test"})).status,202);
  assert.equal((await post("wrong-tag-legacy",{tag:"invalid",providerId:legacy.providerMessageId!})).status,202);
  assert.equal((await db.messageLog.findUniqueOrThrow({where:{id:legacy.id}})).providerDeliveryStatus,null);
  await db.property.update({where:{id:property.id},data:{isTestProperty:false}});
  assert.equal((await post("not-test-property")).status,202);
  await db.property.update({where:{id:property.id},data:{isTestProperty:true}});
  await db.guestJourneyCoordinationIntent.update({where:{id:intent.id},data:{status:"PENDING"}});
  assert.equal((await post("intent-not-claimed")).status,202);
  await db.guestJourneyCoordinationIntent.update({where:{id:intent.id},data:{status:"WAITING_FOR_EVIDENCE"}});
  await db.messageLog.update({where:{id:messageId},data:{providerAccountKey:"wrong-account"}});
  assert.equal((await post("wrong-account")).status,202);
  await db.messageLog.update({where:{id:messageId},data:{providerAccountKey:null,providerMessageId:"wrong-id"}});
  assert.equal((await post("wrong-provider")).status,202);
  await db.messageLog.update({where:{id:messageId},data:{providerMessageId:null}});
  assert.equal(await receipts(),0);
  const early=await post("shared-exact-email");assert.equal(early.status,200);
  assert.deepEqual(await early.json(),{ok:true,retained:true,matched:false,applied:false});
  assert.equal((await post("shared-exact-email")).status,200);assert.equal(await receipts(),1);
  const receipt=await db.messageDeliveryReceipt.findFirstOrThrow({where:{providerMessageId:providerId}});
  assert.equal(receipt.accountKey,"fixture-shared-resend");assert.equal(receipt.deliveryStatus,"DELIVERED");
  assert.equal(receipt.processedAt,null);assert.equal((await db.messageLog.findUniqueOrThrow({where:{id:messageId}})).providerDeliveryStatus,null);
  await db.messageLog.update({where:{id:messageId},data:{providerMessageId:providerId,providerAccountKey:"fixture-shared-resend"}});
  assert.equal((await post("shared-exact-email")).status,200);assert.equal(await receipts(),1);
  assert.equal((await db.messageLog.findUniqueOrThrow({where:{id:messageId}})).providerDeliveryStatus,null,"only scoped worker may apply retained receipt");
  const legacyReply=await post("ordinary-legacy",{untagged:true,providerId:legacy.providerMessageId!});
  assert.equal(legacyReply.status,200);assert.equal((await legacyReply.json()).matched,true);
  assert.equal((await db.messageLog.findUniqueOrThrow({where:{id:legacy.id}})).providerDeliveryStatus,"DELIVERED");
  assert.equal(await db.messageDeliveryReceipt.count({where:{providerMessageId:legacy.providerMessageId!}}),0);
});
