import assert from "node:assert/strict";
import {test,after} from "node:test";
import {manualPaymentTerms} from "../src/services/manual-reservation-payment-terms";
import {PrismaClient} from "@prisma/client";
import {startPaymentRequest,bindSession,applyPaymentEvidence} from "../src/services/manual-reservation-payment.store.ts";
import {canonicalManualPaymentPorts} from "../src/services/manual-reservation-payment.canonical.ts";
import type {DB,Ports,StoredRequest} from "../src/services/manual-reservation-payment.store.ts";
import type {PaymentSnapshot} from "../src/services/manual-reservation-payment.policy.ts";
if(!/^postgresql:\/\/pingo_lab@127\.0\.0\.1:\d+\/manual_payment_canonical$/.test(process.env.DATABASE_URL??""))throw Error("DISPOSABLE_DB_REQUIRED");
globalThis.fetch=async()=>{throw Error("EXTERNAL_NETWORK_FORBIDDEN");};
const prisma=new PrismaClient(), db=prisma as unknown as DB;
after(()=>prisma.$disconnect());
async function fixture(n:number,connected=false,strict=false,guestSelfCancellationEnabled=true,guestEmail:string|null=null,policyScenarios?:string[]){
 const org=await prisma.organization.create({data:{name:"Manual payment test",stripeConnectAccountId:"acct_fixture"+n,stripeConnectChargesEnabled:true}});
 const prop=await prisma.property.create({data:{name:"Fixture",organizationId:org.id,timezone:"America/Puerto_Rico",status:"ACTIVE",
   checkInTime:"16:00",checkOutTime:"11:00",pinAIEnabled:false,cleaningNfcEnabled:false,
   distributionEnabled:connected,distributionStatus:connected?"ACTIVE":"DISABLED"}});
 await prisma.lock.create({data:{propertyId:prop.id,ttlockLockId:999000+n,isActive:true}});
 if(policyScenarios)await prisma.propertyCancellationPolicy.create({data:{propertyId:prop.id,name:"Custom fixture",type:"CUSTOM",nonRefundableScenarios:policyScenarios,guestSelfCancellationEnabled}});
 else if(strict)await prisma.propertyCancellationPolicy.create({data:{propertyId:prop.id,name:"Strict fixture",type:"STRICT",guestSelfCancellationEnabled}});
 const snapshot=await buildCancellationPolicySnapshot(prop.id);
 const row=await startPaymentRequest(db,canonicalManualPaymentPorts,{organizationId:org.id,propertyId:prop.id,clientRequestId:"req"+n,
  checkIn:new Date("2027-02-14T20:00:00Z"),checkOut:new Date("2027-02-18T15:00:00Z"),amountCents:43800,currency:"usd",
  quote:{guestName:"Fixture guest",guestEmail,guestPhone:null,propertyLabel:prop.name,preferredLanguage:"es",checkInDateKey:"2027-02-14",checkOutDateKey:"2027-02-18",
   pricingBreakdown:{totalAmount:438,currency:"usd"},cancellationPolicySnapshot:snapshot,cancellationPolicyDisclosure:manualPaymentTerms(snapshot,"es",new Date("2027-02-14T20:00:00Z"))}});
 return {org,prop,row};
}
function paid(r:StoredRequest):PaymentSnapshot{return {accountId:r.accountId,sessionId:r.sessionId!,flow:"manual_reservation_payment",
 requestId:r.id,organizationId:r.organizationId,propertyId:r.propertyId,status:"complete",paymentStatus:"paid",
 amountTotal:r.amountCents,currency:r.currency,paymentIntentId:"pi_"+r.id,paymentIntentStatus:"succeeded",amountReceived:r.amountCents,verifiedTerminalAsyncFailure:false};}
test("actual canonical ingest creates MANUAL PAID, guest journey and pending access grant only after verified payment",async()=>{
 const {row,prop}=await fixture(1);const r=await bindSession(db,canonicalManualPaymentPorts,row.id,"cs_"+row.id);
 assert.equal(await prisma.reservation.count({where:{propertyId:prop.id}}),0);
 assert.equal(await prisma.accessGrant.count({where:{lock:{propertyId:prop.id}}}),0);
 const p=paid(r),unpaid={...p,paymentStatus:"unpaid" as const,paymentIntentStatus:"processing" as const,amountReceived:0};
 assert.equal((await applyPaymentEvidence(db,canonicalManualPaymentPorts,r.id,unpaid)).action,"WAIT");
 assert.equal(await prisma.propertyBlockedDate.count({where:{propertyId:prop.id}}),1);
 assert.equal(await prisma.reservation.count({where:{propertyId:prop.id}}),0);
 const decisions=await Promise.all(Array.from({length:5},()=>applyPaymentEvidence(db,canonicalManualPaymentPorts,r.id,p)));
 assert.equal(decisions.filter(d=>d.action==="FINALIZE_ATOMICALLY").length,1);
 const [booking]=await prisma.reservation.findMany({where:{propertyId:prop.id}});
 assert.equal(await prisma.reservation.count({where:{propertyId:prop.id}}),1);
 assert.equal(booking.source,"MANUAL");assert.equal(booking.status,"ACTIVE");assert.equal(booking.paymentState,"PAID");
 assert.equal(booking.externalProvider,"PIN_GO_MANUAL");assert.equal(booking.externalId,r.id);
 assert.equal(Number(booking.amountCollected),438);assert.equal(booking.stripeConnectedAccountId,r.accountId);
 assert.equal(booking.stripeCheckoutSessionId,r.sessionId);assert.equal(booking.stripePaymentIntentId,p.paymentIntentId);
 assert.equal(booking.checkIn.toISOString(),r.checkIn.toISOString());assert.equal(booking.checkOut.toISOString(),r.checkOut.toISOString());
 assert.equal(await prisma.guestJourney.count({where:{reservationId:booking.id}}),1);
 assert.equal(await prisma.accessGrant.count({where:{reservationId:booking.id,status:"PENDING"}}),1);
 assert.equal(await prisma.propertyBlockedDate.count({where:{propertyId:prop.id}}),0);
 const jobs=await prisma.$queryRawUnsafe<{state:string;coreResult:Record<string,unknown>}[]>('SELECT "state","coreResult" FROM "ManualReservationPaymentActivation" WHERE "reservationId"=$1',booking.id);
 assert.equal(jobs.length,1);assert.equal(jobs[0]?.state,"PENDING");assert.equal(jobs[0]?.coreResult.guestToken,undefined);
});
test("actual availability rejects competing hold and reverses atomic ingest if activation handoff fails",async()=>{
 const {row,prop}=await fixture(2);const r=await bindSession(db,canonicalManualPaymentPorts,row.id,"cs_"+row.id);
 const failing:Ports={...canonicalManualPaymentPorts,async finalize(tx,req,pi){await canonicalManualPaymentPorts.finalize(tx,req,pi);throw Error("SIMULATED_ROLLBACK");}};
 await assert.rejects(applyPaymentEvidence(db,failing,r.id,paid(r)),/SIMULATED_ROLLBACK/);
 assert.equal(await prisma.reservation.count({where:{propertyId:prop.id}}),0);
 assert.equal(await prisma.propertyBlockedDate.count({where:{propertyId:prop.id}}),1);
 await applyPaymentEvidence(db,canonicalManualPaymentPorts,r.id,paid(r));
 assert.equal(await prisma.reservation.count({where:{propertyId:prop.id}}),1);
});
test("connected property uses existing certified incremental availability outbox producer",async()=>{
 const {row,prop}=await fixture(3,true);
 const events=await prisma.distributionOutboxEvent.findMany({where:{propertyId:prop.id,sourceEntityId:row.holdReference}});
 assert.equal(events.length,1);assert.equal(events[0].messageKind,"AVAILABILITY");assert.equal(events[0].syncMode,"INCREMENTAL");
 assert.equal(events[0].trigger,"BLOCKED_DATE_CREATE");
 assert.equal(await prisma.reservation.count({where:{propertyId:prop.id}}),0);
 await assert.rejects(bindSession(db,canonicalManualPaymentPorts,row.id,"cs_"+row.id),/LINK_NOT_ELIGIBLE/);
});

import {processManualPaidActivation,flagStaleManualPaidActivations,createCanonicalActivationPorts} from "../src/services/manual-reservation-payment.activation";
import type {ActivationPorts} from "../src/services/manual-reservation-payment.activation";
async function confirmedFixture(n:number,strict=false,guestSelfCancellationEnabled=true,policyScenarios?:string[]){
 const {row,prop}=await fixture(n,false,strict,guestSelfCancellationEnabled,null,policyScenarios);const r=await bindSession(db,canonicalManualPaymentPorts,row.id,"cs_"+row.id);
 await applyPaymentEvidence(db,canonicalManualPaymentPorts,r.id,paid(r));
 return {request:r,prop};
}
const activationJob=async(requestId:string)=>(await prisma.$queryRawUnsafe<{state:string;phase:string;reviewReason:string|null}[]>('SELECT "state","phase","reviewReason" FROM "ManualReservationPaymentActivation" WHERE "requestId"=$1',requestId))[0]!;
test("five concurrent activation workers reuse actual canonical postcommit once, calls simulated",async()=>{
 const {request,prop}=await confirmedFixture(4);
 let core=0,email=0,cleaning=0,audit=0;
 const real=createCanonicalActivationPorts(prisma,"https://api.pin-ngo.com/");
 const mock:ActivationPorts={
  async finishCore(row,result){core++;await real.finishCore(row,result);},
  async confirmGuest(){email++;return "SENT";},
  async dispatchCleaning(){cleaning++;return "NO_PENDING";},
  async audit(){audit++;}
 };
 const results=await Promise.all(Array.from({length:5},()=>processManualPaidActivation(prisma,mock,request.id)));
 assert.equal(results.filter(x=>x.status==="DONE").length,1);
 assert.deepEqual([core,email,cleaning,audit],[1,1,1,1]);
 assert.equal((await activationJob(request.id)).phase,"DONE");
 const booking=await prisma.reservation.findFirst({where:{propertyId:prop.id}});assert.ok(booking?.lastReconciledAt);
});
test("uncertain email result records review; never replays the send",async()=>{
 const {request}=await confirmedFixture(5);let count=0;
 const mock:ActivationPorts={async finishCore(){},async confirmGuest(){count++;throw Error("SIMULATED_LOST_RECEIPT");},
  async dispatchCleaning(){throw Error("MUST_NOT_DISPATCH");},async audit(){}};
 const result=await processManualPaidActivation(prisma,mock,request.id);assert.equal(result.status,"REVIEW");
 assert.equal((await activationJob(request.id)).phase,"EMAIL");assert.equal((await activationJob(request.id)).state,"REVIEW");
 assert.equal((await processManualPaidActivation(prisma,mock,request.id)).status,"NOT_CLAIMED");assert.equal(count,1);
});
test("stale claimed phase is review, no speculative replay",async()=>{
 const {request}=await confirmedFixture(6);
 await prisma.$executeRawUnsafe(`UPDATE "ManualReservationPaymentActivation" SET "state"='CLAIMED',"phase"='EMAIL',"claimedAt"='2026-01-01' WHERE "requestId"=$1`,request.id);
 assert.equal(await flagStaleManualPaidActivations(prisma,new Date("2026-12-01")),1);
 assert.equal((await activationJob(request.id)).reviewReason,"CLAIM_STALE_RECONCILE_BEFORE_RETRY");
});
import express from "express";
import {request as httpRequest} from "node:http";
import type Stripe from "stripe";
import {applyManualReservationDiscount} from "../src/services/manual-reservation-discount.policy";
import {createManualPaymentRouter} from "../src/routes/dashboard.manual-payment.routes";
import {calculateDirectBookingPricing} from "../src/services/direct-booking-pricing.service";
import {buildCancellationPolicySnapshot,evaluateCancellationPolicy} from "../src/services/cancellation-policy.service";
import type {StripePort} from "../src/services/manual-reservation-payment.stripe.ts";
test("actual HTTP endpoints authorize tenant and price, hold inventory then return an idempotent link with mock Stripe",async()=>{
 const org=await prisma.organization.create({data:{name:"HTTP fixture",stripeConnectAccountId:"acct_httpfixture",stripeConnectChargesEnabled:true}});
 const prop=await prisma.property.create({data:{name:"Demo HTTP",organizationId:org.id,timezone:"America/Puerto_Rico",status:"ACTIVE",
   checkInTime:"16:00",checkOutTime:"11:00",baseNightlyRate:100,cleaningFee:30,pinAIEnabled:false,distributionEnabled:false}});
 const pricing=await calculateDirectBookingPricing({propertyId:prop.id,checkIn:new Date("2027-02-14T00:00:00Z"),checkOut:new Date("2027-02-18T00:00:00Z")});
 const cents=Math.round(Number(pricing.totalAmount)*100);
 const excluded=await prisma.property.create({data:{name:"Excluded same organization",organizationId:org.id,
  timezone:"America/Puerto_Rico",status:"ACTIVE",checkInTime:"16:00",checkOutTime:"11:00",
  baseNightlyRate:100,cleaningFee:30,pinAIEnabled:false,distributionEnabled:false}});
 assert.ok(cents>0);
 const sessions=new Map<string,Stripe.Checkout.Session>();let creates=0;let disclosed="";
 const stripe:StripePort={checkout:{sessions:{
  async create(p,o){creates++;assert.equal(o.stripeAccount,"acct_httpfixture");
   assert.equal(p.after_expiration,undefined,"Manual checkout must not enable abandoned-cart recovery");
   assert.equal(p.customer_email,"guest@example.invalid");assert.equal(p.locale,"es");
   assert.equal(p.payment_intent_data?.receipt_email,undefined,"No unrequested live receipt override");
   disclosed=(p.custom_text?.submit as {message:string})?.message;assert.match(disclosed,/Al pagar, aceptas/);
   const id="cs_http_"+o.idempotencyKey!.split(":").pop();
   const s={id,livemode:false,mode:"payment",status:"open",payment_status:"unpaid",url:"https://checkout.stripe.com/c/pay/"+id,
    client_reference_id:p.client_reference_id,metadata:p.metadata,amount_total:p.line_items![0].price_data!.unit_amount,
    currency:"usd",expires_at:p.expires_at,custom_text:p.custom_text} as Stripe.Checkout.Session;
   sessions.set(id,s);return s;},
  async retrieve(id,_p,o){assert.equal(o.stripeAccount,"acct_httpfixture");return sessions.get(id)!;},
  async expire(id,_p,o){assert.equal(o.stripeAccount,"acct_httpfixture");const s=sessions.get(id)!;s.status="expired";return s;}
 }},paymentIntents:{async retrieve(){throw Error("NO_PAYMENT_IN_THIS_TEST");}}};
 let enabled=false,management=false,scope=prop.id,noticeSends=0;
 const app=express();app.use(express.json());
 app.use(createManualPaymentRouter({prisma,ports:canonicalManualPaymentPorts,stripe,live:false,enabled:()=>enabled,enabledForProperty:id=>id===scope,managementEnabled:()=>management,now:()=>new Date(),appOrigin:"https://app.pin-ngo.com/",
  calculate:calculateDirectBookingPricing,policy:buildCancellationPolicySnapshot,
  sendNotice:async(msg,key)=>{noticeSends++;assert.equal(msg.to,"guest@example.invalid");assert.match(msg.text,/confirmará únicamente cuando Stripe confirme/);assert.ok(key.startsWith("pingo-manual-pay-notice-v1:"));assert.match(msg.text,/https:\/\/checkout.stripe.com/);assert.doesNotMatch(msg.text,/https:\/\/[^\s]*recover/i);return "mock-resend-receipt";},
  auth:(req,_res,next)=>{(req as any).user={orgId:req.header("x-fixture-org")??org.id,role:req.header("x-fixture-role")??"ORG_ADMIN"};next();},
  admin:(_req,_res,next)=>next()}));
 const server=app.listen(0,"127.0.0.1");await new Promise<void>(resolve=>server.once("listening",resolve));
 const port=(server.address() as {port:number}).port;
 const path="/api/dashboard/properties/"+prop.id+"/manual-payment-requests";
 async function call(method:string,path:string,body?:unknown,headers:Record<string,string>={}):Promise<{status:number;data:any}>{
   return new Promise((resolve,reject)=>{const r=httpRequest({hostname:"127.0.0.1",port,path,method,headers:{"Content-Type":"application/json",...headers}},res=>{
     const parts:Buffer[]=[];res.on("data",x=>parts.push(x));res.on("end",()=>resolve({status:res.statusCode!,data:JSON.parse(Buffer.concat(parts).toString())}));
   });r.on("error",reject);r.end(body?JSON.stringify(body):undefined);});
 }
 const input={clientRequestId:"test-http-one",expectedAmountCents:cents,guestName:"Fixture",guestEmail:"guest@example.invalid",preferredLanguage:"es",
  checkIn:"2027-02-14",checkOut:"2027-02-18"};
 try {
  assert.equal((await call("POST",path,input)).status,404);enabled=true;
  const outside=path.replace(prop.id,excluded.id);
  assert.equal((await call("POST",outside,input)).status,404);
  assert.equal((await call("POST",outside+"/date-increase",{})).status,404);
  assert.equal(await prisma.propertyBlockedDate.count({where:{propertyId:excluded.id}}),0);
  assert.equal(await prisma.reservation.count({where:{propertyId:excluded.id}}),0);
  assert.equal(await prisma.$queryRawUnsafe('SELECT count(*)::int AS n FROM "ManualReservationPaymentRequest" WHERE "propertyId"=$1',excluded.id).then((x:any)=>x[0].n),0);
  assert.equal(creates,0);
  assert.equal((await call("POST",path,input,{"x-fixture-org":"other"})).status,404);
  assert.equal((await call("POST",path,input,{"x-fixture-role":"MEMBER"})).status,404);
  assert.equal((await call("POST",path,{...input,expectedAmountCents:cents+1})).data.error,"PRICE_CHANGED");
  assert.equal(await prisma.propertyBlockedDate.count({where:{propertyId:prop.id}}),0);
  const a=await call("POST",path,input);assert.equal(a.status,200,JSON.stringify(a.data));
  assert.equal(a.data.kind,"LINK");assert.equal(a.data.url,"https://checkout.stripe.com/c/pay/"+a.data.sessionId);assert.equal(a.data.request.state,"AWAITING_PAYMENT");assert.equal(a.data.request.amountCents,cents);
  const [stored]=await prisma.$queryRawUnsafe<{quote:{cancellationPolicyDisclosure:string}}[]>('SELECT "quote" FROM "ManualReservationPaymentRequest" WHERE "id"=$1',a.data.request.id);
  assert.equal(stored.quote.cancellationPolicyDisclosure,disclosed);
  assert.equal(await prisma.reservation.count({where:{propertyId:prop.id}}),0);
  assert.equal(await prisma.propertyBlockedDate.count({where:{propertyId:prop.id}}),1);
  // Replay uses frozen quote notwithstanding subsequently changed price.
  await prisma.property.update({where:{id:prop.id},data:{baseNightlyRate:200}});
  const b=await call("POST",path,input);assert.equal(b.status,200);assert.equal(b.data.sessionId,a.data.sessionId);assert.equal(creates,1);
  const list=await call("GET",path);assert.equal(list.data.items.length,1);assert.equal(list.data.items[0].guestEmail,undefined);assert.equal(list.data.items[0].canEmail,true);
  const ep=path+"/"+a.data.request.id+"/email";
  const sent=await call("POST",ep,{});assert.equal(sent.status,200,JSON.stringify(sent.data));assert.equal(sent.data.status,"SENT");
  const replay=await call("POST",ep,{});assert.equal(replay.status,200);assert.equal(noticeSends,1);
  const bad=await call("POST",path,{...input,guestName:"Different"});assert.equal(bad.data.error,"IDEMPOTENCY_CONFLICT");
  const cancel=path+"/"+a.data.request.id+"/cancel";
  // Scope removal, while the global switch remains enabled, must not disclose
  // a new link or email it; the earlier request remains manageable.
  scope=excluded.id;
  assert.equal((await call("GET",path)).data.items[0].canEmail,false);
  assert.equal((await call("POST",ep,{})).status,404);
  assert.equal((await call("POST",path+"/"+a.data.request.id+"/link",{})).status,404);
  assert.equal((await call("POST",path,{...input,clientRequestId:"excluded-no-new"})).status,404);
  assert.equal(creates,1);assert.equal(noticeSends,1);
  scope=prop.id;
  // Drain mode: no new request or provider link issuance. The existing unpaid
  // link remains visible and cancellable to exactly the authorized admin.
  enabled=false;management=true;
  const pausedList=await call("GET",path);
  assert.equal(pausedList.status,200);assert.equal(pausedList.data.items.length,1);
  assert.equal(pausedList.data.items[0].canCancel,true);assert.equal(pausedList.data.items[0].canEmail,false);
  assert.equal((await call("GET",path,undefined,{"x-fixture-role":"MEMBER"})).status,404);
  assert.equal((await call("POST",path,{...input,clientRequestId:"pause-no-new"})).status,404);
  assert.equal((await call("POST",path+"/date-increase",{})).status,404);
  assert.equal((await call("POST",path+"/"+a.data.request.id+"/link",{})).status,404);
  assert.equal((await call("POST",ep,{})).status,404);
  assert.equal(creates,1);assert.equal(noticeSends,1);
  assert.equal((await call("POST",cancel,{},{"x-fixture-org":"other"})).status,404);
  const closed=await call("POST",cancel,{});assert.equal(closed.status,200);assert.equal(closed.data.request.state,"CLOSED_UNPAID");
  assert.equal(closed.data.request.canEmail,false);assert.equal(closed.data.request.canCancel,false);
  assert.equal(await prisma.propertyBlockedDate.count({where:{propertyId:prop.id}}),0);
  assert.equal((await call("POST",path+"/"+a.data.request.id+"/link",{})).status,404);
  assert.equal((await call("POST",cancel,{})).data.kind,"CLOSED");
  enabled=true;
  const discount={kind:"PERCENT",valueMinor:1000} as const;
  const recalculated=await calculateDirectBookingPricing({propertyId:prop.id,checkIn:new Date("2027-02-14T00:00:00Z"),checkOut:new Date("2027-02-18T00:00:00Z")});
  const discounted=applyManualReservationDiscount(recalculated,discount);
  const discountedInput={...input,clientRequestId:"discount-http-one",manualDiscount:discount,expectedAmountCents:discounted.totalAmountCents};
  assert.equal((await call("POST",path,{...discountedInput,expectedAmountCents:discounted.totalAmountCents+1})).data.error,"PRICE_CHANGED");
  assert.equal((await call("POST",path,{...discountedInput,manualDiscount:{kind:"PERCENT",valueMinor:10001}})).status,400);
  assert.equal(await prisma.propertyBlockedDate.count({where:{propertyId:prop.id}}),0);
  const d=await call("POST",path,discountedInput);assert.equal(d.status,200,JSON.stringify(d.data));
  assert.equal(d.data.request.amountCents,discounted.totalAmountCents);
  assert.equal(sessions.get(d.data.sessionId)?.amount_total,discounted.totalAmountCents);
  const [frozen]=await prisma.$queryRawUnsafe<{quote:{pricingBreakdown:any}}[]>('SELECT "quote" FROM "ManualReservationPaymentRequest" WHERE "id"=$1',d.data.request.id);
  assert.deepEqual(frozen.quote.pricingBreakdown.manualDiscountSnapshot,discounted.manualDiscountSnapshot);
  assert.equal(frozen.quote.pricingBreakdown.cleaningFee,recalculated.cleaningFee);
  assert.equal(frozen.quote.pricingBreakdown.amenitiesTotal,recalculated.amenitiesTotal);
  assert.equal((await call("POST",path,discountedInput)).data.sessionId,d.data.sessionId);
  assert.equal((await call("POST",path,{...discountedInput,manualDiscount:{kind:"FIXED",valueMinor:discounted.manualDiscountSnapshot!.appliedAmountCents}})).data.error,"IDEMPOTENCY_CONFLICT");
  assert.equal(creates,2);
  await prisma.lock.create({data:{propertyId:prop.id,ttlockLockId:999901,isActive:true}});
  const [storedDiscount]=await prisma.$queryRawUnsafe<StoredRequest[]>('SELECT * FROM "ManualReservationPaymentRequest" WHERE "id"=$1',d.data.request.id);
  const evidence=paid(storedDiscount);
  assert.equal((await applyPaymentEvidence(db,canonicalManualPaymentPorts,storedDiscount.id,evidence)).action,"FINALIZE_ATOMICALLY");
  const [confirmed]=await prisma.reservation.findMany({where:{propertyId:prop.id}});
  assert.equal(confirmed.paymentState,"PAID");
  assert.equal(Number(confirmed.totalAmount)*100,discounted.totalAmountCents);
  assert.equal(Number(confirmed.amountCollected)*100,discounted.totalAmountCents);
  assert.deepEqual((confirmed.pricingBreakdown as any).manualDiscountSnapshot,discounted.manualDiscountSnapshot);
  const extension={organizationId:org.id,reservationId:confirmed.id,requestedByRole:"ORG_ADMIN",checkInDate:"2027-02-14",checkOutDate:"2027-02-19"};
  const quote=(await previewManualReservationDateChangeByHost(extension)).preview;
  const next=await calculateDirectBookingPricing({propertyId:prop.id,checkIn:new Date("2027-02-14T20:00:00Z"),checkOut:new Date("2027-02-19T15:00:00Z"),selectedAmenityIds:[],excludeReservationId:confirmed.id,stayDateKeys:{checkIn:"2027-02-14",checkOut:"2027-02-19"}});
  assert.equal(quote.proposed.totalAmount,applyManualReservationDiscount(next,discount).totalAmount);
  assert.equal((await prisma.reservation.findUniqueOrThrow({where:{id:confirmed.id}})).checkOut.toISOString(),confirmed.checkOut.toISOString());


 }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
import {confirmManualHoldDistribution,payloadClosesEveryNight} from "../src/services/manual-reservation-payment.inventory";
test("linked acknowledged Channex delivery must cover every exact held night with zero availability",async()=>{
 const {row,org,prop}=await fixture(7,true);
 const pms=await prisma.pmsConnection.create({data:{organizationId:org.id,provider:"CHANNEX",status:"ACTIVE"}});
 const listing=await prisma.pmsListing.create({data:{connectionId:pms.id,propertyId:prop.id,externalListingId:"room-fixture",
   metadata:{provider:"CHANNEX",channexPropertyId:"hotel-fixture",channexRatePlanId:"rate-fixture"}}});
 const event=await prisma.distributionOutboxEvent.findFirstOrThrow({where:{sourceEntityId:row.holdReference}});
 const identity={property_id:"hotel-fixture",room_type_id:"room-fixture"};
 const closes={values:[{...identity,date_from:"2027-02-14",date_to:"2027-02-17",availability:0}]};
 const mapping={channexPropertyId:"hotel-fixture",externalRoomTypeId:"room-fixture"};
 assert.ok(payloadClosesEveryNight(closes,"2027-02-14","2027-02-18",mapping));
 assert.ok(!payloadClosesEveryNight({values:[{...identity,date_from:"2027-02-14",date_to:"2027-02-16",availability:0}]},"2027-02-14","2027-02-18",mapping));
 assert.ok(!payloadClosesEveryNight({values:[...closes.values,{...identity,date:"2027-02-17",availability:1}]},"2027-02-14","2027-02-18",mapping));
 assert.ok(!await confirmManualHoldDistribution(prisma,org.id,prop.id,row.id));
 // Synthetic acknowledgement only; no provider calls.
 const delivery=await prisma.channexAriDelivery.create({data:{organizationId:org.id,propertyId:prop.id,connectionId:pms.id,listingId:listing.id,
   messageKind:"AVAILABILITY",syncMode:"INCREMENTAL",scope:"DATE_RANGE",status:"SENT",
   payload:{values:[{...identity,date_from:"2027-02-14",date_to:"2027-02-16",availability:0}]},
   payloadHash:"fixture",payloadValueCount:1,payloadBytes:100,channexTaskId:"mock-task",sentAt:new Date(event.createdAt.getTime()+1000),warningCount:0}});
 await prisma.distributionOutboxEvent.update({where:{id:event.id},data:{status:"MERGED",deliveryId:delivery.id}});
 assert.ok(!await confirmManualHoldDistribution(prisma,org.id,prop.id,row.id));
 await prisma.channexAriDelivery.update({where:{id:delivery.id},data:{payload:closes,warningCount:1}});
 assert.ok(!await confirmManualHoldDistribution(prisma,org.id,prop.id,row.id));
 await prisma.channexAriDelivery.update({where:{id:delivery.id},data:{warningCount:0}});
 assert.ok(await confirmManualHoldDistribution(prisma,org.id,prop.id,row.id));
 assert.equal((await bindSession(db,canonicalManualPaymentPorts,row.id,"cs_"+row.id)).state,"AWAITING_PAYMENT");
});
import {cancelPaymentLink,getPaymentLink} from "../src/services/manual-reservation-payment.stripe";
import {inspectCheckout} from "../src/services/manual-reservation-payment.store";
function cancellationStripe(r:StoredRequest,caseName:"open"|"processing"|"paid-race"|"lost-expire"|"lost-create"|"in-flight"){
 const metadata={flow:"manual_reservation_payment",requestId:r.id,organizationId:r.organizationId,propertyId:r.propertyId};
 let status="open",paymentStatus="unpaid",piStatus:string|null=null,received=0,expires=0,creates=0;
 if(caseName==="processing"){status="complete";piStatus="processing";}
 const session=()=>({id:"cs_cancel_"+r.id,livemode:false,mode:"payment",client_reference_id:r.id,metadata,currency:"usd",amount_total:r.amountCents,status,
   payment_status:paymentStatus,payment_intent:piStatus?"pi_cancel_"+r.id:null,custom_text:{submit:{message:(r.quote as {cancellationPolicyDisclosure:string}).cancellationPolicyDisclosure}},url:"https://checkout.stripe.com/c/pay/test",expires_at:Math.floor(r.createdAt.getTime()/1000)+86400} as Stripe.Checkout.Session);
 const assertScope=(o:Stripe.RequestOptions)=>assert.equal(o.stripeAccount,r.accountId);
 const stripe:StripePort={checkout:{sessions:{
  async create(_p,o){assertScope(o);creates++;if(caseName==="lost-create")throw Error("LOST_RESPONSE");return session();},
  async retrieve(_id,_p,o){assertScope(o);return session();},
  async expire(_id,_p,o){assertScope(o);expires++;
   if(caseName==="paid-race"){status="complete";paymentStatus="paid";piStatus="succeeded";received=r.amountCents;throw Error("ALREADY_COMPLETE");}
   if(caseName==="lost-expire")throw Error("UNKNOWN_EXPIRY");
   status="expired";return session();}
 }},paymentIntents:{async retrieve(id,_p,o){assertScope(o);return {id,livemode:false,amount:r.amountCents,currency:"usd",metadata,status:piStatus,amount_received:received} as Stripe.PaymentIntent;}}};
 return {stripe,session,get expires(){return expires},get creates(){return creates}};
}
const holdCount=(propertyId:string)=>prisma.propertyBlockedDate.count({where:{propertyId}});
const cancelInput=(r:StoredRequest,stripe:StripePort)=>({db,ports:canonicalManualPaymentPorts,stripe,requestId:r.id,organizationId:r.organizationId,propertyId:r.propertyId,live:false});
test("unsent staged request releases once; wrong tenant and future creation rejected",async()=>{
 const {row,prop}=await fixture(8);const fake=cancellationStripe(row,"open");
 await assert.rejects(cancelPaymentLink({...cancelInput(row,fake.stripe),organizationId:"wrong"}),/REQUEST_NOT_FOUND/);
 assert.equal(await holdCount(prop.id),1);
 assert.equal((await cancelPaymentLink(cancelInput(row,fake.stripe))).kind,"CLOSED");
 assert.equal((await cancelPaymentLink(cancelInput(row,fake.stripe))).kind,"CLOSED");
 assert.equal(await holdCount(prop.id),0);
 await assert.rejects(inspectCheckout(db,canonicalManualPaymentPorts,row.id,row.organizationId),/PAYMENT_CANCELLATION_REQUESTED/);
 assert.equal(fake.creates,0);assert.equal(fake.expires,0);
});
test("open unpaid Checkout expires and releases exactly once",async()=>{
 const {row,prop}=await fixture(9);const fake=cancellationStripe(row,"open");
 await bindSession(db,canonicalManualPaymentPorts,row.id,fake.session().id);
 assert.equal((await cancelPaymentLink(cancelInput(row,fake.stripe))).kind,"CLOSED");
 assert.equal((await cancelPaymentLink(cancelInput(row,fake.stripe))).kind,"CLOSED");
 assert.equal(await holdCount(prop.id),0);assert.equal(fake.expires,1);
 assert.equal(await prisma.reservation.count({where:{propertyId:prop.id}}),0);
});
test("processing payment never expires or releases",async()=>{
 const {row,prop}=await fixture(10);const fake=cancellationStripe(row,"processing");
 await bindSession(db,canonicalManualPaymentPorts,row.id,fake.session().id);
 assert.equal((await cancelPaymentLink(cancelInput(row,fake.stripe))).kind,"PENDING_VERIFICATION");assert.equal(fake.expires,0);
 assert.equal(await holdCount(prop.id),1);assert.equal(await prisma.reservation.count({where:{propertyId:prop.id}}),0);
});
test("payment wins expiry race; canonical reservation confirmed, not released",async()=>{
 const {row,prop}=await fixture(11);const fake=cancellationStripe(row,"paid-race");
 await bindSession(db,canonicalManualPaymentPorts,row.id,fake.session().id);
 assert.equal((await cancelPaymentLink(cancelInput(row,fake.stripe))).kind,"PAID");
 assert.equal(await holdCount(prop.id),0);assert.equal(await prisma.reservation.count({where:{propertyId:prop.id,paymentState:"PAID"}}),1);
 assert.equal((await activationJob(row.id)).state,"PENDING");
 assert.equal((await cancelPaymentLink(cancelInput(row,fake.stripe))).kind,"NOT_CANCELLABLE");
});
test("unknown expiration keeps hold; link cannot be reissued",async()=>{
 const {row,prop}=await fixture(12);const fake=cancellationStripe(row,"lost-expire");
 await bindSession(db,canonicalManualPaymentPorts,row.id,fake.session().id);
 assert.equal((await cancelPaymentLink(cancelInput(row,fake.stripe))).kind,"PENDING_VERIFICATION");
 assert.equal(await holdCount(prop.id),1);
 await assert.rejects(inspectCheckout(db,canonicalManualPaymentPorts,row.id,row.organizationId),/PAYMENT_CANCELLATION_REQUESTED/);
});
test("lost create response retains dates and does not create replacement Checkout",async()=>{
 const {row,prop}=await fixture(13);const fake=cancellationStripe(row,"lost-create");
 const input={...cancelInput(row,fake.stripe),now:row.createdAt,appOrigin:"https://app.pin-ngo.com/"};
 await assert.rejects(getPaymentLink(input),/LOST_RESPONSE/);
 assert.equal((await cancelPaymentLink(cancelInput(row,fake.stripe))).kind,"PENDING_VERIFICATION");
 assert.equal(await holdCount(prop.id),1);
 await assert.rejects(getPaymentLink(input),/PAYMENT_CANCELLATION_REQUESTED/);
 assert.equal(fake.creates,1);assert.equal(fake.expires,0);
});
test("cancel during provider creation keeps hold; bound response cannot expose URL",async()=>{
 const {row,prop}=await fixture(14);const fake=cancellationStripe(row,"in-flight");
 let ready!:()=>void,release!:()=>void;
 const entered=new Promise<void>(r=>ready=r),waiting=new Promise<void>(r=>release=r);
 const create=fake.stripe.checkout.sessions.create;
 fake.stripe.checkout.sessions.create=async(p,o)=>{ready();await waiting;return create(p,o);};
 const promise=getPaymentLink({...cancelInput(row,fake.stripe),now:row.createdAt,appOrigin:"https://app.pin-ngo.com/"});
 await entered;
 assert.equal((await cancelPaymentLink(cancelInput(row,fake.stripe))).kind,"PENDING_VERIFICATION");assert.equal(await holdCount(prop.id),1);
 release();await assert.rejects(promise,/PAYMENT_CANCELLATION_REQUESTED/);
 assert.equal((await cancelPaymentLink(cancelInput(row,fake.stripe))).kind,"CLOSED");assert.equal(await holdCount(prop.id),0);
});
import {processPendingManualPaidActivations} from "../src/services/manual-reservation-payment.activation";
test("periodic recovery picks committed, never-claimed paid bookings only; concurrent workers do not replay",async()=>{
 const {request:first}=await confirmedFixture(15),{request:second}=await confirmedFixture(16),{request:uncertain}=await confirmedFixture(17);
 await prisma.$executeRawUnsafe(`UPDATE "ManualReservationPaymentActivation" SET "state"='REVIEW' WHERE "requestId"=$1`,uncertain.id);
 // Prior deliberately pending test fixtures are not part of this recovery case.
 await prisma.$executeRawUnsafe(`UPDATE "ManualReservationPaymentActivation" SET "state"='REVIEW' WHERE "state"='PENDING' AND "requestId" NOT IN ($1,$2)`,first.id,second.id);
 let core=0,mail=0,cleaning=0;
 const mock:ActivationPorts={async finishCore(){core++},async confirmGuest(){mail++;return "SENT"},async dispatchCleaning(){cleaning++;return "NO_PENDING"},async audit(){}};
 const results=await Promise.all([processPendingManualPaidActivations(prisma,mock,2),processPendingManualPaidActivations(prisma,mock,2)]);
 assert.equal(results.reduce((a,b)=>a+b.done,0),2);
 assert.deepEqual([core,mail,cleaning],[2,2,2]);
 assert.equal((await activationJob(first.id)).state,"DONE");assert.equal((await activationJob(second.id)).state,"DONE");
 assert.equal((await activationJob(uncertain.id)).state,"REVIEW");
 assert.equal((await processPendingManualPaidActivations(prisma,mock)).attempted,0);
});

import {manualPaymentIssuanceEnabled,manualPaymentManagementEnabled,manualPaymentIssuanceEnabledForProperty} from "../src/services/manual-reservation-payment.runtime";
test("manual Stripe pilot scope is explicit and fails closed; recovery remains independent",()=>{
 const one="fixtureproperty001",two="fixtureproperty002";
 for(const scope of [undefined,"","all","property 1",one+","+two," "+one,one+" ", "ALL "]) {
  const env={MANUAL_STRIPE_PAYMENT_ENABLED:"true",MANUAL_STRIPE_PAYMENT_SCOPE:scope};
  assert.equal(manualPaymentIssuanceEnabledForProperty(one,env),false);
  assert.equal(manualPaymentIssuanceEnabledForProperty(two,env),false);
 }
 const env={MANUAL_STRIPE_PAYMENT_ENABLED:"true",MANUAL_STRIPE_PAYMENT_SCOPE:one};
 assert.equal(manualPaymentIssuanceEnabled(env),true);
 assert.equal(manualPaymentIssuanceEnabledForProperty(one,env),true);
 assert.equal(manualPaymentIssuanceEnabledForProperty(two,env),false);
 assert.equal(manualPaymentIssuanceEnabledForProperty(undefined,env),false);
 assert.equal(manualPaymentIssuanceEnabledForProperty(one,{...env,MANUAL_STRIPE_PAYMENT_ENABLED:"false"}),false);
 assert.equal(manualPaymentIssuanceEnabledForProperty(two,{...env,MANUAL_STRIPE_PAYMENT_SCOPE:"ALL"}),true);
 const drain={MANUAL_STRIPE_PAYMENT_ENABLED:"false",MANUAL_STRIPE_PAYMENT_SCOPE:one,MANUAL_STRIPE_PAYMENT_RECOVERY_ENABLED:"true"};
 assert.equal(manualPaymentManagementEnabled(drain),true);
 assert.equal(manualPaymentIssuanceEnabledForProperty(one,drain),false);
});
import stripeSdk from "../src/billing/stripe";
import {registerStripeWebhook} from "../src/webhooks/stripe.webhook";
test("mounted Stripe webhook verifies real signatures and ledger, then authoritative paid evidence activates once without substituting payer for guest",async()=>{
 const guestEmail="guest-a@example.invalid",payerEmail="payer-b@example.invalid";
 const {row,prop}=await fixture(18,false,false,true,guestEmail);
 const r=await bindSession(db,canonicalManualPaymentPorts,row.id,"cs_signed_"+row.id);
 const metadata={flow:"manual_reservation_payment",requestId:r.id,organizationId:r.organizationId,propertyId:r.propertyId};
 let paymentStatus="unpaid",piStatus="processing",received=0,total=r.amountCents;
 const session=()=>({id:r.sessionId!,object:"checkout.session",livemode:false,mode:"payment",status:"complete",
   payment_status:paymentStatus,client_reference_id:r.id,metadata,currency:r.currency,amount_total:total,
   payment_intent:"pi_signed_"+r.id,customer_email:guestEmail,customer_details:{email:payerEmail,name:"Fixture payer",phone:null}} as Stripe.Checkout.Session);
 let retrieved=0;
 const priorSession=stripeSdk.checkout.sessions.retrieve,priorPi=stripeSdk.paymentIntents.retrieve;
 stripeSdk.checkout.sessions.retrieve=(async(id:string,_p:unknown,opts:Stripe.RequestOptions)=>{
  assert.equal(id,r.sessionId);assert.equal(opts.stripeAccount,r.accountId);retrieved++;return session();
 }) as typeof priorSession;
 stripeSdk.paymentIntents.retrieve=(async(id:string,_p:unknown,opts:Stripe.RequestOptions)=>{
  assert.equal(opts.stripeAccount,r.accountId);assert.equal(id,"pi_signed_"+r.id);
  return {id,object:"payment_intent",livemode:false,amount:r.amountCents,currency:r.currency,metadata,status:piStatus,amount_received:received};
 }) as typeof priorPi;
 const secret="whsec_fixture_not_a_real_secret";
 const oldIssue=process.env.MANUAL_STRIPE_PAYMENT_ENABLED,oldManage=process.env.MANUAL_STRIPE_PAYMENT_RECOVERY_ENABLED;
 process.env.MANUAL_STRIPE_PAYMENT_ENABLED="false";
 process.env.MANUAL_STRIPE_PAYMENT_RECOVERY_ENABLED="true";
 assert.equal(manualPaymentIssuanceEnabled(),false);assert.equal(manualPaymentManagementEnabled(),true);
 process.env.STRIPE_WEBHOOK_SECRET=secret;
 const app=express();registerStripeWebhook(app);
 const server=app.listen(0,"127.0.0.1");await new Promise<void>(resolve=>server.once("listening",resolve));
 const port=(server.address() as {port:number}).port;
 const event=(id:string,type:string,account=r.accountId)=>({id,object:"event",type,account,livemode:false,created:Math.floor(Date.now()/1000),data:{object:session()}});
 async function post(e:ReturnType<typeof event>,valid=true){
  const payload=JSON.stringify(e);
  const signature=stripeSdk.webhooks.generateTestHeaderString({payload,secret:valid?secret:"whsec_wrong"});
  return new Promise<{status:number;body:string}>((resolve,reject)=>{
    const req=httpRequest({hostname:"127.0.0.1",port,path:"/webhooks/stripe",method:"POST",headers:{"Content-Type":"application/json","Content-Length":Buffer.byteLength(payload),"Stripe-Signature":signature}},res=>{
     const parts:Buffer[]=[];res.on("data",x=>parts.push(x));res.on("end",()=>resolve({status:res.statusCode!,body:Buffer.concat(parts).toString()}));
    });req.on("error",reject);req.end(payload);
  });
 }
 const count=()=>prisma.reservation.count({where:{propertyId:prop.id}});
 const originalFetch=globalThis.fetch;
 const mail:Record<string,any>[]=[];
 globalThis.fetch=async(input,init)=>{
   // Intercept only Resend with an entirely synthetic response. Never call originalFetch or the network.
   if(String(input)!=="https://api.resend.com/emails" || init?.method!=="POST")throw Error("EXTERNAL_NETWORK_FORBIDDEN");
   assert.equal(new Headers(init.headers).get("authorization"),"Bearer re_fixture_not_a_real_key");
   mail.push(JSON.parse(String(init?.body)));
   return new Response(JSON.stringify({id:"fixture-manual-guest-confirmation"}),{status:200,headers:{"Content-Type":"application/json"}});
 };
 try{
  assert.equal((await post(event("evt_bad_signature","checkout.session.completed"),false)).status,400);
  assert.equal(retrieved,0);assert.equal(await prisma.stripeEventLog.count({where:{stripeId:"evt_bad_signature"}}),0);
  assert.equal(await count(),0);assert.equal(await holdCount(prop.id),1);
  assert.equal((await post(event("evt_other_account","checkout.session.completed","acct_other"))).status,500);
  assert.equal(retrieved,0);assert.equal(await count(),0);
  const abandoned=await fixture(99);
  const original=await bindSession(db,canonicalManualPaymentPorts,abandoned.row.id,"cs_expired_"+abandoned.row.id);
  const expired={...paid(original),status:"expired" as const,paymentStatus:"unpaid" as const,paymentIntentId:null,paymentIntentStatus:null,amountReceived:null};
  assert.equal((await applyPaymentEvidence(db,canonicalManualPaymentPorts,original.id,expired)).action,"RELEASE_ATOMICALLY");
  assert.equal(await holdCount(abandoned.prop.id),0);
  const replacement=await startPaymentRequest(db,canonicalManualPaymentPorts,{organizationId:original.organizationId,propertyId:original.propertyId,
    clientRequestId:"replacement-99",checkIn:original.checkIn,checkOut:original.checkOut,amountCents:original.amountCents,currency:original.currency,
    quote:original.quote as any});
  const replaced=await bindSession(db,canonicalManualPaymentPorts,replacement.id,"cs_replacement_"+replacement.id);
  await applyPaymentEvidence(db,canonicalManualPaymentPorts,replaced.id,paid(replaced));
  const before=await prisma.reservation.findFirstOrThrow({where:{propertyId:original.propertyId}});
  const copy={...event("evt_recovered_unbound","checkout.session.completed",original.accountId),data:{object:{
    ...session(),id:"cs_recovered_"+original.id,recovered_from:original.sessionId,client_reference_id:original.id,
    metadata:{flow:"manual_reservation_payment",requestId:original.id,organizationId:original.organizationId,propertyId:original.propertyId},
    currency:original.currency,amount_total:original.amountCents,status:"complete",payment_status:"paid",payment_intent:"pi_unexpected_recovered"
  } as Stripe.Checkout.Session}};
  const rejected=await post(copy);assert.equal(rejected.status,500,rejected.body);
  assert.equal(retrieved,0,"An unbound copy must never be used to finalize the original");
  const recorded=await prisma.stripeEventLog.findUniqueOrThrow({where:{stripeId:copy.id}});
  assert.equal(recorded.processedAt,null);assert.match(recorded.error??"",/UNBOUND_MANUAL_PAYMENT_EVENT/);
  assert.equal(await prisma.reservation.count({where:{propertyId:original.propertyId}}),1);
  assert.deepEqual(await prisma.reservation.findUniqueOrThrow({where:{id:before.id}}),before);
  assert.equal(await prisma.accessGrant.count({where:{reservation:{propertyId:original.propertyId}}}),1);
  assert.equal(await prisma.guestJourney.count({where:{reservation:{propertyId:original.propertyId}}}),1);
  assert.equal(await holdCount(abandoned.prop.id),0);
  assert.equal(await prisma.cleaningWork.count({where:{propertyId:original.propertyId}}),0);
  assert.equal((await prisma.$queryRawUnsafe<{count:bigint}[]>('SELECT count(*) AS count FROM "ManualReservationPaymentActivation" WHERE "requestId"=$1',original.id))[0].count,0n);
  assert.equal((await prisma.$queryRawUnsafe<{state:string}[]>('SELECT "state" FROM "ManualReservationPaymentRequest" WHERE "id"=$1',original.id))[0].state,"CLOSED_UNPAID");
  const pending=event("evt_pending","checkout.session.completed");
  const first=await post(pending);assert.equal(first.status,200,first.body);
  assert.equal(await count(),0);assert.equal(await holdCount(prop.id),1);
  assert.ok((await prisma.stripeEventLog.findUniqueOrThrow({where:{stripeId:pending.id}})).processedAt);
  assert.equal(mail.length,0,"Pending payment cannot trigger guest confirmation");
  paymentStatus="paid";piStatus="succeeded";received=r.amountCents;
  total=r.amountCents+1;
  const wrong=await post(event("evt_wrong_amount","checkout.session.async_payment_succeeded"));
  assert.equal(wrong.status,500,wrong.body);assert.equal(await count(),0);assert.equal(await holdCount(prop.id),1);
  total=r.amountCents;
  const paidEvent=event("evt_paid","checkout.session.async_payment_succeeded");
  const succeeded=await post(paidEvent);assert.equal(succeeded.status,200,succeeded.body);
  assert.equal(await count(),1);assert.equal(await holdCount(prop.id),0);
  assert.equal((await activationJob(r.id)).state,"DONE");
  const booking=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});
  assert.equal(booking.guestEmail,guestEmail);assert.equal(booking.guestName,"Fixture guest");assert.equal(booking.preferredLanguage,"es");
  assert.ok(booking.guestToken);assert.equal(mail.length,1);
  assert.deepEqual([mail[0].to].flat(),[guestEmail]);
  assert.match(mail[0].subject,/Registro seguro requerido/);
  assert.ok(mail[0].html.includes("/guest/verify/"+encodeURIComponent(booking.guestToken!)));
  assert.ok(!JSON.stringify(mail[0]).includes(payerEmail));
  const logged=await prisma.messageLog.findMany({where:{reservationId:booking.id,communicationType:"MANUAL_RESERVATION_GUEST_CONFIRMATION"}});
  assert.equal(logged.length,1);assert.equal(logged[0].to,guestEmail);assert.equal(logged[0].providerMessageId,"fixture-manual-guest-confirmation");
  assert.equal(await prisma.messageLog.count({where:{to:payerEmail}}),0);
  const replay=await post(paidEvent);assert.equal(replay.status,200);assert.equal(JSON.parse(replay.body).duplicate,true);
  const another=await post(event("evt_paid_again","checkout.session.completed"));assert.equal(another.status,200,another.body);
  assert.equal(await count(),1);
  assert.equal(await prisma.accessGrant.count({where:{reservation:{propertyId:prop.id}}}),1);
  assert.equal(await prisma.guestJourney.count({where:{reservation:{propertyId:prop.id}}}),1);
  assert.equal((await activationJob(r.id)).state,"DONE");
  assert.equal(mail.length,1,"No duplicate confirmation after repeated provider events");
  assert.equal(await prisma.messageLog.count({where:{to:payerEmail}}),0);
 }finally{
  globalThis.fetch=originalFetch;
  stripeSdk.checkout.sessions.retrieve=priorSession;stripeSdk.paymentIntents.retrieve=priorPi;
  if(oldIssue===undefined)delete process.env.MANUAL_STRIPE_PAYMENT_ENABLED;else process.env.MANUAL_STRIPE_PAYMENT_ENABLED=oldIssue;
  if(oldManage===undefined)delete process.env.MANUAL_STRIPE_PAYMENT_RECOVERY_ENABLED;else process.env.MANUAL_STRIPE_PAYMENT_RECOVERY_ENABLED=oldManage;
  await new Promise<void>(resolve=>server.close(()=>resolve()));
 }
});
import {reconcilePendingManualPayments} from "../src/services/manual-reservation-payment.stripe";
test("missed paid or expired webhook reconciles exact connected account; no repeated status calls inside five minutes",async()=>{
 const {row:paidRow,prop:paidProp}=await fixture(19);
 const {row:expiredRow,prop:expiredProp}=await fixture(20);
 const {row:unknownRow,prop:unknownProp}=await fixture(21);
 const {row:processingRow,prop:processingProp}=await fixture(22);
 const rows=[paidRow,expiredRow,unknownRow,processingRow];
 // Prior unrelated fixtures are not due for this isolated cycle.
 await prisma.$executeRawUnsafe(`UPDATE "ManualReservationPaymentRequest" SET "lastPaymentCheckedAt"=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC') WHERE "sessionId" IS NOT NULL`);
 for(const r of rows)await bindSession(db,canonicalManualPaymentPorts,r.id,"cs_recovery_"+r.id);
 const map=new Map(rows.map(r=>["cs_recovery_"+r.id,r]));
 let fetches=0;
 const metadata=(r:StoredRequest)=>({flow:"manual_reservation_payment",requestId:r.id,organizationId:r.organizationId,propertyId:r.propertyId});
 const mock:StripePort={checkout:{sessions:{async create(){throw Error("MUST_NOT_CREATE")},async retrieve(id,_p,o){
    const r=map.get(id)!;assert.equal(o.stripeAccount,r.accountId);fetches++;
    if(r.id===unknownRow.id)throw Error("NETWORK_UNKNOWN");
    return {id,livemode:false,mode:"payment",client_reference_id:r.id,metadata:metadata(r),currency:r.currency,amount_total:r.amountCents,
       status:r.id===expiredRow.id?"expired":"complete",payment_status:r.id===paidRow.id?"paid":"unpaid",
       payment_intent:r.id===expiredRow.id?null:"pi_recovery_"+r.id} as Stripe.Checkout.Session;
 }}},paymentIntents:{async retrieve(id,_p,o){
   const r=rows.find(x=>"pi_recovery_"+x.id===id)!;assert.equal(o.stripeAccount,r.accountId);
   return {id,livemode:false,amount:r.amountCents,currency:r.currency,metadata:metadata(r),
      status:r.id===paidRow.id?"succeeded":"processing",amount_received:r.id===paidRow.id?r.amountCents:0} as Stripe.PaymentIntent;
 }}};
 const now=new Date(),input={db,ports:canonicalManualPaymentPorts,stripe:mock,live:false,now,limit:10};
 const result=await reconcilePendingManualPayments(input);
 assert.deepEqual(result,{checked:4,confirmed:1,closed:1,waiting:1,reviews:0,failed:1,unissuedClosed:0});
 assert.equal(await holdCount(paidProp.id),0);assert.equal(await holdCount(expiredProp.id),0);
 assert.equal(await holdCount(unknownProp.id),1);assert.equal(await holdCount(processingProp.id),1);
 assert.equal(await prisma.reservation.count({where:{propertyId:paidProp.id,paymentState:"PAID"}}),1);
 assert.equal(await prisma.reservation.count({where:{propertyId:expiredProp.id}}),0);
 const again=await reconcilePendingManualPayments(input);assert.equal(again.checked,0);assert.equal(fetches,4);
});
import {cancelManualReservationByHost} from "../src/services/manual-reservation-cancellation.service";
import {previewManualReservationDateChangeByHost,changeManualReservationDatesByHost} from "../src/services/manual-reservation-date-change.service";
test("old manual cancel and date-change paths cannot silently alter Stripe-collected reservations",async()=>{
 const {request,prop}=await confirmedFixture(23);
 const b=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});
 assert.equal((b.externalRaw as Record<string,unknown>).createdFrom,"MANUAL_STRIPE_LINK");
 const input={organizationId:request.organizationId,reservationId:b.id};
 await assert.rejects(cancelManualReservationByHost({...input,reason:"fixture",requestedByUserId:"fixture-admin"}),(e:any)=>e.code==="MANUAL_STRIPE_PAYMENT_CANCELLATION_REQUIRED");
 await assert.rejects(previewManualReservationDateChangeByHost({...input,requestedByRole:"MEMBER",checkInDate:"2027-03-01",checkOutDate:"2027-03-05"}),(e:any)=>e.code==="ORG_ADMIN_REQUIRED");
 const unchanged=await prisma.reservation.findUniqueOrThrow({where:{id:b.id}});
 assert.equal(unchanged.status,"ACTIVE");assert.equal(unchanged.paymentState,"PAID");assert.equal(unchanged.checkIn.toISOString(),b.checkIn.toISOString());
 assert.equal(Number(unchanged.amountCollected),438);
});
test("same frozen property cancellation rules rendered in Spanish and English; don't silently truncate",async()=>{
 const {row,prop}=await fixture(24);
 const snapshot=await buildCancellationPolicySnapshot(prop.id);
 const en=manualPaymentTerms(snapshot,"en",row.checkIn),es=manualPaymentTerms(snapshot,"es",row.checkIn);
 assert.match(en,/By paying, you accept/);assert.match(es,/Al pagar, aceptas/);
 assert.ok(en.length<=1200&&es.length<=1200);
 const excess={...snapshot,refundRules:Array.from({length:40},(_,i)=>({minHoursBeforeCheckIn:i*24,refundPercent:i%2?100:50,label:"fixture"}))};
 assert.throws(()=>manualPaymentTerms(excess,"es",row.checkIn),/PAYMENT_TERMS_TOO_LONG/);
});
import {verifiedManualStripeLinkReservation} from "../src/services/manual-reservation-payment-origin";
test("payment capability requires exact persisted receipt; remains MANUAL, wrong tenant or arbitrary Checkout ID cannot qualify",async()=>{
 const {request,prop}=await confirmedFixture(25);
 const b=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});
 assert.equal(b.source,"MANUAL");
 assert.ok(await verifiedManualStripeLinkReservation(prisma,b,request.organizationId));
 assert.equal(await verifiedManualStripeLinkReservation(prisma,b,"other"),false);
 assert.equal(await verifiedManualStripeLinkReservation(prisma,{...b,stripeConnectedAccountId:"acct_other"},request.organizationId),false);
 assert.equal(await verifiedManualStripeLinkReservation(prisma,{...b,stripePaymentIntentId:"pi_other"},request.organizationId),false);
 assert.equal(await verifiedManualStripeLinkReservation(prisma,{...b,externalRaw:{}},request.organizationId),false);
 assert.equal(await verifiedManualStripeLinkReservation(prisma,{...b,source:"AIRBNB"},request.organizationId),false);
 assert.equal(await verifiedManualStripeLinkReservation(prisma,{...b,source:"DIRECT_BOOKING"},request.organizationId),false);
});
import {prepareManualStripeCancellation,processManualStripeCancellationRefund} from "../src/services/manual-reservation-payment-refund";
test("refund intent reuses frozen policy calculation; pending is not refunded, same provider ID resolves exactly once",async()=>{
 const {request,prop}=await confirmedFixture(26);
 const booking=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});
 const input={organizationId:request.organizationId,reservationId:booking.id,actor:"HOST" as const,now:new Date("2027-01-01")};
 const prepared=await prepareManualStripeCancellation(prisma,input);assert.equal(prepared.kind,"REFUND");
 if(prepared.kind!=="REFUND")throw Error("MISSING_REFUND");
 assert.equal(prepared.refund.amountCents,43800);
 let calls=0,status="pending";
 const mockRefund=()=>({id:"re_fixture_"+request.id,amount:43800,currency:"usd",payment_intent:booking.stripePaymentIntentId,
   metadata:{flow:"manual_reservation_payment_refund",requestId:request.id,reservationId:booking.id},status} as Stripe.Refund);
 const stripe={refunds:{
  async create(p:Stripe.RefundCreateParams,o?:Stripe.RequestOptions){calls++;assert.equal(o?.stripeAccount,request.accountId);assert.equal(p.amount,43800);assert.equal(p.refund_application_fee,false);return mockRefund();},
  async retrieve(id:string,_p:Stripe.RefundRetrieveParams,o:Stripe.RequestOptions){assert.equal(o.stripeAccount,request.accountId);assert.equal(id,mockRefund().id);return mockRefund();}
 }};
 await Promise.all(Array.from({length:5},()=>processManualStripeCancellationRefund(prisma,stripe,request.id)));
 assert.equal(calls,1);
 assert.equal((await processManualStripeCancellationRefund(prisma,stripe,request.id)).state,"PENDING");
 assert.equal((await prisma.reservation.findUniqueOrThrow({where:{id:booking.id}})).paymentState,"PAID");
 status="succeeded";
 assert.equal((await processManualStripeCancellationRefund(prisma,stripe,request.id)).state,"SUCCEEDED");
 assert.equal((await processManualStripeCancellationRefund(prisma,stripe,request.id)).state,"SUCCEEDED");assert.equal(calls,1);
 // This only tests provider evidence; reservation cancellation/refund commit is a separate integration.
});
test("lost refund response cannot trigger another refund; provider failure stays distinct",async()=>{
 const {request,prop}=await confirmedFixture(27);
 const booking=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});
 await prepareManualStripeCancellation(prisma,{organizationId:request.organizationId,reservationId:booking.id,actor:"HOST",now:new Date("2027-01-01")});
 let calls=0;
 const stripe={refunds:{async create(){calls++;throw Error("LOST_RESPONSE")},async retrieve(){throw Error("MUST_NOT_RETRIEVE_UNKNOWN_ID")}}};
 assert.equal((await processManualStripeCancellationRefund(prisma,stripe,request.id)).state,"REVIEW");
 assert.equal((await processManualStripeCancellationRefund(prisma,stripe,request.id)).state,"REVIEW");assert.equal(calls,1);
 assert.equal((await prisma.reservation.findUniqueOrThrow({where:{id:booking.id}})).paymentState,"PAID");
});
test("guest cancellation evaluates the original strict rules even after host changes policy; failed refund does not imply funds returned",async()=>{
 const {request,prop}=await confirmedFixture(28,true);
 const booking=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});
 // Existing frozen contract is 30+ days 100%, 14–30 days 50%; subsequent edits cannot change it.
 await prisma.propertyCancellationPolicy.updateMany({where:{propertyId:prop.id},data:{type:"NON_REFUNDABLE"}});
 const prepared=await prepareManualStripeCancellation(prisma,{organizationId:request.organizationId,reservationId:booking.id,actor:"GUEST",now:new Date("2027-01-25T20:00:00Z")});
 assert.equal(prepared.kind,"REFUND");
 if(prepared.kind!=="REFUND")throw Error("MISSING_REFUND");
 assert.equal(prepared.refund.amountCents,21900);
 let calls=0;
 const stripe={refunds:{async create(p:Stripe.RefundCreateParams,o?:Stripe.RequestOptions){
  calls++;assert.equal(p.amount,21900);assert.equal(o?.stripeAccount,request.accountId);
  return {id:"re_failed_"+request.id,status:"failed",amount:21900,currency:"usd",payment_intent:booking.stripePaymentIntentId,metadata:p.metadata} as Stripe.Refund;
 },async retrieve(){throw Error("TERMINAL_NO_REPLAY")}}};
 assert.equal((await processManualStripeCancellationRefund(prisma,stripe,request.id)).state,"FAILED");
 assert.equal((await processManualStripeCancellationRefund(prisma,stripe,request.id)).state,"FAILED");assert.equal(calls,1);
 assert.equal((await prisma.reservation.findUniqueOrThrow({where:{id:booking.id}})).paymentState,"PAID");
});
import {reconcileManualStripeRefundFinancialState} from "../src/services/manual-reservation-payment-refund";
test("paid host cancellation commits booking and refund intent together, pending funds stay paid until exact refund success",async()=>{
 const {request,prop}=await confirmedFixture(29);
 const booking=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});
 const input={organizationId:request.organizationId,reservationId:booking.id,actor:"HOST" as const,now:new Date("2027-01-01"),commit:{reason:"Fixture",requestedByUserId:"fixture-admin"}};
 const prepared=await prepareManualStripeCancellation(prisma,input);assert.equal(prepared.kind,"REFUND");
 let b=await prisma.reservation.findUniqueOrThrow({where:{id:booking.id}});
 assert.equal(b.status,"CANCELLED");assert.equal(b.paymentState,"PAID");assert.equal(b.cancellationRefundAmount,null);
 const repeat=await prepareManualStripeCancellation(prisma,input);assert.equal(repeat.kind,"ALREADY_CANCELLED");
 let status="pending",calls=0;
 const result=()=>({id:"re_committed_"+request.id,status,amount:43800,currency:"usd",payment_intent:booking.stripePaymentIntentId,
  metadata:{flow:"manual_reservation_payment_refund",requestId:request.id,reservationId:booking.id}} as Stripe.Refund);
 const stripe={refunds:{async create(){calls++;return result()},async retrieve(){return result()}}};
 assert.equal((await processManualStripeCancellationRefund(prisma,stripe,request.id)).state,"PENDING");
 assert.equal(await reconcileManualStripeRefundFinancialState(prisma,request.id),false);
 b=await prisma.reservation.findUniqueOrThrow({where:{id:booking.id}});assert.equal(b.paymentState,"PAID");
 status="succeeded";assert.equal((await processManualStripeCancellationRefund(prisma,stripe,request.id)).state,"SUCCEEDED");
 assert.equal(await reconcileManualStripeRefundFinancialState(prisma,request.id),true);
 assert.equal(await reconcileManualStripeRefundFinancialState(prisma,request.id),false);
 b=await prisma.reservation.findUniqueOrThrow({where:{id:booking.id}});
 assert.equal(b.status,"CANCELLED");assert.equal(b.paymentState,"REFUNDED");assert.equal(Number(b.cancellationRefundAmount),438);
 assert.equal(Number(b.cancellationRefundPercent),100);assert.equal(calls,1);
});
import {cancelPaidManualReservationByHost} from "../src/services/manual-reservation-payment-cancellation-runtime";
import {getManualStripeCancellationStatus,reconcileCommittedManualCancellationRefunds,runManualStripeCancellationOperations} from "../src/services/manual-reservation-payment-refund";
test("host cancellation runtime reuses operational finalizer, reports pending, worker later reconciles successful refund",async()=>{
 const {request,prop}=await confirmedFixture(30);
 const booking=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});
 // Make prior test fixture refunds ineligible for this isolated worker check.
 await prisma.$executeRawUnsafe(`UPDATE "ManualReservationPaymentRefund" SET "state"='FAILED' WHERE "requestId"<>$1 AND "state"='PENDING'`,request.id);
 let status="pending",calls=0;
 const metadata={flow:"manual_reservation_payment_refund",requestId:request.id,reservationId:booking.id};
 const response=()=>({id:"re_runtime_"+request.id,status,amount:43800,currency:"usd",payment_intent:booking.stripePaymentIntentId,metadata} as Stripe.Refund);
 const stripe={refunds:{async create(p:Stripe.RefundCreateParams,o?:Stripe.RequestOptions){calls++;assert.equal(o?.stripeAccount,request.accountId);return response()},
   async retrieve(id:string,_p:Stripe.RefundRetrieveParams,o:Stripe.RequestOptions){assert.equal(id,response().id);assert.equal(o.stripeAccount,request.accountId);return response()}}};
 const input={prisma,stripe,organizationId:request.organizationId,reservationId:booking.id,reason:"Fixture",requestedByUserId:"fixture-admin",now:new Date("2027-01-01")};
 await assert.rejects(cancelPaidManualReservationByHost({...input,organizationId:"wrong"}),/MANUAL_STRIPE_PAYMENT_NOT_VERIFIED/);
 const result=await cancelPaidManualReservationByHost(input);
 assert.equal(result.reservation.status,"CANCELLED");assert.equal(result.reservation.paymentState,"PAID");assert.equal(result.refund.state,"PENDING");
 assert.equal((await getManualStripeCancellationStatus(prisma,booking.id,request.organizationId))?.refundState,"PENDING");
 assert.equal(await getManualStripeCancellationStatus(prisma,booking.id,"wrong"),null);
 const repeated=await cancelPaidManualReservationByHost(input);assert.equal(repeated.alreadyCancelled,true);assert.equal(calls,1);
 status="succeeded";
 const cycle=await reconcileCommittedManualCancellationRefunds(prisma,stripe);
 assert.equal(cycle.updated,1);assert.equal(calls,1);
 assert.equal((await prisma.reservation.findUniqueOrThrow({where:{id:booking.id}})).paymentState,"REFUNDED");
 assert.equal((await getManualStripeCancellationStatus(prisma,booking.id,request.organizationId))?.refundState,"SUCCEEDED");
});
import {cancelReservationFromGuestPortal,getGuestCancellationPreview} from "../src/services/guest-cancellation.service";
test("guest portal cancellation uses verified manual payment, displays pending separately, then confirmed refund after recovery",async()=>{
 const {request,prop}=await confirmedFixture(31,true);
 const b=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});
 assert.ok(b.guestToken);
 const metadata={flow:"manual_reservation_payment_refund",requestId:request.id,reservationId:b.id};
 let status="pending",calls=0;
 const create=stripeSdk.refunds.create,retrieve=stripeSdk.refunds.retrieve;
 const response=()=>({id:"re_guest_"+request.id,status,amount:43800,currency:"usd",payment_intent:b.stripePaymentIntentId,metadata} as Stripe.Refund);
 stripeSdk.refunds.create=(async(p:Stripe.RefundCreateParams,o:Stripe.RequestOptions)=>{calls++;assert.equal(p.amount,43800);assert.equal(o.stripeAccount,request.accountId);return response()}) as typeof create;
 stripeSdk.refunds.retrieve=(async(id:string,_p:unknown,o:Stripe.RequestOptions)=>{assert.equal(id,response().id);assert.equal(o.stripeAccount,request.accountId);return response()}) as typeof retrieve;
 try{
   const initial=await getGuestCancellationPreview({guestToken:b.guestToken!});
   assert.equal(initial.reservation?.status,"ACTIVE");
   const result=await cancelReservationFromGuestPortal({guestToken:b.guestToken!,reason:"Fixture guest cancellation"});
   assert.equal(result.reservation.status,"CANCELLED");assert.equal(result.reservation.paymentState,"PAID");assert.equal(result.refundExecution,"REFUND_PENDING_STRIPE");
   const repeat=await cancelReservationFromGuestPortal({guestToken:b.guestToken!,reason:"Fixture guest cancellation"});
   assert.equal(repeat.refundExecution,"REFUND_PENDING_STRIPE");assert.equal(calls,1);
   status="succeeded";await reconcileCommittedManualCancellationRefunds(prisma,stripeSdk);
   const preview=await getGuestCancellationPreview({guestToken:b.guestToken!});
   assert.equal(preview.reservation?.paymentState,"REFUNDED");assert.equal(preview.refundExecution,"FULL_REFUND_EXECUTED");assert.equal(calls,1);
 }finally{stripeSdk.refunds.create=create;stripeSdk.refunds.retrieve=retrieve;}
});
test("authenticated host dispatch selects only paid manual origin and enforces admin role",async()=>{
 const {request,prop}=await confirmedFixture(32);
 const b=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});
 const input={organizationId:request.organizationId,reservationId:b.id,reason:"Fixture",requestedByUserId:"fixture-admin"};
 await assert.rejects(cancelManualReservationByHost({...input,requestedByRole:"MEMBER"}),(e:any)=>e.code==="ADMIN_REQUIRED");
 assert.equal((await prisma.reservation.findUniqueOrThrow({where:{id:b.id}})).status,"ACTIVE");
 const original=stripeSdk.refunds.create;
 stripeSdk.refunds.create=(async(p:Stripe.RefundCreateParams,o:Stripe.RequestOptions)=>{assert.equal(o.stripeAccount,request.accountId);return {id:"re_dispatch_"+request.id,status:"succeeded",amount:43800,currency:"usd",payment_intent:b.stripePaymentIntentId,metadata:p.metadata}}) as typeof original;
 try{
  const result=await cancelManualReservationByHost({...input,requestedByRole:"ORG_ADMIN"});
  assert.equal(result.reservation.status,"CANCELLED");assert.equal(result.reservation.paymentState,"REFUNDED");
 }finally{stripeSdk.refunds.create=original;}
});
import {recoverPendingManualStripeCancellationOperations} from "../src/services/manual-reservation-payment-cancellation-runtime";
test("host approval-required guest request does not cancel or refund; explicit host decision commits and unclaimed operations recover once",async()=>{
 const {request,prop}=await confirmedFixture(33,true,false);
 const b=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});
 const guest=await prepareManualStripeCancellation(prisma,{organizationId:request.organizationId,reservationId:b.id,actor:"GUEST",now:new Date("2027-01-01"),commit:{reason:"Fixture request"}});
 assert.equal(guest.kind,"APPROVAL_REQUIRED");assert.equal((await prisma.reservation.findUniqueOrThrow({where:{id:b.id}})).status,"ACTIVE");
 assert.equal((await getManualStripeCancellationStatus(prisma,b.id,request.organizationId))?.disposition,"APPROVAL_REQUIRED");
 const host=await prepareManualStripeCancellation(prisma,{organizationId:request.organizationId,reservationId:b.id,actor:"HOST",now:new Date("2027-01-01"),commit:{reason:"Fixture approved",requestedByUserId:"fixture-admin"}});
 assert.equal(host.kind,"REFUND");assert.equal((await prisma.reservation.findUniqueOrThrow({where:{id:b.id}})).status,"CANCELLED");
 // Exclude prior fixture operations deliberately left pending.
 await prisma.$executeRawUnsafe(`UPDATE "ManualReservationPaymentCancellation" SET "operationsState"='REVIEW' WHERE "requestId"<>$1 AND "operationsState"='PENDING'`,request.id);
 const result=await recoverPendingManualStripeCancellationOperations(prisma);
 assert.equal(result.done,1);assert.equal((await getManualStripeCancellationStatus(prisma,b.id,request.organizationId))?.operationsState,"DONE");
 assert.equal((await recoverPendingManualStripeCancellationOperations(prisma)).checked,0);
});

import {checkPropertyAvailability} from "../src/services/availability.service";
import {persistChannexAriReservationIntent} from "../src/pms/outbound/channex-ari-reservation-producer.service";
test("paid manual same-price host change preserves original payment and rules; changed price blocks before mutation",async()=>{
 const {request,prop}=await confirmedFixture(40,true);
 const b=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});
 let proposed=438,reconciled=0;
 const deps={prisma,now:()=>new Date("2027-01-02"),calculatePricing:async()=>({totalAmount:proposed,nights:4,currency:"usd",nightlySubtotal:400,cleaningFee:30,taxesTotal:8}) as any,
  reconcile:async(id:string)=>{assert.equal(id,b.id);reconciled++;return {} as any;},persistChannexIntent:persistChannexAriReservationIntent,checkAvailability:checkPropertyAvailability};
 const input={organizationId:request.organizationId,reservationId:b.id,requestedByRole:"ORG_ADMIN",requestedByUserId:"fixture-admin",checkInDate:"2027-03-01",checkOutDate:"2027-03-05"};
 const preview=(await previewManualReservationDateChangeByHost(input,deps)).preview;
 assert.equal(preview.paymentAction,"NO_PAYMENT_REQUIRED");assert.equal(preview.paymentHandledOutsidePinGo,false);
 for(const amount of [500,350]){
  proposed=amount;const different=(await previewManualReservationDateChangeByHost(input,deps)).preview;
  assert.equal(different.paymentAction,"PRICE_CHANGE_REVIEW_REQUIRED");
  await assert.rejects(changeManualReservationDatesByHost({...input,expectedReservationUpdatedAt:different.reservationUpdatedAt,expectedProposedTotalAmount:amount},deps),/price changed/i);
 }
 const unchanged=await prisma.reservation.findUniqueOrThrow({where:{id:b.id}});
 assert.equal(unchanged.checkIn.toISOString(),b.checkIn.toISOString());assert.equal(reconciled,0);
 proposed=438;
 await changeManualReservationDatesByHost({...input,expectedReservationUpdatedAt:preview.reservationUpdatedAt,expectedProposedTotalAmount:438},deps);
 const changed=await prisma.reservation.findUniqueOrThrow({where:{id:b.id}});
 assert.equal(changed.checkIn.toISOString(),"2027-03-01T20:00:00.000Z");assert.equal(changed.checkOut.toISOString(),"2027-03-05T15:00:00.000Z");
 assert.equal(changed.source,"MANUAL");assert.equal(changed.paymentState,"PAID");assert.equal(Number(changed.amountCollected),438);
 assert.equal(changed.stripePaymentIntentId,b.stripePaymentIntentId);assert.equal(changed.stripeCheckoutSessionId,b.stripeCheckoutSessionId);
 assert.deepEqual(changed.cancellationPolicySnapshot,b.cancellationPolicySnapshot);
 assert.equal(reconciled,1);
 await assert.rejects(changeManualReservationDatesByHost({...input,expectedReservationUpdatedAt:preview.reservationUpdatedAt,expectedProposedTotalAmount:438},deps),/changed after the preview/i);
 const cancellation=await prepareManualStripeCancellation(prisma,{organizationId:request.organizationId,reservationId:b.id,actor:"HOST",now:new Date("2027-01-02")});
 assert.equal(cancellation.kind,"REFUND");assert.equal(cancellation.refund?.amountCents,43800);assert.equal(reconciled,1);
});

import {readVerifiedManualPaymentBalance,planManualPaymentRefund} from "../src/services/manual-reservation-payment-balance";
import {processManualPaidDateChangeActivation} from "../src/services/manual-reservation-payment.activation";
import {startPaidManualDateIncreaseByHost} from "../src/services/manual-reservation-date-change.service";
test("additional payment uses same owned hold and original booking; processing cannot change dates, verified payment updates once",async()=>{
 const {request,prop}=await confirmedFixture(41);
 await processManualPaidActivation(prisma,{async finishCore(){},async confirmGuest(){return "NO_EMAIL";},async dispatchCleaning(){return "NO_PENDING";},async audit(){}},request.id);
 const b=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});
 const deps={prisma,now:()=>new Date(),calculatePricing:async()=>({totalAmount:538,nights:5,currency:"usd",nightlySubtotal:500,cleaningFee:30,taxesTotal:8}) as any,
  reconcile:async()=>{throw Error("NO_EXTERNAL_EFFECTS_IN_TEST")},persistChannexIntent:persistChannexAriReservationIntent,checkAvailability:checkPropertyAvailability};
 const input={organizationId:request.organizationId,reservationId:b.id,requestedByRole:"ORG_ADMIN",checkInDate:"2027-02-14",checkOutDate:"2027-02-19",
  expectedReservationUpdatedAt:b.updatedAt.toISOString(),expectedProposedTotalAmount:538,clientRequestId:"date-increase-41"};
 const change=await startPaidManualDateIncreaseByHost(input,canonicalManualPaymentPorts,deps);
 assert.equal(change.targetReservationId,b.id);assert.equal(change.amountCents,10000);
 assert.equal((await startPaidManualDateIncreaseByHost(input,canonicalManualPaymentPorts,deps)).id,change.id);
 await assert.rejects(startPaidManualDateIncreaseByHost({...input,requestedByRole:"MEMBER"},canonicalManualPaymentPorts,deps),/PROPERTY_NOT_AUTHORIZED/);
 await assert.rejects(prepareManualStripeCancellation(prisma,{organizationId:request.organizationId,reservationId:b.id,actor:"HOST",now:new Date()}),/ACTIVE_RESERVATION_MODIFICATION_EXISTS/);
 assert.equal(await prisma.propertyBlockedDate.count({where:{propertyId:prop.id}}),1);
 let mockSession:Stripe.Checkout.Session|undefined,providerCreates=0;
 const stripe:StripePort={checkout:{sessions:{
   async create(params,opts){providerCreates++;assert.equal(opts.stripeAccount,request.accountId);assert.equal(params.after_expiration,undefined,"Date increase must not enable abandoned-cart recovery");assert.equal(params.line_items?.[0].price_data?.unit_amount,10000);
    assert.equal(params.payment_intent_data?.application_fee_amount,undefined);assert.match(params.custom_text?.submit?.message??"",/Pago adicional/);
    mockSession={id:"cs_"+change.id,livemode:false,mode:"payment",status:"open",payment_status:"unpaid",amount_total:10000,currency:"usd",client_reference_id:change.id,
     metadata:params.metadata,custom_text:params.custom_text,expires_at:params.expires_at,url:"https://checkout.stripe.com/c/pay/fixture-date"} as Stripe.Checkout.Session;return mockSession;},
   async retrieve(){return mockSession!;}
 }},paymentIntents:{async retrieve(){throw Error("PROVIDER_PAYMENT_NOT_CREATED_IN_FIXTURE");}}};
 const linkInput={db,ports:canonicalManualPaymentPorts,stripe,requestId:change.id,organizationId:request.organizationId,live:false,appOrigin:"https://app.pin-ngo.com/",now:new Date()};
 assert.equal((await getPaymentLink(linkInput)).kind,"LINK");
 assert.equal((await getPaymentLink(linkInput)).kind,"LINK");assert.equal(providerCreates,1);
 const [s]=await prisma.$queryRawUnsafe<StoredRequest[]>('SELECT * FROM "ManualReservationPaymentRequest" WHERE "id"=$1',change.id);
 const evidence=paid(s),unpaid={...evidence,paymentStatus:"unpaid" as const,paymentIntentStatus:"processing" as const,amountReceived:0};
 assert.equal((await applyPaymentEvidence(db,canonicalManualPaymentPorts,s.id,unpaid)).action,"WAIT");
 assert.equal((await prisma.reservation.findUniqueOrThrow({where:{id:b.id}})).checkOut.toISOString(),b.checkOut.toISOString());
 assert.equal((await prisma.reservation.findUniqueOrThrow({where:{id:b.id}})).amountCollected.toString(),"438");
 const results=await Promise.all(Array.from({length:4},()=>applyPaymentEvidence(db,canonicalManualPaymentPorts,s.id,evidence)));
 assert.equal(results.filter(x=>x.action==="FINALIZE_ATOMICALLY").length,1);
 const changed=await prisma.reservation.findUniqueOrThrow({where:{id:b.id}});
 assert.equal(changed.checkOut.toISOString(),"2027-02-19T15:00:00.000Z");
 assert.equal(Number(changed.totalAmount),538);assert.equal(Number(changed.amountCollected),538);
 assert.equal(changed.stripePaymentIntentId,b.stripePaymentIntentId);assert.equal(changed.stripeCheckoutSessionId,b.stripeCheckoutSessionId);
 assert.deepEqual(changed.cancellationPolicySnapshot,b.cancellationPolicySnapshot);
 assert.equal(await prisma.reservation.count({where:{propertyId:prop.id}}),1);
 assert.equal(await prisma.propertyBlockedDate.count({where:{propertyId:prop.id}}),0);
 const [receipt]=await prisma.$queryRawUnsafe<StoredRequest[]>('SELECT * FROM "ManualReservationPaymentRequest" WHERE "id"=$1',s.id);
 assert.equal(receipt.state,"CONFIRMED");assert.equal(receipt.acceptedPaymentIntentId,evidence.paymentIntentId);assert.equal(receipt.reservationId,null);
 const jobs=await prisma.$queryRawUnsafe<{state:string}[]>('SELECT "state" FROM "ManualReservationDateChangeActivation" WHERE "requestId"=$1',s.id);
 assert.equal(jobs[0].state,"PENDING");
 let reconciles=0;
 const runs=await Promise.all(Array.from({length:5},()=>processManualPaidDateChangeActivation(prisma,s.id,async(id)=>{assert.equal(id,b.id);reconciles++;})));
 assert.equal(runs.filter(r=>r.status==="DONE").length,1);assert.equal(reconciles,1);
 const paymentReads:string[]=[];
 const balanceStripe={paymentIntents:{async retrieve(id:string,_p:Stripe.PaymentIntentRetrieveParams,o:Stripe.RequestOptions){
  assert.equal(o.stripeAccount,request.accountId);paymentReads.push(id);
  const receiptId=id===b.stripePaymentIntentId?request.id:s.id,amount=id===b.stripePaymentIntentId?43800:10000;
  return {id,livemode:false,currency:"usd",status:"succeeded",amount,amount_received:amount,
   metadata:{flow:"manual_reservation_payment",requestId:receiptId,organizationId:request.organizationId,propertyId:prop.id},
   latest_charge:{id:"ch_"+id,livemode:false,payment_intent:id,currency:"usd",amount,amount_refunded:0,paid:true,captured:true,disputed:false,status:"succeeded"}} as Stripe.PaymentIntent;
 }},refunds:{async list(){return {object:"list",url:"/v1/refunds",has_more:false,data:[]} as Stripe.ApiList<Stripe.Refund>;}}};
 const balance=await readVerifiedManualPaymentBalance(prisma,balanceStripe,{organizationId:request.organizationId,reservationId:b.id,live:false});
 assert.equal(balance.availableCents,53800);assert.equal(paymentReads.length,2);
 assert.deepEqual(planManualPaymentRefund(balance,53800),[{paymentIntentId:b.stripePaymentIntentId,amountCents:43800},{paymentIntentId:evidence.paymentIntentId,amountCents:10000}]);

});
test("additional payment expired unpaid releases only owned proposed hold and preserves original dates",async()=>{
 const {request,prop}=await confirmedFixture(42);
 await processManualPaidActivation(prisma,{async finishCore(){},async confirmGuest(){return "NO_EMAIL";},async dispatchCleaning(){return "NO_PENDING";},async audit(){}},request.id);
 const b=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});
 const deps={prisma,now:()=>new Date(),calculatePricing:async()=>({totalAmount:538,nights:5,currency:"usd"}) as any,
  reconcile:async()=>{throw Error("NO_EXTERNAL_EFFECTS_IN_TEST")},persistChannexIntent:persistChannexAriReservationIntent,checkAvailability:checkPropertyAvailability};
 const change=await startPaidManualDateIncreaseByHost({organizationId:request.organizationId,reservationId:b.id,requestedByRole:"ORG_ADMIN",checkInDate:"2027-02-14",checkOutDate:"2027-02-19",
  expectedReservationUpdatedAt:b.updatedAt.toISOString(),expectedProposedTotalAmount:538,clientRequestId:"date-increase-42"},canonicalManualPaymentPorts,deps);
 const s=await bindSession(db,canonicalManualPaymentPorts,change.id,"cs_"+change.id);
 const expired={...paid(s),status:"expired" as const,paymentStatus:"unpaid" as const,paymentIntentId:null,paymentIntentStatus:null,amountReceived:null};
 assert.equal((await applyPaymentEvidence(db,canonicalManualPaymentPorts,s.id,expired)).action,"RELEASE_ATOMICALLY");
 assert.equal(await prisma.propertyBlockedDate.count({where:{propertyId:prop.id}}),0);
 const copy={id:"evt_date_recovered",type:"checkout.session.async_payment_succeeded",account:s.accountId,livemode:false,data:{object:{
   id:"cs_recovered_"+s.id,recovered_from:s.sessionId,livemode:false,mode:"payment",status:"complete",payment_status:"paid",
   client_reference_id:s.id,amount_total:s.amountCents,currency:s.currency,payment_intent:"pi_date_recovered",
   metadata:{flow:"manual_reservation_payment",requestId:s.id,organizationId:s.organizationId,propertyId:s.propertyId}
 }}} as unknown as Stripe.Event;
 const neverRetrieve:StripePort={checkout:{sessions:{async create(){throw Error("MUST_NOT_CREATE")},async retrieve(){throw Error("MUST_NOT_RETRIEVE")}}},
   paymentIntents:{async retrieve(){throw Error("MUST_NOT_RETRIEVE_PI")}}};
 const {handleVerifiedManualPaymentEvent}=await import("../src/services/manual-reservation-payment.stripe");
 await assert.rejects(handleVerifiedManualPaymentEvent({db,ports:canonicalManualPaymentPorts,stripe:neverRetrieve,event:copy,live:false}),/UNBOUND_MANUAL_PAYMENT_EVENT/);
 assert.equal((await prisma.$queryRawUnsafe<{count:bigint}[]>('SELECT count(*) AS count FROM "ManualReservationDateChangeActivation" WHERE "requestId"=$1',s.id))[0].count,0n);
 const same=await prisma.reservation.findUniqueOrThrow({where:{id:b.id}});
 assert.equal(same.checkOut.toISOString(),b.checkOut.toISOString());assert.equal(Number(same.amountCollected),438);
 assert.equal(await prisma.reservation.count({where:{propertyId:prop.id}}),1);
});
test("connected date extension waits for exact proposed-night acknowledgement and uses existing incremental producer",async()=>{
 const {request,prop}=await confirmedFixture(43);
 await processManualPaidActivation(prisma,{async finishCore(){},async confirmGuest(){return "NO_EMAIL";},async dispatchCleaning(){return "NO_PENDING";},async audit(){}},request.id);
 const b=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});
 await prisma.property.update({where:{id:prop.id},data:{distributionEnabled:true,distributionStatus:"ACTIVE"}});
 const pms=await prisma.pmsConnection.create({data:{organizationId:request.organizationId,provider:"CHANNEX",status:"ACTIVE"}});
 const listing=await prisma.pmsListing.create({data:{connectionId:pms.id,propertyId:prop.id,externalListingId:"room-date-fixture",
   metadata:{provider:"CHANNEX",channexPropertyId:"hotel-date-fixture",channexRatePlanId:"rate-date-fixture"}}});
 const deps={prisma,now:()=>new Date(),calculatePricing:async()=>({totalAmount:538,nights:5,currency:"usd"}) as any,
   reconcile:async()=>{throw Error("NO_EXTERNAL_EFFECTS_IN_TEST")},persistChannexIntent:persistChannexAriReservationIntent,checkAvailability:checkPropertyAvailability};
 const change=await startPaidManualDateIncreaseByHost({organizationId:request.organizationId,reservationId:b.id,requestedByRole:"ORG_ADMIN",checkInDate:"2027-02-14",checkOutDate:"2027-02-19",
  expectedReservationUpdatedAt:b.updatedAt.toISOString(),expectedProposedTotalAmount:538,clientRequestId:"date-increase-43"},canonicalManualPaymentPorts,deps);
 assert.equal(change.distributionRequired,true);
 assert.equal((await inspectCheckout(db,canonicalManualPaymentPorts,change.id,request.organizationId)).decision.action,"WAIT");
 const event=await prisma.distributionOutboxEvent.findFirstOrThrow({where:{sourceEntityId:change.holdReference}});
 const identity={property_id:"hotel-date-fixture",room_type_id:"room-date-fixture"};
 const delivery=await prisma.channexAriDelivery.create({data:{organizationId:request.organizationId,propertyId:prop.id,connectionId:pms.id,listingId:listing.id,
   messageKind:"AVAILABILITY",syncMode:"INCREMENTAL",scope:"DATE_RANGE",status:"SENT",
   payload:{values:[{...identity,date_from:"2027-02-14",date_to:"2027-02-17",availability:0}]},
   payloadHash:"fixture-date",payloadValueCount:1,payloadBytes:100,channexTaskId:"mock-task-date",sentAt:new Date(event.createdAt.getTime()+1000),warningCount:0}});
 await prisma.distributionOutboxEvent.update({where:{id:event.id},data:{status:"MERGED",deliveryId:delivery.id}});
 assert.equal(await confirmManualHoldDistribution(prisma,request.organizationId,prop.id,change.id),false);
 await prisma.channexAriDelivery.update({where:{id:delivery.id},data:{payload:{values:[{...identity,date_from:"2027-02-14",date_to:"2027-02-18",availability:0}]}}});
 assert.equal(await confirmManualHoldDistribution(prisma,request.organizationId,prop.id,change.id),true);
 const s=await bindSession(db,canonicalManualPaymentPorts,change.id,"cs_"+change.id);
 assert.equal((await applyPaymentEvidence(db,canonicalManualPaymentPorts,s.id,paid(s))).action,"FINALIZE_ATOMICALLY");
 const newEvents=await prisma.distributionOutboxEvent.findMany({where:{propertyId:prop.id,sourceEntityId:b.id}});
 assert.ok(newEvents.some(e=>e.syncMode==="INCREMENTAL"));
 assert.equal((await prisma.reservation.findUniqueOrThrow({where:{id:b.id}})).checkOut.toISOString(),"2027-02-19T15:00:00.000Z");
});

async function multiRefundFixture(n:number,priorSecondRefund=0){
 const {request,prop}=await confirmedFixture(n);
 await processManualPaidActivation(prisma,{async finishCore(){},async confirmGuest(){return "NO_EMAIL";},async dispatchCleaning(){return "NO_PENDING";},async audit(){}},request.id);
 const b=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});
 const deps={prisma,now:()=>new Date(),calculatePricing:async()=>({totalAmount:538,nights:5,currency:"usd"}) as any,
  reconcile:async()=>{throw Error("NO_EXTERNAL_EFFECTS_IN_TEST")},persistChannexIntent:persistChannexAriReservationIntent,checkAvailability:checkPropertyAvailability};
 const change=await startPaidManualDateIncreaseByHost({organizationId:request.organizationId,reservationId:b.id,requestedByRole:"ORG_ADMIN",checkInDate:"2027-02-14",checkOutDate:"2027-02-19",
  expectedReservationUpdatedAt:b.updatedAt.toISOString(),expectedProposedTotalAmount:538,clientRequestId:"multi-refund-"+n},canonicalManualPaymentPorts,deps);
 const s=await bindSession(db,canonicalManualPaymentPorts,change.id,"cs_"+change.id);
 const evidence=paid(s);await applyPaymentEvidence(db,canonicalManualPaymentPorts,s.id,evidence);
 let secondStatus="pending";const calls=new Map<string,number>(),refunds=new Map<string,Stripe.Refund>();
 const stripe={paymentIntents:{async retrieve(id:string,_p:Stripe.PaymentIntentRetrieveParams,o:Stripe.RequestOptions){
   assert.equal(o.stripeAccount,request.accountId);
   const original=id===b.stripePaymentIntentId,receiptId=original?request.id:s.id,amount=original?43800:10000;
   return {id,livemode:false,currency:"usd",status:"succeeded",amount,amount_received:amount,
   metadata:{flow:"manual_reservation_payment",requestId:receiptId,organizationId:request.organizationId,propertyId:prop.id},
   latest_charge:{id:"ch_"+id,livemode:false,payment_intent:id,currency:"usd",amount,amount_refunded:original?0:priorSecondRefund,paid:true,captured:true,disputed:false,status:"succeeded"}} as Stripe.PaymentIntent;
 }},refunds:{async list(params:Stripe.RefundListParams,o:Stripe.RequestOptions){
   assert.equal(o.stripeAccount,request.accountId);
   return {object:"list",url:"/v1/refunds",has_more:false,data:params.payment_intent===evidence.paymentIntentId&&priorSecondRefund?[{id:"re_prior_fixture",payment_intent:evidence.paymentIntentId,currency:"usd",amount:priorSecondRefund,status:"succeeded"} as Stripe.Refund]:[]} as Stripe.ApiList<Stripe.Refund>;
 },async create(p:Stripe.RefundCreateParams,o:Stripe.RequestOptions){
  assert.equal(o.stripeAccount,request.accountId);const id=p.payment_intent!;calls.set(id,(calls.get(id)??0)+1);
  const result={id:"re_"+id,amount:p.amount,currency:"usd",payment_intent:id,status:id===b.stripePaymentIntentId?"succeeded":secondStatus,metadata:p.metadata} as Stripe.Refund;
  refunds.set(result.id,result);return result;
 },async retrieve(id:string,_p:Stripe.RefundRetrieveParams,o:Stripe.RequestOptions){
  assert.equal(o.stripeAccount,request.accountId);const r=refunds.get(id)!;
  return {...r,status:r.payment_intent===b.stripePaymentIntentId?"succeeded":secondStatus} as Stripe.Refund;
 }}};
 return {request,prop,b,change:s,evidence,stripe,calls,setSecondStatus:(x:string)=>{secondStatus=x;}};
}
test("multi-payment cancellation records $438 success plus $100 pending, then confirms both without creating first again",async()=>{
 const f=await multiRefundFixture(44);
 const input={organizationId:f.request.organizationId,reservationId:f.b.id,actor:"HOST" as const,now:new Date(),commit:{reason:"fixture",requestedByUserId:"admin"},balanceProvider:{stripe:f.stripe,live:false}};
 const prepared=await prepareManualStripeCancellation(prisma,input);
 assert.equal(prepared.kind,"REFUND");assert.equal(prepared.refund?.amountCents,53800);
 const result=await processManualStripeCancellationRefund(prisma,f.stripe,f.request.id);
 assert.equal(result.state,"PENDING");assert.equal(await reconcileManualStripeRefundFinancialState(prisma,f.request.id),false);
 const pending=await getManualStripeCancellationStatus(prisma,f.b.id,f.request.organizationId);
 assert.equal(pending?.confirmedRefundCents,43800);assert.equal(pending?.pendingRefundCents,10000);
 assert.equal((await prisma.reservation.findUniqueOrThrow({where:{id:f.b.id}})).paymentState,"PAID");
 // Repeat while pending; only original refund receipts may be retrieved.
 await processManualStripeCancellationRefund(prisma,f.stripe,f.request.id);
 assert.equal(f.calls.get(f.b.stripePaymentIntentId!),1);assert.equal(f.calls.get(f.evidence.paymentIntentId!),1);
 f.setSecondStatus("succeeded");
 const settled=await processManualStripeCancellationRefund(prisma,f.stripe,f.request.id);assert.equal(settled.state,"SUCCEEDED");
 assert.equal(await reconcileManualStripeRefundFinancialState(prisma,f.request.id),true);
 assert.equal(await reconcileManualStripeRefundFinancialState(prisma,f.request.id),false);
 const done=await getManualStripeCancellationStatus(prisma,f.b.id,f.request.organizationId);
 assert.equal(done?.confirmedRefundCents,53800);assert.equal(done?.pendingRefundCents,0);
 assert.equal((await prisma.reservation.findUniqueOrThrow({where:{id:f.b.id}})).paymentState,"REFUNDED");
 assert.equal(f.calls.get(f.b.stripePaymentIntentId!),1);assert.equal(f.calls.get(f.evidence.paymentIntentId!),1);
});
test("two payments with prior provider-confirmed $50 refund limit later full cancellation to $488, second charge only $50",async()=>{
 const f=await multiRefundFixture(45,5000);f.setSecondStatus("succeeded");
 const prepared=await prepareManualStripeCancellation(prisma,{organizationId:f.request.organizationId,reservationId:f.b.id,actor:"HOST",now:new Date(),commit:{reason:"fixture",requestedByUserId:"admin"},balanceProvider:{stripe:f.stripe,live:false}});
 assert.equal(prepared.kind,"REFUND");assert.equal(prepared.refund?.amountCents,48800);
 const legs=await prisma.$queryRawUnsafe<{paymentIntentId:string;amountCents:number}[]>('SELECT "paymentIntentId","amountCents" FROM "ManualReservationPaymentRefundLeg" WHERE "requestId"=$1',f.request.id);
 assert.equal(legs.find(l=>l.paymentIntentId===f.b.stripePaymentIntentId)?.amountCents,43800);
 assert.equal(legs.find(l=>l.paymentIntentId===f.evidence.paymentIntentId)?.amountCents,5000);
 assert.equal((await processManualStripeCancellationRefund(prisma,f.stripe,f.request.id)).state,"SUCCEEDED");
 assert.equal(await reconcileManualStripeRefundFinancialState(prisma,f.request.id),true);
 const b=await prisma.reservation.findUniqueOrThrow({where:{id:f.b.id}});assert.equal(b.paymentState,"REFUNDED");assert.equal(Number(b.cancellationRefundAmount),488);
 assert.equal((b.externalRaw as any).manualMultiRefund.totalReturnedCents,53800);
});
test("one failed refund leg never implies entire cancellation refunded and successful leg is never repeated",async()=>{
 const f=await multiRefundFixture(46);f.setSecondStatus("failed");
 await prepareManualStripeCancellation(prisma,{organizationId:f.request.organizationId,reservationId:f.b.id,actor:"HOST",now:new Date(),commit:{reason:"fixture",requestedByUserId:"admin"},balanceProvider:{stripe:f.stripe,live:false}});
 assert.equal((await processManualStripeCancellationRefund(prisma,f.stripe,f.request.id)).state,"REVIEW");
 assert.equal(await reconcileManualStripeRefundFinancialState(prisma,f.request.id),false);
 const s=await getManualStripeCancellationStatus(prisma,f.b.id,f.request.organizationId);
 assert.equal(s?.confirmedRefundCents,43800);assert.equal(s?.pendingRefundCents,10000);assert.equal(s?.disputedRefundCents,0);
 await processManualStripeCancellationRefund(prisma,f.stripe,f.request.id);
 assert.equal(f.calls.get(f.b.stripePaymentIntentId!),1);assert.equal(f.calls.get(f.evidence.paymentIntentId!),1);
 const b=await prisma.reservation.findUniqueOrThrow({where:{id:f.b.id}});assert.equal(b.paymentState,"PAID");assert.equal(b.status,"CANCELLED");
});
test("pending prior refund blocks a second cancellation intent, leaves original stay and holds untouched",async()=>{
 const f=await multiRefundFixture(47,5000);
 const list=f.stripe.refunds.list;
 f.stripe.refunds.list=async(p,o)=>{const r=await list(p,o);return {...r,data:r.data.map(x=>({...x,status:"pending"} as Stripe.Refund))};};
 await assert.rejects(prepareManualStripeCancellation(prisma,{organizationId:f.request.organizationId,reservationId:f.b.id,actor:"HOST",now:new Date(),commit:{reason:"fixture",requestedByUserId:"admin"},balanceProvider:{stripe:f.stripe,live:false}}),/BALANCE_REVIEW_REQUIRED/);
 assert.equal((await prisma.reservation.findUniqueOrThrow({where:{id:f.b.id}})).status,"ACTIVE");
 assert.equal(f.calls.size,0);
 assert.equal(await getManualStripeCancellationStatus(prisma,f.b.id,f.request.organizationId),null);
});

import {expireUnissuedManualPaymentHold,manualCheckoutWindowAvailable} from "../src/services/manual-reservation-payment.store";
test("same-day 16:00 PR arrival: inventory confirmed at 15:32 leaves 28 minutes, no Checkout creation or owned hold",async()=>{
 const {row,prop}=await fixture(48,true);
 const atRequest=new Date("2027-02-14T19:25:00Z"),afterInventory=new Date("2027-02-14T19:32:00Z");
 await prisma.$executeRawUnsafe('UPDATE "ManualReservationPaymentRequest" SET "createdAt"=$2::timestamptz AT TIME ZONE \'UTC\',"distributionConfirmed"=TRUE WHERE "id"=$1',row.id,atRequest);
 const [stored]=await prisma.$queryRawUnsafe<StoredRequest[]>('SELECT * FROM "ManualReservationPaymentRequest" WHERE "id"=$1',row.id);
 assert.equal(manualCheckoutWindowAvailable(stored,atRequest),true);assert.equal(manualCheckoutWindowAvailable(stored,afterInventory),false);
 let calls=0;
 const stripe:StripePort={checkout:{sessions:{async create(){calls++;throw Error("NO_PROVIDER_CALL_ALLOWED")},async retrieve(){calls++;throw Error("NO_PROVIDER_CALL_ALLOWED")}}},paymentIntents:{async retrieve(){calls++;throw Error("NO_PROVIDER_CALL_ALLOWED")}}};
 await assert.rejects(getPaymentLink({db,ports:canonicalManualPaymentPorts,stripe,requestId:row.id,organizationId:row.organizationId,live:false,appOrigin:"https://app.pin-ngo.com/",now:afterInventory}),/PAYMENT_LINK_WINDOW_UNAVAILABLE/);
 assert.equal(calls,0);
 const [closed]=await prisma.$queryRawUnsafe<StoredRequest[]>('SELECT * FROM "ManualReservationPaymentRequest" WHERE "id"=$1',row.id);
 assert.equal(closed.state,"CLOSED_UNPAID");assert.equal(closed.checkoutStartedAt,null);
 assert.equal(await holdCount(prop.id),0);assert.equal(await prisma.reservation.count({where:{propertyId:prop.id}}),0);
 assert.equal(await prisma.accessGrant.count({where:{lock:{propertyId:prop.id}}}),0);
 assert.equal(await prisma.cleaningConfirmation.count({where:{propertyId:prop.id}}),0);
 const release=await prisma.distributionOutboxEvent.findFirst({where:{propertyId:prop.id,sourceEntityId:row.holdReference,trigger:"BLOCKED_DATE_DELETE"}});
 assert.ok(release);assert.equal(release.syncMode,"INCREMENTAL");
});
test("unissued stale hold recovers without provider; a creation already attempted is retained",async()=>{
 const {row,prop}=await fixture(49);
 const requestAt=new Date("2027-02-14T19:25:00Z"),late=new Date("2027-02-14T19:32:00Z");
 await prisma.$executeRawUnsafe('UPDATE "ManualReservationPaymentRequest" SET "createdAt"=$2::timestamptz AT TIME ZONE \'UTC\' WHERE "id"=$1',row.id,requestAt);
 assert.equal(await expireUnissuedManualPaymentHold(db,canonicalManualPaymentPorts,row.id,requestAt),false);
 assert.equal(await expireUnissuedManualPaymentHold(db,canonicalManualPaymentPorts,row.id,late),true);
 assert.equal(await expireUnissuedManualPaymentHold(db,canonicalManualPaymentPorts,row.id,late),false);
 assert.equal(await holdCount(prop.id),0);
 const attempted=await fixture(50);
 await prisma.$executeRawUnsafe('UPDATE "ManualReservationPaymentRequest" SET "createdAt"=$2::timestamptz AT TIME ZONE \'UTC\',"checkoutStartedAt"=$2::timestamptz AT TIME ZONE \'UTC\' WHERE "id"=$1',attempted.row.id,requestAt);
 assert.equal(await expireUnissuedManualPaymentHold(db,canonicalManualPaymentPorts,attempted.row.id,late),false);
 assert.equal(await holdCount(attempted.prop.id),1);
});
test("completed Checkout with delayed payment remains processing at arrival; late settlement requires review, no access",async()=>{
 const {row,prop}=await fixture(51);
 const s=await bindSession(db,canonicalManualPaymentPorts,row.id,"cs_"+row.id);
 const evidence=paid(s),processing={...evidence,paymentStatus:"unpaid" as const,paymentIntentStatus:"processing" as const,amountReceived:0};
 for(const t of ["2027-02-14T19:59:00Z","2027-02-14T20:00:00Z"]){
  assert.equal((await applyPaymentEvidence(db,canonicalManualPaymentPorts,s.id,processing,new Date(t))).action,"WAIT");
  assert.equal(await holdCount(prop.id),1);assert.equal(await prisma.reservation.count({where:{propertyId:prop.id}}),0);
 }
 const late=await applyPaymentEvidence(db,canonicalManualPaymentPorts,s.id,evidence,new Date("2027-02-14T20:01:00Z"));
 assert.deepEqual(late,{action:"REVIEW",reason:"PAYMENT_CONFIRMED_AFTER_ARRIVAL_CUTOFF"});
 assert.equal(await holdCount(prop.id),1);assert.equal(await prisma.reservation.count({where:{propertyId:prop.id}}),0);
 assert.equal(await prisma.accessGrant.count({where:{lock:{propertyId:prop.id}}}),0);
 assert.equal(await prisma.cleaningConfirmation.count({where:{propertyId:prop.id}}),0);
});
test("same-day 15:25 PR link can be created with expiry at arrival, without activating stay",async()=>{
 const {row,prop}=await fixture(52);
 const now=new Date("2027-02-14T19:25:00Z");
 await prisma.$executeRawUnsafe('UPDATE "ManualReservationPaymentRequest" SET "createdAt"=$2::timestamptz AT TIME ZONE \'UTC\' WHERE "id"=$1',row.id,now);
 let created=0;
 const stripe:StripePort={checkout:{sessions:{
  async create(params,o){created++;assert.equal(o.stripeAccount,row.accountId);assert.equal(params.expires_at,Date.parse("2027-02-14T20:00:00Z")/1000);
   return {id:"cs_cutoff_"+row.id,livemode:false,mode:"payment",client_reference_id:row.id,metadata:params.metadata,currency:"usd",amount_total:row.amountCents,status:"open",payment_status:"unpaid",
    url:"https://checkout.stripe.com/c/pay/fixture",custom_text:params.custom_text,expires_at:params.expires_at} as Stripe.Checkout.Session;
  },async retrieve(){throw Error("NO_RETRIEVE")}}},paymentIntents:{async retrieve(){throw Error("NO_PAYMENT")}}};
 const result=await getPaymentLink({db,ports:canonicalManualPaymentPorts,stripe,requestId:row.id,organizationId:row.organizationId,live:false,appOrigin:"https://app.pin-ngo.com/",now});
 assert.equal(result.kind,"LINK");assert.equal(created,1);assert.equal(await holdCount(prop.id),1);
 assert.equal(await prisma.reservation.count({where:{propertyId:prop.id}}),0);
});

test("signed refund success then failure corrects $538 to $438 confirmed, never replays cancellation or creates another refund",async()=>{
 const f=await multiRefundFixture(57);f.setSecondStatus("succeeded");
 await prepareManualStripeCancellation(prisma,{organizationId:f.request.organizationId,reservationId:f.b.id,actor:"HOST",now:new Date(),commit:{reason:"fixture",requestedByUserId:"admin"},balanceProvider:{stripe:f.stripe,live:false}});
 assert.equal((await processManualStripeCancellationRefund(prisma,f.stripe,f.request.id)).state,"SUCCEEDED");
 assert.equal(await reconcileManualStripeRefundFinancialState(prisma,f.request.id),true);
 const before=await prisma.reservation.findUniqueOrThrow({where:{id:f.b.id}});
 assert.equal(before.paymentState,"REFUNDED");
 let operations=0;
 await runManualStripeCancellationOperations(prisma,f.request.id,async()=>{operations++;return {ok:true};});
 const accessBefore=await prisma.accessGrant.findMany({where:{reservationId:f.b.id},orderBy:{id:"asc"}});
 const cleaningBefore=await prisma.cleaningWork.findMany({where:{reservationId:f.b.id},orderBy:{id:"asc"}});
 const targetId="re_"+f.evidence.paymentIntentId;
 const refund=await f.stripe.refunds.retrieve(targetId,{}, {stripeAccount:f.request.accountId});
 const originalRetrieve=stripeSdk.refunds.retrieve;
 let reads=0;
 stripeSdk.refunds.retrieve=(async(id:string,p:Stripe.RefundRetrieveParams,o:Stripe.RequestOptions)=>{reads++;return f.stripe.refunds.retrieve(id,p,o);}) as typeof originalRetrieve;
 const secret="whsec_manual_refund_fixture";
 process.env.STRIPE_WEBHOOK_SECRET=secret;
 const app=express();registerStripeWebhook(app);
 const server=app.listen(0,"127.0.0.1");await new Promise<void>(resolve=>server.once("listening",resolve));
 const port=(server.address() as {port:number}).port;
 const event=(id:string,type:string,status:string,account=f.request.accountId)=>({id,object:"event",type,account,livemode:false,created:Math.floor(Date.now()/1000),data:{object:{...refund,object:"refund",status}}});
 async function post(e:ReturnType<typeof event>,valid=true){
  const payload=JSON.stringify(e),signature=stripeSdk.webhooks.generateTestHeaderString({payload,secret:valid?secret:"whsec_wrong"});
  return new Promise<{status:number;body:string}>((resolve,reject)=>{
   const req=httpRequest({hostname:"127.0.0.1",port,path:"/webhooks/stripe",method:"POST",headers:{"Content-Type":"application/json","Content-Length":Buffer.byteLength(payload),"Stripe-Signature":signature}},res=>{
    const parts:Buffer[]=[];res.on("data",x=>parts.push(x));res.on("end",()=>resolve({status:res.statusCode!,body:Buffer.concat(parts).toString()}));
   });req.on("error",reject);req.end(payload);
  });
 }
 try{
  f.setSecondStatus("failed");
  assert.equal((await post(event("evt_manual_refund_invalid","refund.failed","failed"),false)).status,400);
  assert.equal((await post(event("evt_manual_refund_other","refund.failed","failed","acct_other"))).status,200);
  assert.equal(reads,0);
  const failure=event("evt_manual_refund_failed","refund.failed","failed");
  const reply=await post(failure);assert.equal(reply.status,200,reply.body);
  const host=await getManualStripeCancellationStatus(prisma,f.b.id,f.request.organizationId);
  assert.equal(host?.refundState,"REVIEW");assert.equal(host?.confirmedRefundCents,43800);assert.equal(host?.pendingRefundCents,10000);assert.equal(host?.operationsState,"DONE");
  const corrected=await prisma.reservation.findUniqueOrThrow({where:{id:f.b.id}});
  assert.equal(corrected.status,"CANCELLED");assert.equal(corrected.paymentState,"PARTIALLY_REFUNDED");assert.equal(Number(corrected.cancellationRefundAmount),438);
  assert.equal(corrected.checkIn.toISOString(),before.checkIn.toISOString());assert.equal(corrected.checkOut.toISOString(),before.checkOut.toISOString());
  const guest=await getGuestCancellationPreview({guestToken:f.b.guestToken!});
  assert.equal(guest.refundExecution,"REFUND_REVIEW_STRIPE");assert.deepEqual(guest.manualRefundProgress,{confirmedCents:43800,pendingCents:10000});
  const duplicate=await post(failure);assert.equal(duplicate.status,200);assert.equal(JSON.parse(duplicate.body).duplicate,true);
  assert.equal((await post(event("evt_manual_refund_failed_second","refund.failed","failed"))).status,200);
  assert.equal((await post(event("evt_manual_refund_stale_success","refund.updated","succeeded"))).status,200);
  assert.equal((await getManualStripeCancellationStatus(prisma,f.b.id,f.request.organizationId))?.confirmedRefundCents,43800);
  assert.equal((await prisma.reservation.findUniqueOrThrow({where:{id:f.b.id}})).updatedAt.toISOString(),corrected.updatedAt.toISOString());
  assert.equal(await runManualStripeCancellationOperations(prisma,f.request.id,async()=>{operations++;return {ok:true};}),false);
  assert.equal(operations,1);assert.deepEqual(await prisma.accessGrant.findMany({where:{reservationId:f.b.id},orderBy:{id:"asc"}}),accessBefore);
  assert.deepEqual(await prisma.cleaningWork.findMany({where:{reservationId:f.b.id},orderBy:{id:"asc"}}),cleaningBefore);
  assert.equal(f.calls.get(f.b.stripePaymentIntentId!),1);assert.equal(f.calls.get(f.evidence.paymentIntentId!),1);
 }finally{stripeSdk.refunds.retrieve=originalRetrieve;await new Promise<void>(r=>server.close(()=>r()));}
});

import {handleVerifiedManualRefundEvent} from "../src/services/manual-reservation-payment-refund-event";
test("single payment refund failure after success removes false full refund without undoing cancellation",async()=>{
 const {request,prop}=await confirmedFixture(58);
 const b=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});
 await prepareManualStripeCancellation(prisma,{organizationId:request.organizationId,reservationId:b.id,actor:"HOST",now:new Date(),commit:{reason:"fixture",requestedByUserId:"admin"}});
 let status="succeeded",creates=0;
 const response=()=>({id:"re_reversal_"+request.id,object:"refund",status,amount:43800,currency:"usd",payment_intent:b.stripePaymentIntentId,metadata:{flow:"manual_reservation_payment_refund",requestId:request.id,reservationId:b.id}} as Stripe.Refund);
 const stripe={refunds:{async create(){creates++;return response()},async retrieve(id:string,_p:Stripe.RefundRetrieveParams,o:Stripe.RequestOptions){assert.equal(id,response().id);assert.equal(o.stripeAccount,request.accountId);return response()}}};
 assert.equal((await processManualStripeCancellationRefund(prisma,stripe,request.id)).state,"SUCCEEDED");
 assert.equal(await reconcileManualStripeRefundFinancialState(prisma,request.id),true);
 const event={id:"evt_single_reversal",type:"refund.failed",account:request.accountId,livemode:false,data:{object:{...response(),status:"failed"}}} as Stripe.Event;
 assert.equal(await handleVerifiedManualRefundEvent(prisma,stripe,event,false),"NO_FAILURE");
 assert.equal((await prisma.reservation.findUniqueOrThrow({where:{id:b.id}})).paymentState,"REFUNDED");
 status="failed";
 assert.equal(await handleVerifiedManualRefundEvent(prisma,stripe,event,false),"REVIEW");
 const corrected=await prisma.reservation.findUniqueOrThrow({where:{id:b.id}});
 assert.equal(corrected.paymentState,"PAID");assert.equal(corrected.status,"CANCELLED");assert.equal(Number(corrected.cancellationRefundAmount),0);
 assert.equal(corrected.hostPayoutStatus,b.hostPayoutStatus);
 const row=await getManualStripeCancellationStatus(prisma,b.id,request.organizationId);
 assert.equal(row?.refundState,"FAILED");assert.equal(row?.confirmedRefundCents,0);assert.equal(row?.pendingRefundCents,43800);
 assert.equal(await handleVerifiedManualRefundEvent(prisma,stripe,event,false),"ALREADY_REVIEW");
 assert.equal((await processManualStripeCancellationRefund(prisma,stripe,request.id)).state,"FAILED");assert.equal(creates,1);
});

test("pending additional refund fails because charge is disputed: review only, confirmed leg retained, no replacement or cancellation replay",async()=>{
 const f=await multiRefundFixture(59);
 await prepareManualStripeCancellation(prisma,{organizationId:f.request.organizationId,reservationId:f.b.id,actor:"HOST",now:new Date(),commit:{reason:"fixture",requestedByUserId:"admin"},balanceProvider:{stripe:f.stripe,live:false}});
 assert.equal((await processManualStripeCancellationRefund(prisma,f.stripe,f.request.id)).state,"PENDING");
 let operations=0;
 await runManualStripeCancellationOperations(prisma,f.request.id,async()=>{operations++;return {ok:true};});
 const before=await prisma.reservation.findUniqueOrThrow({where:{id:f.b.id}});
 const originalRetrieve=f.stripe.refunds.retrieve;
 const pending=await originalRetrieve("re_"+f.evidence.paymentIntentId,{}, {stripeAccount:f.request.accountId});
 f.setSecondStatus("failed");
 f.stripe.refunds.retrieve=async(id,p,o)=>{
  const r=await originalRetrieve(id,p,o);
  return id===pending.id?{...r,failure_reason:"charge_for_pending_refund_disputed"} as Stripe.Refund:r;
 };
 const evt={id:"evt_fixture_dispute_pending_refund",type:"refund.failed",account:f.request.accountId,livemode:false,data:{object:{...pending,object:"refund",status:"failed"}}} as Stripe.Event;
 assert.equal(await handleVerifiedManualRefundEvent(prisma,f.stripe,{...evt,account:"acct_other"},false),"IGNORED");
 assert.equal(await handleVerifiedManualRefundEvent(prisma,f.stripe,evt,false),"REVIEW");
 const host=await getManualStripeCancellationStatus(prisma,f.b.id,f.request.organizationId);
 assert.equal(host?.confirmedRefundCents,43800);assert.equal(host?.pendingRefundCents,10000);assert.equal(host?.disputedRefundCents,10000);assert.equal(host?.refundState,"REVIEW");
 const guest=await getGuestCancellationPreview({guestToken:f.b.guestToken!});
 assert.equal(guest.refundExecution,"REFUND_REVIEW_STRIPE");assert.deepEqual(guest.manualRefundProgress,{confirmedCents:43800,pendingCents:10000,disputedCents:10000});
 assert.equal(await handleVerifiedManualRefundEvent(prisma,f.stripe,evt,false),"ALREADY_REVIEW");
 assert.equal(await handleVerifiedManualRefundEvent(prisma,f.stripe,{...evt,id:"evt_fixture_stale_pending",type:"refund.updated",data:{object:{...pending,object:"refund",status:"pending"}}} as Stripe.Event,false),"ALREADY_REVIEW");
 await processManualStripeCancellationRefund(prisma,f.stripe,f.request.id);
 assert.equal(await reconcileManualStripeRefundFinancialState(prisma,f.request.id),false);
 assert.equal(await runManualStripeCancellationOperations(prisma,f.request.id,async()=>{operations++;return {ok:true};}),false);
 assert.equal(operations,1);assert.equal(f.calls.get(f.b.stripePaymentIntentId!),1);assert.equal(f.calls.get(f.evidence.paymentIntentId!),1);
 const after=await prisma.reservation.findUniqueOrThrow({where:{id:f.b.id}});
 assert.equal(after.status,"CANCELLED");assert.equal(after.paymentState,"PAID");assert.equal(after.checkIn.toISOString(),before.checkIn.toISOString());
 assert.equal(after.checkOut.toISOString(),before.checkOut.toISOString());
});
test("refund worker records dispute reason if provider failure is seen before webhook",async()=>{
 const f=await multiRefundFixture(60);
 await prepareManualStripeCancellation(prisma,{organizationId:f.request.organizationId,reservationId:f.b.id,actor:"HOST",now:new Date(),commit:{reason:"fixture",requestedByUserId:"admin"},balanceProvider:{stripe:f.stripe,live:false}});
 await processManualStripeCancellationRefund(prisma,f.stripe,f.request.id);
 const retrieve=f.stripe.refunds.retrieve;
 f.setSecondStatus("failed");
 f.stripe.refunds.retrieve=async(id,p,o)=>{const r=await retrieve(id,p,o);return {...r,failure_reason:"charge_for_pending_refund_disputed"} as Stripe.Refund;};
 assert.equal((await processManualStripeCancellationRefund(prisma,f.stripe,f.request.id)).state,"REVIEW");
 const status=await getManualStripeCancellationStatus(prisma,f.b.id,f.request.organizationId);
 assert.equal(status?.confirmedRefundCents,43800);assert.equal(status?.disputedRefundCents,10000);
 await processManualStripeCancellationRefund(prisma,f.stripe,f.request.id);
 assert.equal(f.calls.get(f.evidence.paymentIntentId!),1);
});

test("host entry point creates exactly one additional link and keeps original dates until confirmed; scoped list recovers request",async()=>{
 const {request,prop}=await confirmedFixture(61);
 await processManualPaidActivation(prisma,{async finishCore(){},async confirmGuest(){return "NO_EMAIL";},async dispatchCleaning(){return "NO_PENDING";},async audit(){}},request.id);
 const b=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});
 const other=await prisma.property.create({data:{name:"Other fixture",organizationId:request.organizationId,timezone:"America/Puerto_Rico",status:"ACTIVE"}});
 let creates=0,session:Stripe.Checkout.Session|undefined,enabled=true;
 const stripe:StripePort={checkout:{sessions:{
   async create(p,o){creates++;assert.equal(o.stripeAccount,request.accountId);assert.equal(p.line_items?.[0].price_data?.unit_amount,10000);
    assert.match(p.custom_text?.submit?.message??"",/Pago adicional/);
    session={id:"cs_date_increment_http",livemode:false,mode:"payment",status:"open",payment_status:"unpaid",amount_total:10000,
     currency:"usd",client_reference_id:p.client_reference_id,metadata:p.metadata,custom_text:p.custom_text,expires_at:p.expires_at,
     url:"https://checkout.stripe.com/c/pay/date_increment_fixture"} as Stripe.Checkout.Session;return session;},
   async retrieve(){return session!;}
 }},paymentIntents:{async retrieve(){throw Error("NO_EXTERNAL_PAYMENT");}}};
 const app=express();app.use(express.json());
 app.use(createManualPaymentRouter({prisma,ports:canonicalManualPaymentPorts,stripe,live:false,enabled:()=>enabled,enabledForProperty:id=>id===prop.id,now:()=>new Date(),appOrigin:"https://app.pin-ngo.com/",
  calculate:(async()=>({totalAmount:538,nights:5,currency:"usd",nightlySubtotal:500,cleaningFee:30,taxesTotal:8})) as any,
  policy:buildCancellationPolicySnapshot,auth:(r,_s,next)=>{(r as any).user={id:"fixture-admin",orgId:r.header("x-fixture-org")??request.organizationId,role:r.header("x-fixture-role")??"ORG_ADMIN"};next();},admin:(_r,_s,next)=>next()}));
 const server=app.listen(0,"127.0.0.1");await new Promise<void>(resolve=>server.once("listening",resolve));
 const port=(server.address() as {port:number}).port;
 const path="/api/dashboard/properties/"+prop.id+"/manual-payment-requests";
 function call(method:string,path:string,body?:unknown,headers:Record<string,string>={}):Promise<{status:number;data:any}>{
  return new Promise((resolve,reject)=>{const req=httpRequest({hostname:"127.0.0.1",port,path,method,headers:{"Content-Type":"application/json",...headers}},res=>{
   const parts:Buffer[]=[];res.on("data",x=>parts.push(x));res.on("end",()=>resolve({status:res.statusCode!,data:JSON.parse(Buffer.concat(parts).toString())}));});
   req.on("error",reject);req.end(body?JSON.stringify(body):undefined);});
 }
 const input={reservationId:b.id,checkInDate:"2027-02-14",checkOutDate:"2027-02-19",expectedReservationUpdatedAt:b.updatedAt.toISOString(),expectedProposedTotalAmount:538,clientRequestId:"date-increase-http-61"};
 try{
  enabled=false;assert.equal((await call("POST",path+"/date-increase",input)).status,404);enabled=true;
  assert.equal((await call("POST",path+"/date-increase",input,{"x-fixture-role":"MEMBER"})).status,404);
  assert.equal((await call("POST",path.replace(prop.id,other.id)+"/date-increase",input)).status,404);
  assert.equal((await call("POST",path+"/date-increase",{...input,expectedProposedTotalAmount:537})).status,409);
  assert.equal(creates,0);
  const first=await call("POST",path+"/date-increase",input);assert.equal(first.status,200,JSON.stringify(first.data));
  assert.equal(first.data.request.targetReservationId,b.id);assert.equal(first.data.request.kind,"DATE_CHANGE");
  assert.equal(first.data.request.amountCents,10000);assert.equal(first.data.request.state,"AWAITING_PAYMENT");
  const replay=await call("POST",path+"/date-increase",input);assert.equal(replay.status,200);assert.equal(replay.data.sessionId,first.data.sessionId);assert.equal(creates,1);
  assert.equal((await call("POST",path.replace(prop.id,other.id)+"/date-increase",input)).status,404);
  assert.equal((await call("POST",path+"/date-increase",{...input,clientRequestId:"date-increase-http-duplicate"})).status,409);
  const list=await call("GET",path+"?targetReservationId="+b.id);assert.equal(list.status,200);assert.equal(list.data.items.length,1);assert.equal(list.data.items[0].id,first.data.request.id);
  const original=await prisma.reservation.findUniqueOrThrow({where:{id:b.id}});
  assert.equal(original.checkOut.toISOString(),b.checkOut.toISOString());assert.equal(Number(original.amountCollected),438);
  assert.equal(await prisma.reservation.count({where:{propertyId:prop.id}}),1);
  assert.equal(await prisma.propertyBlockedDate.count({where:{propertyId:prop.id}}),1);
 }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

test("reduction preview uses frozen policy and distinguishes proposed lower price from any approved refund",async()=>{
 const {request,prop}=await confirmedFixture(62,true);
 const b=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});
 const deps={prisma,now:()=>new Date("2027-01-02"),calculatePricing:async()=>({totalAmount:350,nights:3,currency:"usd",nightlySubtotal:312,cleaningFee:30,taxesTotal:8}) as any,
  reconcile:async()=>{throw Error("NO_EXTERNAL_EFFECTS_IN_TEST")},persistChannexIntent:persistChannexAriReservationIntent,checkAvailability:checkPropertyAvailability};
 const input={organizationId:request.organizationId,reservationId:b.id,requestedByRole:"ORG_ADMIN",requestedByUserId:"fixture-admin",checkInDate:"2027-02-14",checkOutDate:"2027-02-17"};
 const preview=(await previewManualReservationDateChangeByHost(input,deps)).preview;
 assert.equal(preview.difference,-88);
 assert.equal(preview.reductionPolicy?.outcome,"NO_REFUND_DUE");
 assert.deepEqual(preview.reductionPolicy?.nonRefundableReasons,["REDUCED_NIGHTS"]);
 assert.equal(preview.paymentAction,"PRICE_CHANGE_REVIEW_REQUIRED");
 assert.equal(preview.reductionPolicy?.refundableReductionAmountCents,0);
 const earlier={...input,checkInDate:"2027-02-10",checkOutDate:"2027-02-18"};
 const review=(await previewManualReservationDateChangeByHost(earlier,deps)).preview;
 assert.equal(review.reductionPolicy?.outcome,"HOST_APPROVAL_REQUIRED");
 assert.equal(review.reductionPolicy?.refundableReductionAmountCents,null);
 await assert.rejects(changeManualReservationDatesByHost({...input,expectedReservationUpdatedAt:preview.reservationUpdatedAt,expectedProposedTotalAmount:350},deps),/price changed/i);
 const current=await prisma.reservation.findUniqueOrThrow({where:{id:b.id}});
 assert.equal(current.checkOut.toISOString(),b.checkOut.toISOString());assert.equal(Number(current.amountCollected),438);
});

test("second additional payment requires prior operational change completion, then uses cumulative receipts, original reservation and exact incremental amount",async()=>{
 const f=await multiRefundFixture(63);
 let b=await prisma.reservation.findUniqueOrThrow({where:{id:f.b.id}});
 const deps={prisma,now:()=>new Date(),calculatePricing:async()=>({totalAmount:588,nights:6,currency:"usd",nightlySubtotal:550,cleaningFee:30,taxesTotal:8}) as any,
  reconcile:async()=>{throw Error("NO_EXTERNAL_EFFECTS_IN_TEST")},persistChannexIntent:persistChannexAriReservationIntent,checkAvailability:checkPropertyAvailability};
 const input={organizationId:f.request.organizationId,reservationId:b.id,requestedByRole:"ORG_ADMIN",checkInDate:"2027-02-14",checkOutDate:"2027-02-20",
   expectedReservationUpdatedAt:b.updatedAt.toISOString(),expectedProposedTotalAmount:588,clientRequestId:"second-increase-63"};
 await assert.rejects(startPaidManualDateIncreaseByHost(input,canonicalManualPaymentPorts,deps),/previous payment or operational date change needs review/);
 let reconciled=0;
 assert.equal((await processManualPaidDateChangeActivation(prisma,f.change.id,async id=>{assert.equal(id,b.id);reconciled++;})).status,"DONE");
 b=await prisma.reservation.findUniqueOrThrow({where:{id:b.id}});
 const r=await startPaidManualDateIncreaseByHost({...input,expectedReservationUpdatedAt:b.updatedAt.toISOString()},canonicalManualPaymentPorts,deps);
 assert.equal(r.amountCents,5000);
 const bound=await bindSession(db,canonicalManualPaymentPorts,r.id,"cs_"+r.id);
 const evidence=paid(bound);
 await applyPaymentEvidence(db,canonicalManualPaymentPorts,r.id,{...evidence,paymentStatus:"unpaid",paymentIntentStatus:"processing",amountReceived:0});
 assert.equal((await prisma.reservation.findUniqueOrThrow({where:{id:b.id}})).checkOut.toISOString(),b.checkOut.toISOString());
 await applyPaymentEvidence(db,canonicalManualPaymentPorts,r.id,evidence);
 const final=await prisma.reservation.findUniqueOrThrow({where:{id:b.id}});
 assert.equal(Number(final.amountCollected),588);assert.equal(final.checkOut.toISOString(),"2027-02-20T15:00:00.000Z");
 assert.equal(final.stripePaymentIntentId,f.b.stripePaymentIntentId);assert.equal(final.externalId,f.request.id);
 assert.equal(await prisma.reservation.count({where:{propertyId:f.prop.id}}),1);assert.equal(reconciled,1);
 const priorRetrieve=f.stripe.paymentIntents.retrieve;
 f.stripe.paymentIntents.retrieve=async(id,p,o)=>{
   if(id!==evidence.paymentIntentId)return priorRetrieve(id,p,o);
   assert.equal(o.stripeAccount,f.request.accountId);
   return {id,livemode:false,currency:"usd",status:"succeeded",amount:5000,amount_received:5000,
     metadata:{flow:"manual_reservation_payment",requestId:r.id,organizationId:f.request.organizationId,propertyId:f.prop.id},
     latest_charge:{id:"ch_"+id,livemode:false,payment_intent:id,currency:"usd",amount:5000,amount_refunded:0,paid:true,captured:true,disputed:false,status:"succeeded"}} as Stripe.PaymentIntent;
 };
 const decision=await prepareManualStripeCancellation(prisma,{organizationId:f.request.organizationId,reservationId:b.id,actor:"HOST",now:new Date(),
   commit:{reason:"Fixture cancellation",requestedByUserId:"fixture-admin"},balanceProvider:{stripe:f.stripe,live:false}});
 assert.equal(decision.kind,"REFUND");assert.equal(decision.refund?.amountCents,58800);
 const legs=await prisma.$queryRawUnsafe<{amountCents:number}[]>('SELECT "amountCents" FROM "ManualReservationPaymentRefundLeg" WHERE "requestId"=$1',f.request.id);
 assert.deepEqual(legs.map(x=>x.amountCents).sort((a,b)=>a-b),[5000,10000,43800]);
});

import {previewManualGuestReduction,confirmManualGuestReduction,manualGuestReductionOptions} from "../src/services/manual-reservation-date-change.service";
test("guest explicitly accepts genuine shorter nonrefundable stay, retains gross, allows exactly one update, cancellation verifies actual collected amount",async()=>{
 const {request,prop}=await confirmedFixture(64,true,true,["REDUCED_NIGHTS"]);
 await processManualPaidActivation(prisma,{async finishCore(){},async confirmGuest(){return "NO_EMAIL";},async dispatchCleaning(){return "NO_PENDING";},async audit(){}},request.id);
 const b=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});
 assert.ok(b.guestToken);
 let reconciles=0;
 const deps={prisma,now:()=>new Date("2027-01-02"),calculatePricing:async()=>({totalAmount:388,nights:3,currency:"usd",nightlySubtotal:350,cleaningFee:30,taxesTotal:8}) as any,
  reconcile:async(id:string)=>{assert.equal(id,b.id);reconciles++;return {} as any;},persistChannexIntent:persistChannexAriReservationIntent,checkAvailability:checkPropertyAvailability};
 const input={guestToken:b.guestToken!,checkInDate:"2027-02-14",checkOutDate:"2027-02-17"};
 const preview=await previewManualGuestReduction(input,deps);
 assert.equal(preview.currentAmount,438);assert.equal(preview.proposedAmount,388);assert.equal(preview.amountCollected,438);
 assert.equal(preview.reductionPolicy.outcome,"NO_REFUND_DUE");assert.equal(preview.reductionPolicy.proposedNights,3);assert.equal(preview.reductionPolicy.currentNights,4);
 const confirm={...input,clientRequestId:"manual-reduction-64",expectedFingerprint:preview.fingerprint,acceptNoRefundReduction:true};
 await assert.rejects(confirmManualGuestReduction({...confirm,acceptNoRefundReduction:false},deps),/EXPLICIT_CONSENT_REQUIRED/);
 await assert.rejects(confirmManualGuestReduction({...confirm,expectedFingerprint:"0".repeat(64)},deps),/PREVIEW_CHANGED/);
 assert.equal(await prisma.reservationModification.count({where:{reservationId:b.id}}),0);
 assert.equal((await prisma.reservation.findUniqueOrThrow({where:{id:b.id}})).checkOut.toISOString(),b.checkOut.toISOString());
 const applied=await confirmManualGuestReduction(confirm,deps);
 assert.equal(applied.status,"APPLIED");assert.equal(applied.refundConfirmedCents,0);assert.equal(reconciles,1);
 const replay=await confirmManualGuestReduction(confirm,deps);assert.equal(replay.replayed,true);assert.equal(reconciles,1);
 const after=await prisma.reservation.findUniqueOrThrow({where:{id:b.id}});
 assert.equal(after.status,"ACTIVE");assert.equal(after.paymentState,"PAID");assert.equal(Number(after.totalAmount),388);assert.equal(Number(after.amountCollected),438);
 assert.equal(after.checkOut.toISOString(),"2027-02-17T15:00:00.000Z");assert.equal(after.stripePaymentIntentId,b.stripePaymentIntentId);
 assert.equal(await prisma.reservationModification.count({where:{reservationId:b.id}}),1);
 assert.equal(await prisma.reservation.count({where:{propertyId:prop.id}}),1);
 assert.equal(await prisma.$queryRawUnsafe('SELECT count(*)::int AS n FROM "ManualReservationPaymentRefund" WHERE "reservationId"=$1',b.id).then((x:any)=>x[0].n),0);
 assert.equal((await manualGuestReductionOptions(input.guestToken,deps)).available,false);
 await assert.rejects(startPaidManualDateIncreaseByHost({organizationId:request.organizationId,requestedByRole:"ORG_ADMIN",reservationId:b.id,checkInDate:"2027-02-14",checkOutDate:"2027-02-18",expectedReservationUpdatedAt:after.updatedAt.toISOString(),expectedProposedTotalAmount:438,clientRequestId:"retained-refund-review-64"},canonicalManualPaymentPorts,{...deps,calculatePricing:async()=>({totalAmount:438,nights:4,currency:"usd"}) as any}),/not eligible/);
 await assert.rejects(prepareManualStripeCancellation(prisma,{organizationId:request.organizationId,reservationId:b.id,actor:"HOST",now:new Date("2027-01-02"),commit:{reason:"No provider read"}}),/BALANCE_REVIEW_REQUIRED/);
 const stripe={paymentIntents:{async retrieve(id:string,_p:unknown,o:any){assert.equal(id,b.stripePaymentIntentId);assert.equal(o.stripeAccount,request.accountId);
   return {id,livemode:false,currency:"usd",status:"succeeded",amount:43800,amount_received:43800,
    metadata:{flow:"manual_reservation_payment",requestId:request.id,organizationId:request.organizationId,propertyId:prop.id},
    latest_charge:{id:"ch_fixture",livemode:false,payment_intent:id,currency:"usd",amount:43800,amount_refunded:0,paid:true,captured:true,disputed:false,status:"succeeded"}} as Stripe.PaymentIntent;}},
   refunds:{async list(){return {data:[],has_more:false} as unknown as Stripe.ApiList<Stripe.Refund>;}}};
 const cancelled=await prepareManualStripeCancellation(prisma,{organizationId:request.organizationId,reservationId:b.id,actor:"HOST",now:new Date("2027-01-02"),commit:{reason:"Fixture full host refund"},balanceProvider:{stripe,live:false}});
 assert.equal(cancelled.kind,"REFUND");assert.equal(cancelled.refund?.amountCents,43800);
 const legs=await prisma.$queryRawUnsafe<{amountCents:number}[]>('SELECT "amountCents" FROM "ManualReservationPaymentRefundLeg" WHERE "requestId"=$1',request.id);
 assert.deepEqual(legs.map(x=>x.amountCents),[43800]);
});

test("same-length cheaper move is explicit host review rather than mislabeled no-refund; review records no mutation or refund",async()=>{
 const {request,prop}=await confirmedFixture(65,true,true,["REDUCED_NIGHTS"]);
 await processManualPaidActivation(prisma,{async finishCore(){},async confirmGuest(){return "NO_EMAIL";},async dispatchCleaning(){return "NO_PENDING";},async audit(){}},request.id);
 const b=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});assert.ok(b.guestToken);
 const deps={prisma,now:()=>new Date("2027-01-02"),calculatePricing:async()=>({totalAmount:388,nights:4,currency:"usd",nightlySubtotal:350,cleaningFee:30,taxesTotal:8}) as any,
  reconcile:async()=>{throw Error("NO_RECONCILE_WHILE_PENDING")},persistChannexIntent:persistChannexAriReservationIntent,checkAvailability:checkPropertyAvailability};
 const input={guestToken:b.guestToken!,checkInDate:"2027-02-13",checkOutDate:"2027-02-17"};
 const p=await previewManualGuestReduction(input,deps);
 assert.equal(p.differenceCents,-5000);assert.equal(p.reductionPolicy.currentNights,p.reductionPolicy.proposedNights);
 assert.equal(p.reductionPolicy.outcome,"HOST_APPROVAL_REQUIRED");assert.equal((p.reductionPolicy as any).reviewReason,"CHECKOUT_EARLIER_WITHOUT_REDUCED_NIGHTS");
 assert.equal(p.reductionPolicy.refundableReductionAmountCents,null);
 const data={...input,expectedFingerprint:p.fingerprint,clientRequestId:"manual-reduction-65",acceptNoRefundReduction:false};
 await assert.rejects(confirmManualGuestReduction({...data,acceptNoRefundReduction:true},deps),/EXPLICIT_CONSENT_REQUIRED/);
 const result=await confirmManualGuestReduction(data,deps);assert.equal(result.status,"HOST_APPROVAL_REQUIRED");assert.equal(result.refundConfirmedCents,0);
 assert.equal((await confirmManualGuestReduction(data,deps)).replayed,true);
 const row=await prisma.reservation.findUniqueOrThrow({where:{id:b.id}});
 assert.equal(row.checkIn.toISOString(),b.checkIn.toISOString());assert.equal(row.checkOut.toISOString(),b.checkOut.toISOString());
 assert.equal(Number(row.totalAmount),438);assert.equal(Number(row.amountCollected),438);
 assert.equal(await prisma.reservationModification.count({where:{reservationId:b.id}}),1);
 assert.equal(await prisma.$queryRawUnsafe('SELECT count(*)::int AS n FROM "ManualReservationPaymentRefund" WHERE "reservationId"=$1',b.id).then((x:any)=>x[0].n),0);
 await assert.rejects(prepareManualStripeCancellation(prisma,{organizationId:request.organizationId,reservationId:b.id,actor:"HOST",now:new Date("2027-01-02"),commit:{reason:"Pending reduction"}}),/ACTIVE_RESERVATION_MODIFICATION_EXISTS/);
 assert.equal((await manualGuestReductionOptions(input.guestToken,deps)).status,"HOST_APPROVAL_REQUIRED");
});

import {approveManualReduction,declineManualReduction,readManualReductionStatus,processManualReductionRefund,reconcileManualReductionOperations,handleVerifiedManualReductionRefundEvent} from "../src/services/manual-reservation-reduction-refund";
import {createDashboardManualReductionRouter} from "../src/routes/dashboard.manual-reduction.routes";
import {createPublicManualReductionRouter} from "../src/routes/public.manual-reduction.routes";
import {withdrawManualGuestReduction} from "../src/services/manual-reservation-date-change.service";
async function pendingReductionFixture(n:number){
 const {request,prop}=await confirmedFixture(n,true);
 await processManualPaidActivation(prisma,{async finishCore(){},async confirmGuest(){return "NO_EMAIL";},async dispatchCleaning(){return "NO_PENDING";},async audit(){}},request.id);
 const b=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});assert.ok(b.guestToken);
 const deps={prisma,now:()=>new Date("2027-01-02"),calculatePricing:async()=>({totalAmount:388,nights:4,currency:"usd",nightlySubtotal:350,cleaningFee:30,taxesTotal:8}) as any,
  reconcile:async()=>{throw Error("NO_EXTERNAL_EFFECTS")},persistChannexIntent:persistChannexAriReservationIntent,checkAvailability:checkPropertyAvailability};
 const input={guestToken:b.guestToken!,checkInDate:"2027-02-13",checkOutDate:"2027-02-17"};
 const q=await previewManualGuestReduction(input,deps);
 const decision=await confirmManualGuestReduction({...input,expectedFingerprint:q.fingerprint,clientRequestId:"manual-reduction-"+n,acceptNoRefundReduction:false},deps);
 let providerStatus="pending",creates=0,refund:Stripe.Refund|undefined;
 const stripe={paymentIntents:{async retrieve(id:string,_p:unknown,o:any){assert.equal(id,b.stripePaymentIntentId);assert.equal(o.stripeAccount,request.accountId);
   return {id,livemode:false,currency:"usd",status:"succeeded",amount:43800,amount_received:43800,
    metadata:{flow:"manual_reservation_payment",requestId:request.id,organizationId:request.organizationId,propertyId:prop.id},
    latest_charge:{id:"ch_fixture",livemode:false,payment_intent:id,currency:"usd",amount:43800,amount_refunded:refund&&providerStatus==="succeeded"?5000:0,paid:true,captured:true,disputed:false,status:"succeeded"}} as Stripe.PaymentIntent;}},
  refunds:{async list(){return {data:refund?[{...refund,status:providerStatus}]:[],has_more:false} as unknown as Stripe.ApiList<Stripe.Refund>;},
   async create(p:Stripe.RefundCreateParams,o:Stripe.RequestOptions){creates++;assert.equal(o.stripeAccount,request.accountId);assert.equal(p.payment_intent,b.stripePaymentIntentId);
    assert.equal(p.amount,5000);assert.equal(p.refund_application_fee,false);assert.equal(p.metadata?.flow,"manual_reservation_reduction_refund");
    refund={id:"re_reduction_"+n,object:"refund",payment_intent:p.payment_intent,currency:"usd",amount:p.amount,metadata:p.metadata,status:providerStatus} as Stripe.Refund;return refund;},
   async retrieve(id:string,_p:Stripe.RefundRetrieveParams,o:Stripe.RequestOptions){assert.equal(o.stripeAccount,request.accountId);assert.equal(id,refund?.id);return {...refund!,status:providerStatus,...(providerStatus==="failed"?{failure_reason:"charge_for_pending_refund_disputed"}:{})} as Stripe.Refund;}}};
 const approval={organizationId:request.organizationId,reservationId:b.id,modificationId:decision.reference,requestedByRole:"ORG_ADMIN",requestedByUserId:"fixture-admin",expectedRefundCents:5000,now:new Date("2027-01-02"),live:false};
 return {request,prop,b,deps,input,q,decision,stripe,approval,getCreates:()=>creates,getRefund:()=>refund!,setProviderStatus:(x:string)=>{providerStatus=x;}};
}
test("host approval commits reviewed dates and separate 50 dollar refund; pending is not refunded, replay safe, guest cancellation does not subtract prior reduction twice",async()=>{
 const f=await pendingReductionFixture(66);
 await assert.rejects(approveManualReduction(prisma,f.stripe,{...f.approval,requestedByRole:"MEMBER"}),/APPROVAL_REQUIRED/);
 await assert.rejects(approveManualReduction(prisma,f.stripe,{...f.approval,organizationId:"unrelated"}),/NOT_AVAILABLE/);
 await assert.rejects(approveManualReduction(prisma,f.stripe,{...f.approval,expectedRefundCents:4900}),/APPROVAL_CHANGED/);
 const before=await prisma.reservation.findUniqueOrThrow({where:{id:f.b.id}});assert.equal(Number(before.totalAmount),438);assert.equal(f.getCreates(),0);
 const approval=await approveManualReduction(prisma,f.stripe,f.approval);assert.equal(approval.replayed,false);
 assert.equal((await approveManualReduction(prisma,f.stripe,f.approval)).replayed,true);
 const changed=await prisma.reservation.findUniqueOrThrow({where:{id:f.b.id}});assert.equal(changed.checkIn.toISOString(),"2027-02-13T20:00:00.000Z");assert.equal(changed.checkOut.toISOString(),"2027-02-17T15:00:00.000Z");
 assert.equal(Number(changed.totalAmount),388);assert.equal(Number(changed.amountCollected),438);assert.equal(changed.paymentState,"PAID");
 assert.equal(f.getCreates(),0);let reconciles=0;
 await reconcileManualReductionOperations(prisma,f.decision.reference,async id=>{assert.equal(id,f.b.id);reconciles++;});
 await reconcileManualReductionOperations(prisma,f.decision.reference,async()=>{reconciles++;});assert.equal(reconciles,1);
 const pending=await processManualReductionRefund(prisma,f.stripe,f.decision.reference);
 assert.equal(pending.state,"PENDING");assert.equal(pending.confirmed,0);assert.equal(pending.outstanding,5000);
 assert.equal((await readManualReductionStatus(prisma,f.request.organizationId,f.b.id))?.refund?.confirmedCents,0);
 await processManualReductionRefund(prisma,f.stripe,f.decision.reference);assert.equal(f.getCreates(),1);
 await assert.rejects(prepareManualStripeCancellation(prisma,{organizationId:f.request.organizationId,reservationId:f.b.id,actor:"HOST",now:new Date("2027-01-03"),balanceProvider:{stripe:f.stripe,live:false}}),/BALANCE_REVIEW_REQUIRED/);
 f.setProviderStatus("succeeded");const done=await processManualReductionRefund(prisma,f.stripe,f.decision.reference);
 assert.equal(done.state,"SUCCEEDED");assert.equal(done.confirmed,5000);assert.equal(f.getCreates(),1);
 assert.equal((await manualGuestReductionOptions(f.input.guestToken,f.deps)).refund?.confirmedCents,5000);
 const current=await prisma.reservation.findUniqueOrThrow({where:{id:f.b.id}});
 assert.equal(current.paymentState,"PAID");assert.equal(Number(current.amountCollected),438);
 const decision=await prepareManualStripeCancellation(prisma,{organizationId:f.request.organizationId,reservationId:f.b.id,actor:"GUEST",now:new Date("2027-01-03"),commit:{reason:"Guest cancellation after approved reduction"},balanceProvider:{stripe:f.stripe,live:false}});
 const calculated=evaluateCancellationPolicy({snapshot:current.cancellationPolicySnapshot as any,checkIn:current.checkIn,totalAmount:current.totalAmount,pricingBreakdown:current.pricingBreakdown,requestedAt:new Date("2027-01-03"),actor:"GUEST"});
 assert.equal((await getManualStripeCancellationStatus(prisma,f.b.id,f.request.organizationId))?.amountDueCents,calculated.refundAmountCents);
 assert.ok(calculated.refundAmountCents>0);assert.equal(f.getCreates(),1);
});

test("approved reduction refund success then failure is separately visible, no repeat date application and no replacement refund",async()=>{
 const f=await pendingReductionFixture(67);await approveManualReduction(prisma,f.stripe,f.approval);
 f.setProviderStatus("succeeded");assert.equal((await processManualReductionRefund(prisma,f.stripe,f.decision.reference)).state,"SUCCEEDED");
 const before=await prisma.reservation.findUniqueOrThrow({where:{id:f.b.id}});
 f.setProviderStatus("failed");
 const hint={...f.getRefund(),status:"failed"};
 const event={id:"evt_reduction_failed_67",type:"refund.failed",account:f.request.accountId,livemode:false,data:{object:hint}} as Stripe.Event;
 assert.equal(await handleVerifiedManualReductionRefundEvent(prisma,f.stripe,{...event,account:"acct_foreign"},false),"IGNORED");
 assert.equal(await handleVerifiedManualReductionRefundEvent(prisma,f.stripe,event,false),"REVIEW");
 assert.equal((await readManualReductionStatus(prisma,f.request.organizationId,f.b.id))?.refund?.confirmedCents,0);
 await processManualReductionRefund(prisma,f.stripe,f.decision.reference);
 assert.equal(f.getCreates(),1);
 await assert.rejects(prepareManualStripeCancellation(prisma,{organizationId:f.request.organizationId,reservationId:f.b.id,actor:"HOST",now:new Date("2027-01-03"),balanceProvider:{stripe:f.stripe,live:false}}),/BALANCE_REVIEW_REQUIRED/);
 const after=await prisma.reservation.findUniqueOrThrow({where:{id:f.b.id}});assert.deepEqual(after,before);
 assert.equal(await prisma.reservationModification.count({where:{reservationId:f.b.id}}),1);
});

test("withdraw or decline pending review preserves original dates and money, no refund",async()=>{
 const f=await pendingReductionFixture(68);
 const result=await withdrawManualGuestReduction(f.input.guestToken,f.decision.reference,f.deps);
 assert.equal(result.status,"CANCELLED");assert.equal((await withdrawManualGuestReduction(f.input.guestToken,f.decision.reference,f.deps)).status,"CANCELLED");
 assert.equal(await readManualReductionStatus(prisma,f.request.organizationId,f.b.id),null);
 const f2=await pendingReductionFixture(69);
 assert.equal((await declineManualReduction(prisma,f2.approval)).status,"CANCELLED");
 await assert.rejects(approveManualReduction(prisma,f2.stripe,f2.approval),/APPROVAL_CHANGED/);
 for(const x of [f,f2]){
  const r=await prisma.reservation.findUniqueOrThrow({where:{id:x.b.id}});
  assert.equal(r.checkIn.toISOString(),x.b.checkIn.toISOString());assert.equal(Number(r.amountCollected),438);assert.equal(x.getCreates(),0);
 }
});

test("mounted guest review + authenticated host approval + signed Connect refund events preserve scope and single refund",async()=>{
 const f=await pendingReductionFixture(70);let calls=0,issuance=true,scope=true;
 const app=express(),secret="whsec_manual_reduction_70";
 const oldSecret=process.env.STRIPE_WEBHOOK_SECRET;process.env.STRIPE_WEBHOOK_SECRET=secret;
 const oldRetrieve=stripeSdk.refunds.retrieve;
 stripeSdk.refunds.retrieve=(async(id:string,p:Stripe.RefundRetrieveParams,o:Stripe.RequestOptions)=>{calls++;return f.stripe.refunds.retrieve(id,p,o);}) as typeof oldRetrieve;
 registerStripeWebhook(app);
 app.use(express.json(),createPublicManualReductionRouter(f.deps,()=>issuance,()=>true,id=>scope&&id===f.prop.id));
 app.use(createDashboardManualReductionRouter({prisma,stripe:f.stripe,enabled:()=>true,now:()=>f.approval.now,live:()=>false,reconcile:async()=>{},
   auth:(r,_s,next)=>{(r as any).user={id:"fixture-admin",orgId:r.header("x-org")??f.request.organizationId,role:r.header("x-role")??"ORG_ADMIN"};next();}}));
 const server=app.listen(0,"127.0.0.1");await new Promise<void>(resolve=>server.once("listening",resolve));const port=(server.address() as {port:number}).port;
 function post(method:string,path:string,data?:unknown,headers:Record<string,string>={}):Promise<{status:number;body:any}>{
  const payload=data===undefined?"":JSON.stringify(data);
  return new Promise((resolve,reject)=>{const req=httpRequest({hostname:"127.0.0.1",port,path,method,headers:{"Content-Type":"application/json","Content-Length":Buffer.byteLength(payload),...headers}},res=>{
    const chunks:Buffer[]=[];res.on("data",x=>chunks.push(x));res.on("end",()=>{const body=Buffer.concat(chunks).toString();try{resolve({status:res.statusCode!,body:JSON.parse(body)});}catch{resolve({status:res.statusCode!,body});}});});req.on("error",reject);req.end(payload);});
 }
 const gp="/manage/"+encodeURIComponent(f.input.guestToken)+"/manual-reduction",hp="/api/dashboard/reservations/"+f.b.id+"/manual-stripe-reduction";
 try{
  assert.equal((await post("GET","/manage/not_the_guest/manual-reduction")).status,404);
  const initial=await post("GET",gp);assert.equal(initial.body.status,"HOST_APPROVAL_REQUIRED");
  scope=false;
  // Existing review remains manageable outside the pilot; new previews and
  // confirmation are denied with the authoritative guest-token property.
  assert.equal((await post("GET",gp)).body.status,"HOST_APPROVAL_REQUIRED");
  assert.equal((await post("POST",gp+"/preview",{checkInDate:f.input.checkInDate,checkOutDate:f.input.checkOutDate})).status,404);
  assert.equal((await post("POST",gp+"/confirm",{checkInDate:f.input.checkInDate,checkOutDate:f.input.checkOutDate,
    expectedFingerprint:f.q.fingerprint,clientRequestId:"outside-pilot-70",acceptNoRefundReduction:false})).status,404);
  assert.equal(await prisma.reservationModification.count({where:{reservationId:f.b.id}}),1);
  scope=true;issuance=false;
  const paused=await post("GET",gp);assert.equal(paused.status,200);assert.equal(paused.body.status,"HOST_APPROVAL_REQUIRED");assert.equal(paused.body.available,false);
  assert.equal((await post("POST",gp+"/preview",{checkInDate:f.input.checkInDate,checkOutDate:f.input.checkOutDate})).status,404);
  assert.equal((await post("POST",gp+"/confirm",{})).status,404);
  assert.equal((await post("POST",gp+"/withdraw",{reference:f.decision.reference})).status,200);
  issuance=true;
  const preview=await post("POST",gp+"/preview",{checkInDate:f.input.checkInDate,checkOutDate:f.input.checkOutDate});
  assert.equal(preview.status,200,JSON.stringify(preview.body));
  const guest=await post("POST",gp+"/confirm",{checkInDate:f.input.checkInDate,checkOutDate:f.input.checkOutDate,
    expectedFingerprint:preview.body.preview.fingerprint,clientRequestId:"http-reduction-70",acceptNoRefundReduction:false});
  assert.equal(guest.status,200);assert.equal(guest.body.status,"HOST_APPROVAL_REQUIRED");
  issuance=false; // existing host approval and signed refund readback must survive pause
  const approval={reference:guest.body.reference,expectedRefundCents:5000};
  assert.equal((await post("POST",hp+"/approve",approval,{"x-role":"MEMBER"})).status,403);
  assert.equal((await post("POST",hp+"/approve",approval,{"x-org":"unrelated"})).status,404);
  const ok=await post("POST",hp+"/approve",approval);assert.equal(ok.status,200,JSON.stringify(ok.body));assert.equal(ok.body.status.refund.confirmedCents,0);assert.equal(ok.body.status.refund.outstandingCents,5000);
  assert.equal(f.getCreates(),1);
  assert.equal((await post("POST",hp+"/approve",approval)).status,200);assert.equal(f.getCreates(),1);
  const event=(id:string,type:string,account=f.request.accountId)=>({id,object:"event",type,account,livemode:false,created:Math.floor(Date.now()/1000),data:{object:f.getRefund()}});
  const signed=(e:any,valid=true)=>post("POST","/webhooks/stripe",e,{"Stripe-Signature":stripeSdk.webhooks.generateTestHeaderString({payload:JSON.stringify(e),secret:valid?secret:"whsec_wrong"})});
  f.setProviderStatus("succeeded");
  assert.equal((await signed(event("evt_manual_reduction_invalid_70","refund.updated"),false)).status,400);
  assert.equal((await signed(event("evt_manual_reduction_other_70","refund.updated","acct_other"))).status,200);assert.equal(calls,0);
  assert.equal((await signed(event("evt_manual_reduction_success_70","refund.updated"))).status,200);
  const success=await post("GET",hp);assert.equal(success.body.status.refund.confirmedCents,5000);assert.equal(success.body.status.refund.state,"SUCCEEDED");
  f.setProviderStatus("failed");
  assert.equal((await signed(event("evt_manual_reduction_failure_70","refund.failed"))).status,200);
  const failure=await post("GET",hp);assert.equal(failure.body.status.refund.confirmedCents,0);assert.equal(failure.body.status.refund.state,"REVIEW");
  assert.equal(f.getCreates(),1);
 }finally{stripeSdk.refunds.retrieve=oldRetrieve;if(oldSecret)process.env.STRIPE_WEBHOOK_SECRET=oldSecret;else delete process.env.STRIPE_WEBHOOK_SECRET;await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

import {readManualNoRefundOperation,reconcileManualNoRefundOperation} from "../src/services/manual-reservation-reduction-refund";
test("confirmed no-refund reduction keeps durable operational review and the same consent after a reconciliation error",async()=>{
 const {request,prop}=await confirmedFixture(71,true);
 await processManualPaidActivation(prisma,{async finishCore(){},async confirmGuest(){return "NO_EMAIL";},async dispatchCleaning(){return "NO_PENDING";},async audit(){}},request.id);
 const b=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});assert.ok(b.guestToken);
 let attempts=0;
 const deps={prisma,now:()=>new Date("2027-01-02"),calculatePricing:async()=>({totalAmount:388,nights:3,currency:"usd",nightlySubtotal:350,cleaningFee:30,taxesTotal:8}) as any,
  reconcile:async()=>{attempts++;throw Error("fixture lost reconciliation");},persistChannexIntent:persistChannexAriReservationIntent,checkAvailability:checkPropertyAvailability};
 const input={guestToken:b.guestToken!,checkInDate:"2027-02-14",checkOutDate:"2027-02-17"};
 const p=await previewManualGuestReduction(input,deps);
 const decision={...input,expectedFingerprint:p.fingerprint,clientRequestId:"manual-reduction-71",acceptNoRefundReduction:true};
 const applied=await confirmManualGuestReduction(decision,deps);assert.equal(applied.status,"APPLIED");assert.equal(applied.reconciliationNeedsReview,true);
 assert.equal(await readManualNoRefundOperation(prisma,applied.reference),"REVIEW");
 const again=await confirmManualGuestReduction(decision,deps);assert.equal(again.replayed,true);assert.equal(again.operationsState,"REVIEW");
 assert.equal(await reconcileManualNoRefundOperation(prisma,applied.reference,async()=>{attempts++;}),"REVIEW");
 assert.equal(attempts,1);
 const r=await prisma.reservation.findUniqueOrThrow({where:{id:b.id}});assert.equal(r.checkOut.toISOString(),"2027-02-17T15:00:00.000Z");
 assert.equal(Number(r.amountCollected),438);assert.equal(r.paymentState,"PAID");
 // Simulate a commit-before-claim interruption on the same synthetic record
 // and observe one safe claimant, without making a physical device request.
 await prisma.$executeRawUnsafe('UPDATE "ManualReservationNoRefundActivation" SET "state"=\'PENDING\' WHERE "modificationId"=$1',applied.reference);
 const states=await Promise.all([reconcileManualNoRefundOperation(prisma,applied.reference,async()=>{attempts++;}),reconcileManualNoRefundOperation(prisma,applied.reference,async()=>{attempts++;})]);
 assert.ok(states.includes("DONE"));assert.equal(attempts,2);assert.equal(await readManualNoRefundOperation(prisma,applied.reference),"DONE");
});

test("no frozen restriction on true shorter stay means host review, not automatic difference refund",async()=>{
 const {request,prop}=await confirmedFixture(72,true,true,[]);
 await processManualPaidActivation(prisma,{async finishCore(){},async confirmGuest(){return "NO_EMAIL";},async dispatchCleaning(){return "NO_PENDING";},async audit(){}},request.id);
 const b=await prisma.reservation.findFirstOrThrow({where:{propertyId:prop.id}});assert.ok(b.guestToken);
 assert.deepEqual((b.cancellationPolicySnapshot as any).nonRefundableScenarios,[]);
 // Changing today's host settings does not rewrite the frozen original terms.
 await prisma.propertyCancellationPolicy.updateMany({where:{propertyId:prop.id},data:{nonRefundableScenarios:["REDUCED_NIGHTS"]}});
 const p=await previewManualGuestReduction({guestToken:b.guestToken!,checkInDate:"2027-02-14",checkOutDate:"2027-02-17"},
  {prisma,now:()=>new Date("2027-01-02"),calculatePricing:async()=>({totalAmount:388,nights:3,currency:"usd"}) as any,
  reconcile:async()=>{throw Error("NO_WRITE")},persistChannexIntent:persistChannexAriReservationIntent,checkAvailability:checkPropertyAvailability});
 assert.equal(p.reductionPolicy.outcome,"HOST_APPROVAL_REQUIRED");assert.equal(p.reductionPolicy.refundableReductionAmountCents,null);
 assert.equal(p.differenceCents,-5000);assert.equal(await prisma.reservationModification.count({where:{reservationId:b.id}}),0);
});

import {handleVerifiedManualPaymentEvent as handleAdjustedPaymentEvent} from "../src/services/manual-reservation-payment.stripe";
async function adjustedFixture(n:number){
 const f=await pendingReductionFixture(n);
 await approveManualReduction(prisma,f.stripe,f.approval);
 await reconcileManualReductionOperations(prisma,f.decision.reference,async()=>{});
 const pending=await processManualReductionRefund(prisma,f.stripe,f.decision.reference);
 assert.equal(pending.state,"PENDING");
 let b=await prisma.reservation.findUniqueOrThrow({where:{id:f.b.id}});
 const deps={...f.deps,now:()=>new Date(),calculatePricing:async()=>({totalAmount:438,nights:4,currency:"usd",nightlySubtotal:400,cleaningFee:30,taxesTotal:8}) as any};
 const input={organizationId:f.request.organizationId,requestedByRole:"ORG_ADMIN",reservationId:b.id,checkInDate:"2027-02-14",checkOutDate:"2027-02-18",expectedReservationUpdatedAt:b.updatedAt.toISOString(),expectedProposedTotalAmount:438,clientRequestId:"adjusted-change-"+n};
 const provider={stripe:f.stripe,live:false};
 await assert.rejects(startPaidManualDateIncreaseByHost(input,canonicalManualPaymentPorts,deps,provider),/not eligible/);
 f.setProviderStatus("succeeded");assert.equal((await processManualReductionRefund(prisma,f.stripe,f.decision.reference)).state,"SUCCEEDED");
 b=await prisma.reservation.findUniqueOrThrow({where:{id:f.b.id}});
 input.expectedReservationUpdatedAt=b.updatedAt.toISOString();
 await assert.rejects(startPaidManualDateIncreaseByHost(input,canonicalManualPaymentPorts,deps),/BALANCE_REVIEW_REQUIRED/);
 const change=await startPaidManualDateIncreaseByHost(input,canonicalManualPaymentPorts,deps,provider);
 assert.equal(change.amountCents,5000);assert.equal((change.quote as any).settledReductionBasis.grossCents,43800);
 let session:Stripe.Checkout.Session|undefined,creates=0;
 const olderPI=f.stripe.paymentIntents.retrieve,olderList=f.stripe.refunds.list;
 const newIntent="pi_"+change.id;
 const stripe:StripePort={...f.stripe,checkout:{sessions:{
  async create(params,opts){assert.equal(opts.stripeAccount,f.request.accountId);assert.equal(params.line_items?.[0].price_data?.unit_amount,5000);assert.match(params.custom_text?.submit?.message??"",/Al pagar, aceptas/);
   assert.match(params.custom_text?.after_submit?.message??"",/Pago adicional/);creates++;
   session={id:"cs_"+change.id,livemode:false,mode:"payment",status:"open",payment_status:"unpaid",amount_total:5000,currency:"usd",
      client_reference_id:change.id,metadata:params.metadata,custom_text:params.custom_text,expires_at:params.expires_at,url:"https://checkout.stripe.com/c/pay/fixture-adjusted"} as Stripe.Checkout.Session;return session;},
  async retrieve(){return session!;}
 }},paymentIntents:{async retrieve(id,p,o){
  if(id!==newIntent)return olderPI(id,p,o);
  assert.equal(o.stripeAccount,f.request.accountId);
  return {id,livemode:false,currency:"usd",status:"succeeded",amount:5000,amount_received:5000,metadata:{flow:"manual_reservation_payment",requestId:change.id,organizationId:f.request.organizationId,propertyId:f.prop.id},
   latest_charge:{id:"ch_"+id,livemode:false,payment_intent:id,currency:"usd",amount:5000,amount_refunded:0,paid:true,captured:true,disputed:false,status:"succeeded"}} as Stripe.PaymentIntent;
 }},refunds:{async list(p,o){return p.payment_intent===newIntent?({data:[],has_more:false} as unknown as Stripe.ApiList<Stripe.Refund>):olderList();}}};
 const linkInput={db,ports:canonicalManualPaymentPorts,stripe,requestId:change.id,organizationId:f.request.organizationId,live:false,appOrigin:"https://app.pin-ngo.com/",now:new Date()};
 const pay=()=>{session={...session!,status:"complete",payment_status:"paid",payment_intent:newIntent};return {id:"evt_adjusted"+n,type:"checkout.session.completed",account:f.request.accountId,livemode:false,data:{object:session}} as Stripe.Event;};
 return {f,b,change,provider,stripe,linkInput,pay,getCreates:()=>creates};
}
test("settled $50 reduction followed by $50 increase retains gross $488 and net $438, same stay, verified webhook and exact cancellation",async()=>{
 const x=await adjustedFixture(74);
 assert.equal((await getPaymentLink(x.linkInput)).kind,"LINK");
 assert.equal((await getPaymentLink(x.linkInput)).kind,"LINK");assert.equal(x.getCreates(),1);
 const prior=await prisma.reservation.findUniqueOrThrow({where:{id:x.b.id}});assert.equal(Number(prior.totalAmount),388);
 const event=x.pay();const r=await handleAdjustedPaymentEvent({db,ports:canonicalManualPaymentPorts,stripe:x.stripe,event,live:false});
 assert.equal(r.decision?.action,"FINALIZE_ATOMICALLY");
 assert.equal((await handleAdjustedPaymentEvent({db,ports:canonicalManualPaymentPorts,stripe:x.stripe,event,live:false})).decision?.action,"NOOP");
 const current=await prisma.reservation.findUniqueOrThrow({where:{id:x.b.id}});
 assert.equal(Number(current.totalAmount),438);assert.equal(Number(current.amountCollected),488);
 assert.equal(current.stripePaymentIntentId,x.b.stripePaymentIntentId);assert.equal(current.checkIn.toISOString(),"2027-02-14T20:00:00.000Z");
 assert.equal(await prisma.reservation.count({where:{propertyId:x.f.prop.id}}),1);
 await processManualPaidDateChangeActivation(prisma,x.change.id,async()=>{});
 const cancellation=await prepareManualStripeCancellation(prisma,{organizationId:x.f.request.organizationId,reservationId:x.b.id,actor:"HOST",now:new Date(),commit:{reason:"Fixture post-reduction cancellation"},balanceProvider:{stripe:x.stripe,live:false}});
 assert.equal(cancellation.refund?.amountCents,43800);
 const legs=await prisma.$queryRawUnsafe<{amountCents:number}[]>('SELECT "amountCents" FROM "ManualReservationPaymentRefundLeg" WHERE "requestId"=$1',x.f.request.id);
 assert.deepEqual(legs.map(l=>l.amountCents).sort((a,b)=>a-b),[5000,38800]);assert.equal(x.f.getCreates(),1);
});
test("reversal of prior settled reduction before subsequent charge stops fulfillment for review, no duplicate reservation or date change",async()=>{
 const x=await adjustedFixture(73);
 x.f.setProviderStatus("failed");
 await assert.rejects(getPaymentLink(x.linkInput),/BALANCE_REVIEW_REQUIRED/);assert.equal(x.getCreates(),0);
 x.f.setProviderStatus("succeeded");assert.equal((await getPaymentLink(x.linkInput)).kind,"LINK");
 x.f.setProviderStatus("failed");
 const result=await handleAdjustedPaymentEvent({db,ports:canonicalManualPaymentPorts,stripe:x.stripe,event:x.pay(),live:false});
 assert.equal(result.decision?.action,"REVIEW");assert.equal((result.decision as any)?.reason,"PREVIOUS_REFUND_BALANCE_NOT_VERIFIED");
 const current=await prisma.reservation.findUniqueOrThrow({where:{id:x.b.id}});
 assert.equal(Number(current.totalAmount),388);assert.equal(Number(current.amountCollected),438);assert.equal(current.checkIn.toISOString(),x.b.checkIn.toISOString());
 assert.equal(await prisma.reservation.count({where:{propertyId:x.f.prop.id}}),1);assert.equal(await prisma.propertyBlockedDate.count({where:{propertyId:x.f.prop.id}}),1);
});

// Stripe accepted a single refund but the HTTP response never reaches the
// application. Time advances beyond any 24h idempotency retention; a new DB
// client models a restarted worker with no in-process retry memory.
async function lostReductionFixture(n:number,committed=true){
 const f=await pendingReductionFixture(n);
 await approveManualReduction(prisma,f.stripe,f.approval);
 let reconciles=0;
 await reconcileManualReductionOperations(prisma,f.decision.reference,async()=>{reconciles++;});
 const before=await prisma.reservation.findUniqueOrThrow({where:{id:f.b.id}});
 const create=f.stripe.refunds.create;
 let attempts=0,providerClock=0;
 f.setProviderStatus("succeeded");
 const stripe={...f.stripe,refunds:{...f.stripe.refunds,
  async create(p:Stripe.RefundCreateParams,o:Stripe.RequestOptions){
   attempts++;
   // If code submitted again after pruning the fake provider would accept a
   // second partial refund under the $438 cap. No fake idempotency cache.
   if(committed)await create(p,o);
   throw Error("FIXTURE_LOST_RESPONSE");
  },async list(p:Stripe.RefundListParams,o:Stripe.RequestOptions){
   assert.equal(p.payment_intent,f.b.stripePaymentIntentId);assert.equal(o.stripeAccount,f.request.accountId);assert.equal(p.limit,100);
   return f.stripe.refunds.list();
  }}};
 const first=await processManualReductionRefund(prisma,stripe,f.decision.reference);
 assert.equal(first.state,"REVIEW");assert.equal(first.legs[0].refundId,null);assert.equal(first.confirmed,0);assert.equal(attempts,1);
 providerClock+=26*60*60*1000;
 await prisma.$executeRawUnsafe(`UPDATE "ManualReservationReductionRefundLeg" SET "updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC'-INTERVAL '26 hours' WHERE "modificationId"=$1`,f.decision.reference);
 return {f,stripe,before,attempts:()=>attempts,reconciles:()=>reconciles,providerClock};
}

test("expired refund idempotency cache and worker restart recover a uniquely verified committed reduction without a second create",async()=>{
 const x=await lostReductionFixture(75);assert.ok(x.providerClock>24*60*60*1000);
 const restart=new PrismaClient();
 try{
  let readbacks=0;
  const actual=x.stripe.refunds.retrieve;
  const port={...x.stripe,refunds:{...x.stripe.refunds,async retrieve(id:string,p:Stripe.RefundRetrieveParams,o:Stripe.RequestOptions){readbacks++;return actual(id,p,o);}}};
  const recovered=await processManualReductionRefund(restart,port,x.f.decision.reference);
  assert.equal(recovered.state,"SUCCEEDED");assert.equal(recovered.confirmed,5000);assert.equal(recovered.legs[0].refundId,x.f.getRefund().id);assert.equal(readbacks,1);
  await processManualReductionRefund(restart,port,x.f.decision.reference);
  await reconcileManualReductionOperations(restart,x.f.decision.reference,async()=>{throw Error("DUPLICATE_OPERATION")});
  assert.equal(x.attempts(),1);assert.equal(x.f.getCreates(),1);assert.equal(x.reconciles(),1);
  assert.deepEqual(await restart.reservation.findUniqueOrThrow({where:{id:x.f.b.id}}),x.before);
  assert.equal(await restart.reservationModification.count({where:{reservationId:x.f.b.id}}),1);
  assert.equal(await restart.reservation.count({where:{propertyId:x.f.prop.id}}),1);
 }finally{await restart.$disconnect();}
});

test("uncertain reduction cannot bind unrelated, incomplete, multiple or foreign evidence; late exact event resolves same operation",async()=>{
 const x=await lostReductionFixture(76);
 const exact=x.f.getRefund();const unrelated={...exact,id:"re_other_same_amount",metadata:{other:"other"}} as Stripe.Refund;
 const restart=new PrismaClient();
 try{
  const options=(data:Stripe.Refund[],has_more=false)=>({...x.stripe,refunds:{...x.stripe.refunds,async list(p:Stripe.RefundListParams,o:Stripe.RequestOptions){assert.equal(p.payment_intent,x.f.b.stripePaymentIntentId);assert.equal(o.stripeAccount,x.f.request.accountId);return {data,has_more} as Stripe.ApiList<Stripe.Refund>;}}});
  for(const port of [options([unrelated]),options([exact],true),options([exact,{...exact,id:"re_duplicate_operation"}]),options([{...exact,payment_intent:"pi_other"}])]){
   const r=await processManualReductionRefund(restart,port,x.f.decision.reference);
   assert.equal(r.state,"REVIEW");assert.equal(r.confirmed,0);assert.equal(r.legs[0].refundId,null);
  }
  await assert.rejects(prepareManualStripeCancellation(restart,{organizationId:x.f.request.organizationId,reservationId:x.f.b.id,actor:"HOST",now:new Date("2027-01-03"),balanceProvider:{stripe:x.f.stripe,live:false}}),/BALANCE_REVIEW_REQUIRED/);
  const event={id:"evt_refund_late_76",type:"refund.created",account:x.f.request.accountId,livemode:false,data:{object:exact}} as Stripe.Event;
  assert.equal(await handleVerifiedManualReductionRefundEvent(restart,x.stripe,{...event,account:"acct_foreign"},false),"IGNORED");
  assert.equal(await handleVerifiedManualReductionRefundEvent(restart,options([exact,unrelated]),event,false),"SUCCEEDED");
  assert.equal(await handleVerifiedManualReductionRefundEvent(restart,x.stripe,event,false),"SUCCEEDED");
  assert.equal(x.attempts(),1);assert.equal(x.f.getCreates(),1);assert.deepEqual(await restart.reservation.findUniqueOrThrow({where:{id:x.f.b.id}}),x.before);
 }finally{await restart.$disconnect();}
});

test("lost response before provider commit remains review after pruning and does not submit a replacement",async()=>{
 const x=await lostReductionFixture(77,false);const restart=new PrismaClient();
 try{
  for(let i=0;i<2;i++){
   const r=await processManualReductionRefund(restart,x.stripe,x.f.decision.reference);
   assert.equal(r.state,"REVIEW");assert.equal(r.confirmed,0);assert.equal(r.legs[0].refundId,null);
  }
  assert.equal(x.attempts(),1);assert.equal(x.f.getCreates(),0);
  assert.deepEqual(await restart.reservation.findUniqueOrThrow({where:{id:x.f.b.id}}),x.before);
  assert.equal(await restart.reservationModification.count({where:{reservationId:x.f.b.id}}),1);
 }finally{await restart.$disconnect();}
});

import {recoverManualReductionRefunds} from "../src/services/manual-reservation-reduction-refund";
test("scheduled recovery discovers an aged unbound reduction after worker restart without a second provider create",async()=>{
 const x=await lostReductionFixture(78);const restart=new PrismaClient();
 try{
  // Actual scheduler entry; unrelated disposable rows do not get provider
  // evidence from this scoped fake. All external fetches are forbidden.
  await recoverManualReductionRefunds(restart,x.stripe,20);
  const s=await readManualReductionStatus(restart,x.f.request.organizationId,x.f.b.id);
  assert.equal(s?.refund?.state,"SUCCEEDED");assert.equal(s?.refund?.confirmedCents,5000);assert.equal(x.attempts(),1);assert.equal(x.f.getCreates(),1);
  assert.deepEqual(await restart.reservation.findUniqueOrThrow({where:{id:x.f.b.id}}),x.before);
 }finally{await restart.$disconnect();}
});

test("simultaneous refund-created/updated readbacks do not hold the parent lock while sibling receipt is persisted",async()=>{
 const f=await multiRefundFixture(79);
 await prepareManualStripeCancellation(prisma,{organizationId:f.request.organizationId,reservationId:f.b.id,actor:"HOST",now:new Date(),commit:{reason:"concurrent sandbox refund fixture"},balanceProvider:{stripe:f.stripe,live:false}});
 assert.equal((await processManualStripeCancellationRefund(prisma,f.stripe,f.request.id)).state,"PENDING");
 const retrieve=f.stripe.refunds.retrieve;
 const first=await retrieve("re_"+f.b.stripePaymentIntentId!,{}, {stripeAccount:f.request.accountId});
 assert.equal(first.status,"succeeded");
 let release!:()=>void,started!:()=>void,reads=0;
 const gate=new Promise<void>(r=>{release=r;});const startedBoth=new Promise<void>(r=>{started=r;});
 const eventPort={...f.stripe,refunds:{...f.stripe.refunds,async retrieve(id:string,p:Stripe.RefundRetrieveParams,o:Stripe.RequestOptions){
  assert.equal(id,first.id);if(++reads===2)started();await gate;return retrieve(id,p,o);
 }}};
 const event={id:"evt_concurrent_79",type:"refund.created",account:f.request.accountId,livemode:false,data:{object:{...first,object:"refund"}}} as Stripe.Event;
 const incoming=[handleVerifiedManualRefundEvent(prisma,eventPort,event,false),handleVerifiedManualRefundEvent(prisma,eventPort,{...event,id:"evt_concurrent_updated_79",type:"refund.updated"},false)];
 let worker:Promise<any>|undefined;let timer:NodeJS.Timeout|undefined;
 try{
  await Promise.race([startedBoth,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("EVENTS_HELD_PARENT_LOCK")),1500);})]);clearTimeout(timer);
  f.setSecondStatus("succeeded");worker=processManualStripeCancellationRefund(prisma,f.stripe,f.request.id);
  const settled=await Promise.race([worker,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("WORKER_BLOCKED_BY_PROVIDER_READBACK")),1500);})]);clearTimeout(timer);
  assert.equal(settled.state,"SUCCEEDED");
  assert.equal(await reconcileManualStripeRefundFinancialState(prisma,f.request.id),true);
 }finally{clearTimeout(timer);release();await Promise.allSettled(incoming);if(worker)await Promise.allSettled([worker]);}
 assert.deepEqual(await Promise.all(incoming),["NO_FAILURE","NO_FAILURE"]);
 assert.equal(reads,2);assert.equal(f.calls.get(f.b.stripePaymentIntentId!),1);assert.equal(f.calls.get(f.evidence.paymentIntentId!),1);
 const b=await prisma.reservation.findUniqueOrThrow({where:{id:f.b.id}});assert.equal(b.status,"CANCELLED");assert.equal(b.paymentState,"REFUNDED");assert.equal(Number(b.cancellationRefundAmount),538);
});

test("refund status reports coherent durable leg evidence even while a multi-payment parent summary lags",async()=>{
 const f=await multiRefundFixture(80);f.setSecondStatus("succeeded");
 await prepareManualStripeCancellation(prisma,{organizationId:f.request.organizationId,reservationId:f.b.id,actor:"HOST",now:new Date(),commit:{reason:"summary lag fixture"},balanceProvider:{stripe:f.stripe,live:false}});
 assert.equal((await processManualStripeCancellationRefund(prisma,f.stripe,f.request.id)).state,"SUCCEEDED");
 // Model the observed timing gap after provider receipts but before the
 // aggregate is committed; avoid mislabelling $538 confirmed as requested.
 await prisma.$executeRawUnsafe(`UPDATE "ManualReservationPaymentRefund" SET "state"='REQUESTED',"providerStatus"=NULL WHERE "requestId"=$1`,f.request.id);
 const status=await getManualStripeCancellationStatus(prisma,f.b.id,f.request.organizationId);
 assert.equal(status?.refundState,"SUCCEEDED");assert.equal(status?.providerStatus,"succeeded");assert.equal(status?.confirmedRefundCents,53800);assert.equal(status?.pendingRefundCents,0);
 assert.equal((await prisma.reservation.findUniqueOrThrow({where:{id:f.b.id}})).paymentState,"PAID");
 await processManualStripeCancellationRefund(prisma,f.stripe,f.request.id);
 assert.equal(await reconcileManualStripeRefundFinancialState(prisma,f.request.id),true);
 assert.equal(f.calls.get(f.b.stripePaymentIntentId!),1);assert.equal(f.calls.get(f.evidence.paymentIntentId!),1);
 assert.equal((await prisma.reservation.findUniqueOrThrow({where:{id:f.b.id}})).paymentState,"REFUNDED");
});
