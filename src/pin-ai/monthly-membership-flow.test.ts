import assert from "node:assert/strict";import {test} from "node:test";
import {beginMonthlyPinAICheckout,enableIncludedHaasPinAI,cancelMonthlyPinAI} from "./monthly-membership.service.js";
import {createMonthlyPinAIProvider} from "./monthly-membership.stripe-provider.js";
import {handleMonthlyPinAIStripeEvent} from "./monthly-membership.webhook.js";
import {PIN_AI_MONTHLY_TERMS,PIN_AI_MONTHLY_SUBSCRIPTION_FLOW} from "./monthly-membership.policy.js";
import {PIN_AI_HAAS_INCLUDED_TERMS} from "./haas-inclusion.policy.js";
const env={APP_URL:"https://app.example.invalid",STRIPE_SECRET_KEY:"sk_test_fixture_not_real",STRIPE_PRICE_PIN_AI_PROPERTY_MONTHLY:"price_ai",PIN_AI_MONTHLY_MEMBERSHIP_NEW_CHECKOUT_ENABLED:"true",PIN_AI_MONTHLY_MEMBERSHIP_ROUTING_ENABLED:"true",PIN_AI_HAAS_INCLUDED_ENABLED:"true"};
const actor={id:"host",orgId:"org"};
const consent={expectedRevision:0,organizationRevision:1,acceptedTermsVersion:PIN_AI_MONTHLY_TERMS.version,language:"en"};
const price={id:"price_ai",active:true,livemode:false,currency:"usd",unit_amount:1000,type:"recurring",tax_behavior:"exclusive",billing_scheme:"per_unit",recurring:{interval:"month",interval_count:1,usage_type:"licensed"}};
function fixture(haas=false){
 const base={organizationId:"org",stripeSubscriptionId:"sub_annual",stripeCustomerId:"cus_base",status:"ACTIVE",entitledLocks:2,graceUntil:null,amount:59980};
 const property:any={id:"p1",organizationId:"org",pinAIRevision:0,pinAIEnabled:false,pinAITermsVersion:null,pinAIFeeExempt:false,isTestProperty:false,organization:{pinAIEnabled:true,pinAIRevision:1}};
 const membership:any={value:null};const calls:any[]=[];let metadata:Record<string,string>={};let paid=false;let canceled=false;
 const start=Math.floor(Date.now()/1000)-60,end=start+30*86400;
 const line={price,quantity:1,period:{start,end},proration:false};
 const invoice=()=>({id:"in_ai",livemode:false,subscription:"sub_ai",customer:"cus_base",status:paid?"paid":"open",paid,currency:"usd",amount_due:1000,amount_paid:paid?1000:0,lines:{data:[line],has_more:false}});
 const sub=()=>({id:"sub_ai",livemode:false,customer:"cus_base",status:paid?"active":"incomplete",metadata,items:{data:[line]},cancel_at_period_end:canceled,current_period_start:start,current_period_end:end,latest_invoice:"in_ai"});
 const db:any={
 dashboardUser:{findFirst:async({where}:any)=>where.organizationId==="org"&&where.id==="host"?{id:"host"}:null},
 property:{findFirst:async({where}:any)=>where.id==="p1"&&where.organizationId==="org"?property:null,updateMany:async({data}:any)=>{Object.assign(property,data,{pinAIRevision:property.pinAIRevision+1});return{count:1};}},
 organization:{updateMany:async()=>{throw Error("unexpected org update");}},
 subscription:{findUnique:async()=>base,updateMany:async()=>{throw Error("base write");},upsert:async()=>{throw Error("base write");}},
 accessGrant:{updateMany:async()=>{throw Error("access requeue");}},
 pendingSignup:{findMany:async()=>haas?[{organizationId:"org",stripeSubscriptionId:"sub_annual",stripeCustomerId:"cus_base",status:"COMPLETED",metadata:{haasSelection:{plan:"haas",lock:"elite",termMonths:24},haasPayment:{status:"paid",sessionId:"cs_old"},haasInstallation:{status:"COMPLETED",lockId:"l1"}}}]:[]},
 lock:{findMany:async()=>[{id:"l1",propertyId:"p1",isActive:true,property:{organizationId:"org"}}]},
 pinAIMonthlyMembership:{findUnique:async({where}:any)=>membership.value&&(where.stripeSubscriptionId?membership.value.stripeSubscriptionId===where.stripeSubscriptionId:true)?{...membership.value}:null,findUniqueOrThrow:async()=>({...membership.value}),create:async({data}:any)=>{membership.value={id:"mem",revision:1,state:"CHECKOUT_PENDING",...data,stripeCheckoutSessionId:null,stripeSubscriptionId:null,stripeInvoiceId:null,paidFrom:null,paidThrough:null,cancelAtPeriodEnd:false};return {...membership.value};},updateMany:async({data}:any)=>{Object.assign(membership.value,data);return{count:1};},findFirst:async({where}:any)=>membership.value?.stripeInvoiceId===where.stripeInvoiceId?{...membership.value}:null},
 $transaction:async(fn:any)=>fn(db)};
 const stripe:any={prices:{retrieve:async()=>price},checkout:{sessions:{create:async(params:any,options:any)=>{metadata=params.metadata;calls.push({params,options});return{id:"cs_ai",livemode:false,mode:"subscription",customer:"cus_base",url:"https://checkout.stripe.com/c/pay/cs_ai"};}}},subscriptions:{retrieve:async(id:string)=>{assert.equal(id,"sub_ai");return sub();},update:async(id:string)=>{assert.equal(id,"sub_ai");canceled=true;}},invoices:{retrieve:async()=>invoice()}};
 const completed=()=>({type:"checkout.session.completed",livemode:false,data:{object:{id:"cs_ai",metadata,customer:"cus_base",subscription:"sub_ai",mode:"subscription",status:"complete"}}});
 const renewal=()=>({type:"invoice.paid",livemode:false,data:{object:invoice()}});
 return{db,stripe,base,property,membership,calls,completed,renewal,setPaid:(v:boolean)=>{paid=v;},sub,invoice};
}
test("annual base plus monthly AI: no duplicate scope, no activation until verified invoice, no base write on replay",async()=>{const f=fixture(),base=structuredClone(f.base),p=createMonthlyPinAIProvider(f.stripe,env,false);await beginMonthlyPinAICheckout(f.db,env,actor,"p1",consent,p);await beginMonthlyPinAICheckout(f.db,env,actor,"p1",consent,p);assert.equal(f.calls[0].options.idempotencyKey,f.calls[1].options.idempotencyKey);assert.equal(f.property.pinAIEnabled,false);await handleMonthlyPinAIStripeEvent(f.db,f.stripe,f.completed() as any,env);assert.equal(f.membership.value.state,"PAYMENT_PENDING");assert.equal(f.property.pinAIEnabled,false);f.setPaid(true);await handleMonthlyPinAIStripeEvent(f.db,f.stripe,f.renewal() as any,env);assert.equal(f.membership.value.state,"PAID");assert.equal(f.property.pinAITermsVersion,PIN_AI_MONTHLY_TERMS.version);const rev=f.property.pinAIRevision;await handleMonthlyPinAIStripeEvent(f.db,f.stripe,f.renewal() as any,env);assert.equal(f.property.pinAIRevision,rev);assert.deepEqual(f.base,base);assert.equal(base.entitledLocks,2);assert.equal(base.amount,59980);});
test("HaaS gets no checkout; activation is included on the exact installed property",async()=>{const f=fixture(true),p=createMonthlyPinAIProvider(f.stripe,env,false);await assert.rejects(beginMonthlyPinAICheckout(f.db,env,actor,"p1",consent,p),/PIN_AI_HAAS_INCLUDED/);assert.equal(f.calls.length,0);await enableIncludedHaasPinAI(f.db,env,actor,"p1",{...consent,acceptedTermsVersion:PIN_AI_HAAS_INCLUDED_TERMS.version});assert.equal(f.property.pinAIEnabled,true);assert.equal(f.property.pinAITermsVersion,PIN_AI_HAAS_INCLUDED_TERMS.version);assert.equal(f.membership.value,null);});
test("untrusted property or actor and stale consent cannot create checkout",async()=>{const f=fixture(),p=createMonthlyPinAIProvider(f.stripe,env,false);await assert.rejects(beginMonthlyPinAICheckout(f.db,env,actor,"p2",consent,p),/PROPERTY_NOT_FOUND/);await assert.rejects(beginMonthlyPinAICheckout(f.db,env,{id:"other",orgId:"org"},"p1",consent,p),/FORBIDDEN/);await assert.rejects(beginMonthlyPinAICheckout(f.db,env,actor,"p1",{...consent,expectedRevision:1},p),/CONFLICT/);assert.equal(f.calls.length,0);});
test("legacy subscription event stays with base processing; annual subscription cannot be classified as Pin AI",async()=>{const f=fixture();assert.equal(await handleMonthlyPinAIStripeEvent(f.db,f.stripe,{type:"customer.subscription.updated",livemode:false,data:{object:{id:"sub_annual",items:{data:[{price:{id:"price_annual"}}]},metadata:{organizationId:"org"}}}} as any,env),false);});

test("Stripe Clover invoice events route by parent.subscription_details and use pinned provider readback",async()=>{
 const f=fixture(),p=createMonthlyPinAIProvider(f.stripe,env,false);
 await beginMonthlyPinAICheckout(f.db,env,actor,"p1",consent,p);
 f.setPaid(true);
 // Shape verified against a real test-mode Stripe invoice.paid event (2025-12-15.clover).
 // Only identifiers are synthetic; provider readback remains pinned to 2023-10-16.
 const event:any={type:"invoice.paid",api_version:"2025-12-15.clover",livemode:false,data:{object:{id:"in_ai",customer:"cus_base",amount_paid:1000,status:"paid",parent:{type:"subscription_details",subscription_details:{subscription:"sub_ai",metadata:f.calls[0].params.metadata}}}}};
 assert.equal(await handleMonthlyPinAIStripeEvent(f.db,f.stripe,event,env),true);
 assert.equal(f.membership.value.state,"PAID");
 const annual:any=structuredClone(event);annual.data.object.parent.subscription_details={subscription:"sub_annual",metadata:{organizationId:"org"}};
 assert.equal(await handleMonthlyPinAIStripeEvent(f.db,f.stripe,annual,env),false);
 assert.equal(f.base.amount,59980);
 const contradictory:any=structuredClone(event);contradictory.data.object.subscription="sub_annual";
 await assert.rejects(handleMonthlyPinAIStripeEvent(f.db,f.stripe,contradictory,env),/SCOPE_MISMATCH/);
});

test("cancelling a checkout that completed concurrently retains the paid invoice and stops renewal without a second checkout",async()=>{
 const f=fixture(),p=createMonthlyPinAIProvider(f.stripe,env,false);await beginMonthlyPinAICheckout(f.db,env,actor,"p1",consent,p);f.setPaid(true);
 f.stripe.checkout.sessions.retrieve=async()=>({id:"cs_ai",customer:"cus_base",mode:"subscription",livemode:false,status:"complete",payment_status:"paid",subscription:"sub_ai",metadata:f.calls[0].params.metadata});
 await cancelMonthlyPinAI(f.db,env,actor,"p1",p,false);
 assert.equal(f.calls.length,1);assert.equal(f.membership.value.stripeInvoiceId,"in_ai");assert.equal(f.membership.value.stripeSubscriptionId,"sub_ai");assert.equal(f.membership.value.cancelAtPeriodEnd,true);
});
test("requesting cancellation must not reactivate a disputed paid property",async()=>{
 const f=fixture(),p=createMonthlyPinAIProvider(f.stripe,env,false);await beginMonthlyPinAICheckout(f.db,env,actor,"p1",consent,p);f.setPaid(true);await handleMonthlyPinAIStripeEvent(f.db,f.stripe,f.completed() as any,env);
 f.membership.value.state="RISK_REVIEW";await cancelMonthlyPinAI(f.db,env,actor,"p1",p,false);assert.equal(f.membership.value.state,"RISK_REVIEW");assert.equal(f.membership.value.cancelAtPeriodEnd,true);
});

test("locally signed Stripe invoice event passes SDK verification; tampered payload cannot activate",async()=>{
 const {default:Stripe}=await import("stripe");
 const sdk=new Stripe("sk_test_fixture_not_real",{apiVersion:"2023-10-16"});
 const f=fixture(),p=createMonthlyPinAIProvider(f.stripe,env,false);
 await beginMonthlyPinAICheckout(f.db,env,actor,"p1",consent,p);
 f.setPaid(true);
 const secret="whsec_local_fixture_only";
 const payload=JSON.stringify({id:"evt_fixture",type:"invoice.paid",api_version:"2025-12-15.clover",livemode:false,data:{object:{id:"in_ai",customer:"cus_base",amount_paid:1000,status:"paid",parent:{type:"subscription_details",subscription_details:{subscription:"sub_ai",metadata:f.calls[0].params.metadata}}}}});
 const signature=sdk.webhooks.generateTestHeaderString({payload,secret});
 assert.throws(()=>sdk.webhooks.constructEvent(payload.replace("1000","2000"),signature,secret));
 assert.equal(f.property.pinAIEnabled,false);
 const verified=sdk.webhooks.constructEvent(payload,signature,secret);
 assert.equal(await handleMonthlyPinAIStripeEvent(f.db,f.stripe,verified,env),true);
 assert.equal(f.membership.value.state,"PAID");
 assert.equal(f.property.pinAIEnabled,true);
});

test("terminal base shutdown isolates unresolved Checkout and is replay-safe in both row orders",async()=>{
 const {stopMonthlyForTerminatedBase}=await import("./monthly-membership.service.js");
 for(const pendingFirst of [true,false]){
  const f=fixture(),p=createMonthlyPinAIProvider(f.stripe,env,false);
  await beginMonthlyPinAICheckout(f.db,env,actor,"p1",consent,p);f.setPaid(true);
  await handleMonthlyPinAIStripeEvent(f.db,f.stripe,f.completed() as any,env);
  const paid={...f.membership.value},pending={...paid,id:"pending",propertyId:"p2",state:"CHECKOUT_PENDING",stripeCheckoutSessionId:null,stripeSubscriptionId:null,stripeInvoiceId:null};
  f.base.status="CANCELED";
  const rows=pendingFirst?[pending,paid]:[paid,pending];
  f.db.pinAIMonthlyMembership.findMany=async()=>rows.filter(r=>!["CANCELED","CHECKOUT_EXPIRED"].includes(r.state));
  f.db.pinAIMonthlyMembership.findUniqueOrThrow=async({where}:any)=>({...rows.find(x=>x.id===where.id)});
  f.db.pinAIMonthlyMembership.updateMany=async({where,data}:any)=>{const row=rows.find(r=>r.id===where.id);assert.ok(row);Object.assign(row,data);return{count:1};};
  let calls=0;
  const provider:any={cancelAtRenewal:async(scope:any,terminal:boolean)=>{assert.equal(scope.id,paid.id);assert.equal(scope.stripeSubscriptionId,"sub_ai");assert.equal(terminal,true);calls++;},readSubscription:async()=>({subscription:{...f.sub(),status:"canceled"},invoice:f.invoice()}),closeCheckout:async()=>{throw Error("no provider ID");}};
  const baseScope={organizationId:"org",stripeCustomerId:"cus_base",stripeSubscriptionId:"sub_annual"};
  for(let i=0;i<2;i++){
   await assert.rejects(stopMonthlyForTerminatedBase(f.db,env,baseScope,provider,false),/PIN_AI_MONTHLY_BASE_SHUTDOWN_RECONCILIATION_REQUIRED/);
   assert.equal(calls,1);assert.equal(paid.state,"CANCELED");assert.equal(pending.state,"CHECKOUT_PENDING");assert.equal(pending.stripeSubscriptionId,null);assert.equal(pending.stripeCheckoutSessionId,null);
  }
 }
});

test("base shutdown policy stops only canceled, expired or unpaid, not temporary recovery",async()=>{
 const {baseRequiresMonthlyPinAIStop}=await import("./monthly-membership.service.js");
 for(const status of ["CANCELED","INCOMPLETE_EXPIRED","UNPAID"])assert.equal(baseRequiresMonthlyPinAIStop(status),true,status);
 for(const status of ["ACTIVE","TRIALING","PAST_DUE","INCOMPLETE","PAUSED","UNKNOWN"])assert.equal(baseRequiresMonthlyPinAIStop(status),false,status);
});
