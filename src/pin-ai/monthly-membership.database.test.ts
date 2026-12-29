import assert from "node:assert/strict";
import test from "node:test";
import {randomUUID} from "node:crypto";
import {PrismaClient} from "@prisma/client";
import {beginMonthlyPinAICheckout,enableIncludedHaasPinAI,reconcileMonthlyPinAISubscription,cancelMonthlyPinAI,stopMonthlyForTerminatedBase} from "./monthly-membership.service.js";
import {archiveWithMonthlyBillingGuard} from "./monthly-membership-lifecycle.js";
import {setPinAIOrganization,setPinAIProperty} from "../services/pin-ai-activation.service.js";
import {createMonthlyPinAIProvider} from "./monthly-membership.stripe-provider.js";
import {handleMonthlyPinAIStripeEvent} from "./monthly-membership.webhook.js";
import {commercialPinAIEnabled} from "./property-activation.js";
import {PIN_AI_MONTHLY_TERMS} from "./monthly-membership.policy.js";
import {PIN_AI_HAAS_INCLUDED_TERMS} from "./haas-inclusion.policy.js";
import {directPinAIFeeSnapshot} from "./hybrid-fee-evidence.service.js";
const enabled=process.env.PIN_AI_MONTHLY_DB_TEST==="true";
if(enabled){const url=new URL(process.env.DATABASE_URL??"http://missing");if(url.hostname!=="127.0.0.1"||url.pathname!=="/pin_ai_monthly_certification")throw Error("Isolated native DB only");}
const env={APP_URL:"https://app.example.invalid",STRIPE_SECRET_KEY:"sk_test_fixture_not_real",STRIPE_PRICE_PIN_AI_PROPERTY_MONTHLY:"price_ai",PIN_AI_MONTHLY_MEMBERSHIP_NEW_CHECKOUT_ENABLED:"true",PIN_AI_MONTHLY_MEMBERSHIP_ROUTING_ENABLED:"true",PIN_AI_HAAS_INCLUDED_ENABLED:"true",PIN_AI_PROPERTY_ACTIVATION_ENABLED:"true",PIN_AI_RESERVATION_FEE_RECORDING_ENABLED:"true",PIN_AI_HYBRID_BILLING_ENABLED:"true",PIN_AI_ALL_ORGANIZATIONS_ENABLED:"true"};
const price={id:"price_ai",active:true,livemode:false,currency:"usd",unit_amount:1000,type:"recurring",tax_behavior:"exclusive",billing_scheme:"per_unit",recurring:{interval:"month",interval_count:1,usage_type:"licensed"}};
const consent={expectedRevision:0,organizationRevision:1,acceptedTermsVersion:PIN_AI_MONTHLY_TERMS.version,language:"en"};

test("native Postgres: annual base and spare paid lock capacity survive actual independent Stripe-event processing, exact consent, idempotency, failure and cancellation",{skip:!enabled},async()=>{
 const db=new PrismaClient();const stamp=randomUUID();const o=await db.organization.create({data:{name:"Synthetic annual",pinAIEnabled:true,pinAIRevision:1}});const property=await db.property.create({data:{name:"Synthetic property",organizationId:o.id,status:"ACTIVE"}});const actor=await db.dashboardUser.create({data:{organizationId:o.id,role:"ORG_ADMIN",email:`${stamp}@example.invalid`,passwordHash:"synthetic"}});
 const base=await db.subscription.create({data:{organizationId:o.id,status:"ACTIVE",stripeSubscriptionId:"sub_base_"+stamp,stripeCustomerId:"cus_"+stamp,entitledLocks:2,stripeSubscriptionItemId:"si_base_"+stamp,currentPeriodStart:new Date(Date.now()-10000),currentPeriodEnd:new Date(Date.now()+365*86400000)}});
 const lock=await db.lock.create({data:{propertyId:property.id,ttlockLockId:987654321}});const reservation=await db.reservation.create({data:{propertyId:property.id,guestName:"Synthetic",source:"DIRECT_BOOKING",status:"ACTIVE",paymentState:"PAID",checkIn:new Date(Date.now()-1000),checkOut:new Date(Date.now()+86400000)}});
 const grant=await db.accessGrant.create({data:{lockId:lock.id,reservationId:reservation.id,type:"GUEST",method:"PASSCODE_TIMEBOUND",status:"SUSPENDED",startsAt:reservation.checkIn,endsAt:reservation.checkOut,lastError:"Blocked by billing: synthetic"}});
 let metadata:Record<string,string>={},paid=false,cancelled=false,overdue=false;const observedKeys:string[]=[];const start=Math.floor(Date.now()/1000)-60,end=start+30*86400;const line={price,quantity:1,period:{start,end},proration:false};
 const subId="sub_ai_"+stamp,invoiceId="in_ai_"+stamp;const sessionId="cs_ai_"+stamp;
 const sub=()=>({id:subId,livemode:false,customer:base.stripeCustomerId,status:cancelled?"canceled":overdue?"past_due":paid?"active":"incomplete",metadata,items:{data:[line]},cancel_at_period_end:cancelled,current_period_start:start,current_period_end:end,latest_invoice:invoiceId});
 const invoice=()=>({id:invoiceId,livemode:false,subscription:subId,customer:base.stripeCustomerId,status:paid?"paid":"open",paid,currency:"usd",amount_due:1000,amount_paid:paid?1000:0,charge:"ch_ai_"+stamp,payment_intent:"pi_ai_"+stamp,lines:{data:[line],has_more:false}});
 const stripe:any={prices:{retrieve:async()=>price},checkout:{sessions:{create:async(params:any,options:any)=>{metadata=params.metadata;observedKeys.push(options.idempotencyKey);return{id:sessionId,livemode:false,mode:"subscription",customer:base.stripeCustomerId,url:"https://checkout.stripe.com/c/pay/fixture"};}}},subscriptions:{retrieve:async(id:string)=>{assert.equal(id,subId);return sub();}},invoices:{retrieve:async()=>invoice()}};
 const provider=createMonthlyPinAIProvider(stripe,env,false);const who={id:actor.id,orgId:o.id};
 const checkoutEvent=()=>({type:"checkout.session.completed",livemode:false,data:{object:{id:sessionId,metadata,customer:base.stripeCustomerId,subscription:subId,mode:"subscription",status:"complete"}}} as any);
 const invoiceEvent=(type="invoice.paid")=>({type,livemode:false,data:{object:invoice()}} as any);
 try{
  const raced=await Promise.allSettled([beginMonthlyPinAICheckout(db,env,who,property.id,consent,provider),beginMonthlyPinAICheckout(db,env,who,property.id,consent,provider)]);assert.ok(raced.some(r=>r.status==="fulfilled"));assert.equal(await db.pinAIMonthlyMembership.count({where:{propertyId:property.id}}),1);
  await beginMonthlyPinAICheckout(db,env,who,property.id,consent,provider);assert.equal(new Set(observedKeys).size,1);
  assert.equal(await commercialPinAIEnabled(db,env,{organizationId:o.id,propertyId:property.id}),false);
  await handleMonthlyPinAIStripeEvent(db,stripe,checkoutEvent(),env);assert.equal((await db.pinAIMonthlyMembership.findUniqueOrThrow({where:{propertyId:property.id}})).state,"PAYMENT_PENDING");
  paid=true;await handleMonthlyPinAIStripeEvent(db,stripe,invoiceEvent(),env);
  const activated=await db.property.findUniqueOrThrow({where:{id:property.id}});assert.equal(activated.pinAITermsVersion,PIN_AI_MONTHLY_TERMS.version);assert.equal(activated.pinAIEnabled,true);assert.equal(await commercialPinAIEnabled(db,env,{organizationId:o.id,propertyId:property.id}),true);
  assert.deepEqual(await directPinAIFeeSnapshot(db,env,property.id,o.id),{});assert.equal(await db.pinAIReservationFee.count({where:{propertyId:property.id}}),0);
  await handleMonthlyPinAIStripeEvent(db,stripe,invoiceEvent(),env);assert.equal((await db.property.findUniqueOrThrow({where:{id:property.id}})).pinAIRevision,activated.pinAIRevision);
  paid=false;overdue=true;await handleMonthlyPinAIStripeEvent(db,stripe,invoiceEvent("invoice.payment_failed"),env);assert.equal(await commercialPinAIEnabled(db,env,{organizationId:o.id,propertyId:property.id}),true);
  // A risk event about an unrelated payment goes back to existing processing without provider reads.
  assert.equal(await handleMonthlyPinAIStripeEvent(db,stripe,{type:"charge.dispute.created",livemode:false,data:{object:{charge:"ch_other"}}} as any,env),false);
  cancelled=true;await handleMonthlyPinAIStripeEvent(db,stripe,{type:"customer.subscription.deleted",livemode:false,data:{object:sub()}} as any,env);assert.equal(await commercialPinAIEnabled(db,env,{organizationId:o.id,propertyId:property.id}),false);
  assert.deepEqual(await db.subscription.findUniqueOrThrow({where:{organizationId:o.id}}),base);assert.deepEqual(await db.accessGrant.findUniqueOrThrow({where:{id:grant.id}}),grant);
 }finally{await db.$disconnect();}
});

test("native Postgres: HaaS activated without Checkout, unrelated property not included and new reservation fee suppressed",{skip:!enabled},async()=>{
 const db=new PrismaClient(),stamp=randomUUID();const org=await db.organization.create({data:{name:"Synthetic HaaS",pinAIEnabled:true,pinAIRevision:1}});const property=await db.property.create({data:{name:"Installed HaaS",organizationId:org.id,status:"ACTIVE"}});const other=await db.property.create({data:{name:"Unrelated property",organizationId:org.id,status:"ACTIVE"}});
 const host=await db.dashboardUser.create({data:{organizationId:org.id,role:"ORG_ADMIN",email:`${stamp}@example.invalid`,passwordHash:"synthetic"}});const base=await db.subscription.create({data:{organizationId:org.id,status:"ACTIVE",stripeSubscriptionId:"sub_haas_"+stamp,stripeCustomerId:"cus_haas_"+stamp,entitledLocks:1}});const lock=await db.lock.create({data:{propertyId:property.id,ttlockLockId:987654322}});
 await db.pendingSignup.create({data:{email:`${stamp}@example.invalid`,passwordHash:"synthetic",organizationName:org.name,organizationId:org.id,status:"COMPLETED",stripeCustomerId:base.stripeCustomerId,stripeSubscriptionId:base.stripeSubscriptionId,metadata:{haasSelection:{plan:"haas",lock:"elite",termMonths:24},haasPayment:{status:"paid",sessionId:"cs_paid_"+stamp},haasInstallation:{status:"COMPLETED",lockId:lock.id}}}});
 try{
  const who={id:host.id,orgId:org.id},provider={checkout:async()=>{throw Error("unexpected Stripe write");}} as any;
  await assert.rejects(beginMonthlyPinAICheckout(db,env,who,property.id,consent,provider),/PIN_AI_HAAS_INCLUDED/);
  await assert.rejects(enableIncludedHaasPinAI(db,env,who,other.id,{...consent,acceptedTermsVersion:PIN_AI_HAAS_INCLUDED_TERMS.version}),/PIN_AI_HAAS_COVERAGE_NOT_CONFIRMED/);
  const historical=await db.pinAIMonthlyMembership.create({data:{organizationId:org.id,propertyId:property.id,state:"PAID",termsVersion:PIN_AI_MONTHLY_TERMS.version,acceptedBy:host.id,acceptedAt:new Date(),consentPropertyRevision:0,consentOrganizationRevision:1,stripeCustomerId:base.stripeCustomerId!,stripePriceId:"price_ai",stripeSubscriptionId:"sub_before_haas_"+stamp,stripeInvoiceId:"in_old_"+stamp}});
  await assert.rejects(enableIncludedHaasPinAI(db,env,who,property.id,{...consent,acceptedTermsVersion:PIN_AI_HAAS_INCLUDED_TERMS.version}),/PIN_AI_MONTHLY_MEMBERSHIP_REVIEW/);
  const terminal=await db.pinAIMonthlyMembership.update({where:{id:historical.id},data:{state:"CANCELED"}});
  await enableIncludedHaasPinAI(db,env,who,property.id,{...consent,acceptedTermsVersion:PIN_AI_HAAS_INCLUDED_TERMS.version});
  assert.deepEqual(await db.pinAIMonthlyMembership.findUniqueOrThrow({where:{id:terminal.id}}),terminal);
  assert.equal(await commercialPinAIEnabled(db,env,{organizationId:org.id,propertyId:property.id}),true);assert.deepEqual(await directPinAIFeeSnapshot(db,env,property.id,org.id),{});assert.equal(await db.pinAIMonthlyMembership.count({where:{organizationId:org.id}}),1);assert.deepEqual(await db.subscription.findUniqueOrThrow({where:{organizationId:org.id}}),base);
 }finally{await db.$disconnect();}
});

test("native PostgreSQL: two independent paid properties keep original consent across first organization enablement in both orders, but admin disable and changed consent fail closed",{skip:!enabled},async()=>{
 const db=new PrismaClient();
 try{for(const scenario of ["AB","BA","DISABLE","PROPERTY_CHANGE"]){
  const stamp=randomUUID(),org=await db.organization.create({data:{name:"Synthetic multi-property "+scenario,pinAIEnabled:false,pinAIRevision:0}});
  const who=await db.dashboardUser.create({data:{organizationId:org.id,role:"ORG_ADMIN",email:stamp+"@example.invalid",passwordHash:"synthetic"}});
  const actor={id:who.id,orgId:org.id},base=await db.subscription.create({data:{organizationId:org.id,status:"ACTIVE",stripeSubscriptionId:"sub_base_"+stamp,stripeCustomerId:"cus_"+stamp,entitledLocks:2}});
  const a=await db.property.create({data:{name:"A",organizationId:org.id,status:"ACTIVE"}}),b=await db.property.create({data:{name:"B",organizationId:org.id,status:"ACTIVE"}});
  const calls:string[]=[];
  const provider:any={checkout:async(scope:any)=>{calls.push(scope.id);return{id:"cs_"+scope.id,url:"https://checkout.stripe.com/c/pay/fixture"}},readSubscription:async(scope:any,id:string)=>{
   const start=Math.floor(Date.now()/1000)-60,end=start+2592000,line={price,quantity:1,period:{start,end},proration:false};
   return{subscription:{id,livemode:false,customer:base.stripeCustomerId,status:"active",metadata:{flow:"pin_ai_monthly_membership",membershipId:scope.id,membershipRevision:String(scope.revision),organizationId:org.id,propertyId:scope.propertyId},items:{data:[line]},cancel_at_period_end:false,current_period_start:start,current_period_end:end,latest_invoice:"in_"+scope.id},invoice:{id:"in_"+scope.id,livemode:false,subscription:id,customer:base.stripeCustomerId,status:"paid",paid:true,currency:"usd",amount_due:1000,amount_paid:1000,charge:"ch_"+scope.id,payment_intent:"pi_"+scope.id,lines:{data:[line],has_more:false}}};
  }};
  const initial={...consent,organizationRevision:0};
  await beginMonthlyPinAICheckout(db,env,actor,a.id,initial,provider);
  await beginMonthlyPinAICheckout(db,env,actor,b.id,initial,provider);
  const first=scenario==="BA"?b:a,second=scenario==="BA"?a:b;
  const get=(id:string)=>db.pinAIMonthlyMembership.findUniqueOrThrow({where:{propertyId:id}});
  const m1=await get(first.id);await reconcileMonthlyPinAISubscription(db,env,m1,"sub_"+m1.id,provider,false);
  assert.equal((await get(first.id)).state,"PAID");
  assert.equal((await db.organization.findUniqueOrThrow({where:{id:org.id}})).pinAIRevision,1);
  if(scenario==="DISABLE")await db.organization.update({where:{id:org.id},data:{pinAIEnabled:false,pinAIRevision:{increment:1}}});
  if(scenario==="PROPERTY_CHANGE")await db.property.update({where:{id:second.id},data:{pinAIRevision:{increment:1}}});
  if(scenario==="AB"||scenario==="BA"){
   const prior=await get(second.id);await beginMonthlyPinAICheckout(db,env,actor,second.id,{...initial,organizationRevision:1},provider);assert.equal((await get(second.id)).id,prior.id);assert.equal(new Set(calls).size,2);
  }
  const m2=await get(second.id);await reconcileMonthlyPinAISubscription(db,env,m2,"sub_"+m2.id,provider,false);
  const state=(await get(second.id)).state,enabled=(await db.property.findUniqueOrThrow({where:{id:second.id}})).pinAIEnabled;
  if(scenario==="AB"||scenario==="BA"){assert.equal(state,"PAID");assert.equal(enabled,true);}else{assert.equal(state,"PAID_REVIEW");assert.equal(enabled,false);}
  assert.deepEqual(await db.subscription.findUniqueOrThrow({where:{organizationId:org.id}}),base);
 }}finally{await db.$disconnect();}
});

test("native PostgreSQL: active or pending add-on prevents archive and org disable, confirmed expiry unlocks both without history deletion",{skip:!enabled},async()=>{
 const db=new PrismaClient(),stamp=randomUUID();
 try{
 const org=await db.organization.create({data:{name:"Synthetic guard",pinAIEnabled:true,pinAIRevision:1}});
 const p=await db.property.create({data:{name:"Synthetic guarded",organizationId:org.id,status:"ACTIVE"}});
 const who=await db.dashboardUser.create({data:{organizationId:org.id,email:stamp+"@example.invalid",passwordHash:"synthetic",role:"PLATFORM_ADMIN"}});
 const actor={id:who.id,orgId:org.id},base=await db.subscription.create({data:{organizationId:org.id,status:"ACTIVE",stripeSubscriptionId:"sub_base_"+stamp,stripeCustomerId:"cus_"+stamp,entitledLocks:1}});
 const row=await db.pinAIMonthlyMembership.create({data:{organizationId:org.id,propertyId:p.id,state:"CHECKOUT_PENDING",termsVersion:PIN_AI_MONTHLY_TERMS.version,acceptedBy:who.id,acceptedAt:new Date(),consentPropertyRevision:0,consentOrganizationRevision:1,stripeCustomerId:base.stripeCustomerId!,stripePriceId:"price_ai",stripeCheckoutSessionId:"cs_"+stamp}});
 await assert.rejects(archiveWithMonthlyBillingGuard(db,{organizationId:org.id,propertyId:p.id}),/PIN_AI_MONTHLY_BILLING_OPEN/);
 await assert.rejects(setPinAIOrganization(db,actor,org.id,{enabled:false,expectedRevision:1}),/PIN_AI_MONTHLY_BILLING_OPEN/);
 await assert.rejects(setPinAIProperty(db,env,actor,p.id,{enabled:false,expectedRevision:0,organizationRevision:1}),/PIN_AI_MONTHLY_BILLING_OPEN/);
 let closes=0;const provider:any={closeCheckout:async(scope:any,id:string)=>{assert.equal(scope.id,row.id);assert.equal(id,row.stripeCheckoutSessionId);closes++;return{kind:"expired"};},cancelAtRenewal:async()=>{throw Error("unexpected subscription mutation");}};
 assert.equal((await cancelMonthlyPinAI(db,env,actor,p.id,provider,false)).state,"CHECKOUT_EXPIRED");
 assert.equal(closes,1);assert.equal((await db.pinAIMonthlyMembership.findUniqueOrThrow({where:{id:row.id}})).stripeCheckoutSessionId,row.stripeCheckoutSessionId);
 assert.equal((await setPinAIOrganization(db,actor,org.id,{enabled:false,expectedRevision:1})).enabled,false);
 assert.equal((await archiveWithMonthlyBillingGuard(db,{organizationId:org.id,propertyId:p.id})).status,"ARCHIVED");
 assert.equal(await db.pinAIMonthlyMembership.count({where:{id:row.id}}),1);
 }finally{await db.$disconnect();}
});
test("native PostgreSQL: cancelled or unpaid base stops add-on billing; temporary recovery and mismatched base do not",{skip:!enabled},async()=>{
 const db=new PrismaClient();
 try{for(const terminalStatus of ["CANCELED","UNPAID"] as const){const stamp=randomUUID();
 const org=await db.organization.create({data:{name:"Synthetic terminal",pinAIEnabled:true,pinAIRevision:1}});
 const p=await db.property.create({data:{name:"Synthetic terminal property",organizationId:org.id,status:"ACTIVE"}});
 const who=await db.dashboardUser.create({data:{organizationId:org.id,email:stamp+"@example.invalid",passwordHash:"synthetic",role:"ORG_ADMIN"}});
 const base=await db.subscription.create({data:{organizationId:org.id,status:"PAST_DUE",stripeSubscriptionId:"sub_base_"+stamp,stripeCustomerId:"cus_"+stamp,entitledLocks:1}});
 const row=await db.pinAIMonthlyMembership.create({data:{organizationId:org.id,propertyId:p.id,state:"PAID",termsVersion:PIN_AI_MONTHLY_TERMS.version,acceptedBy:who.id,acceptedAt:new Date(),consentPropertyRevision:0,consentOrganizationRevision:1,stripeCustomerId:base.stripeCustomerId!,stripePriceId:"price_ai",stripeSubscriptionId:"sub_ai_"+stamp,stripeInvoiceId:"in_old_"+stamp,paidFrom:new Date(Date.now()-60000),paidThrough:new Date(Date.now()+86400000)}});
 let calls=0;
 const provider:any={cancelAtRenewal:async(scope:any,terminal:boolean)=>{assert.equal(scope.stripeSubscriptionId,row.stripeSubscriptionId);assert.equal(terminal,true);calls++;},readSubscription:async(scope:any,id:string)=>({subscription:{id,livemode:false,customer:base.stripeCustomerId,status:"canceled",metadata:{flow:"pin_ai_monthly_membership",membershipId:scope.id,membershipRevision:String(scope.revision),organizationId:org.id,propertyId:p.id},items:{data:[{price,quantity:1}]},cancel_at_period_end:false,latest_invoice:null},invoice:null})};
 const scope={organizationId:org.id,stripeSubscriptionId:base.stripeSubscriptionId!,stripeCustomerId:base.stripeCustomerId!};
 await stopMonthlyForTerminatedBase(db,env,scope,provider,false);assert.equal(calls,0);
 await db.subscription.update({where:{organizationId:org.id},data:{status:terminalStatus}});
 await stopMonthlyForTerminatedBase(db,env,{...scope,stripeSubscriptionId:"sub_other"},provider,false);assert.equal(calls,0);
 await stopMonthlyForTerminatedBase(db,env,scope,provider,false);assert.equal(calls,1);const saved=await db.pinAIMonthlyMembership.findUniqueOrThrow({where:{id:row.id}});assert.equal(saved.state,"CANCELED");assert.equal(saved.stripeInvoiceId,row.stripeInvoiceId);
 await stopMonthlyForTerminatedBase(db,env,scope,provider,false);assert.equal(calls,1);
 assert.equal((await db.subscription.findUniqueOrThrow({where:{organizationId:org.id}})).status,terminalStatus);
 // Recovered base does not resurrect the stopped add-on or create another
 // subscription. A fresh authorized checkout is required.
 await db.subscription.update({where:{organizationId:org.id},data:{status:"ACTIVE"}});
 await stopMonthlyForTerminatedBase(db,env,scope,provider,false);assert.equal(calls,1);
 assert.equal((await db.pinAIMonthlyMembership.findUniqueOrThrow({where:{id:row.id}})).state,"CANCELED");
 assert.equal((await db.pinAIMonthlyMembership.findUniqueOrThrow({where:{id:row.id}})).stripeInvoiceId,row.stripeInvoiceId);
 await assert.rejects(beginMonthlyPinAICheckout(db,env,{id:who.id,orgId:org.id},p.id,{},provider),/PIN_AI_MONTHLY_TERMS_REQUIRED/);
 }}finally{await db.$disconnect();}
});
