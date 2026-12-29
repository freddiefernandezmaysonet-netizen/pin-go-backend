import assert from "node:assert/strict";
import {test} from "node:test";
import {PIN_AI_MONTHLY_TERMS,monthlyPinAIQuote,monthlyPinAIAllowed,type Enrollment,type MonthlyPaidCoverage} from "./monthly-membership.policy.js";
const now=new Date("2026-12-28T21:00:00Z");
const p:Enrollment={organizationId:"org-a",propertyId:"p1",active:true,exempt:false,termsVersion:PIN_AI_MONTHLY_TERMS.version,acceptedBy:"admin-a",acceptedAt:new Date("2026-12-28T20:00:00Z")};
const p2={...p,propertyId:"p2"};
test("one charge per distinct enabled, consenting nonexempt property, regardless of locks",()=>{
 assert.deepEqual(monthlyPinAIQuote("org-a",[p,{...p},p2,{...p,organizationId:"org-b",propertyId:"p3"},{...p2,propertyId:"p4",exempt:true}],now),{propertyIds:["p1","p2"],quantity:2,amountCents:2000,currency:"USD"});
});
test("old terms, off, future consent and missing acceptance create no new monthly fee",()=>{
 for(const change of [{termsVersion:"pin-ai-hybrid-usd-1-reservation-v2"},{active:false},{acceptedBy:null},{acceptedAt:new Date("2026-12-29")},{acceptedAt:null}]) assert.equal(monthlyPinAIQuote("org-a",[{...p,...change}],now).amountCents,0);
});
const coverage:MonthlyPaidCoverage={organizationId:"org-a",subscriptionId:"sub_ai",invoiceId:"in_ai",priceId:"price_ai",status:"PAID",paidPropertyIds:["p1"],paidFrom:new Date("2026-12-28T20:01:00Z"),paidThrough:new Date("2027-01-28T20:01:00Z")};
const input={property:p,organizationId:"org-a",organizationEnabled:true,baseMembershipUsable:true,expectedSubscriptionId:"sub_ai",expectedPriceId:"price_ai",paidCoverage:coverage,now};
test("paid coverage authorizes only the exact property, org, price and time period",()=>{
 assert.equal(monthlyPinAIAllowed(input),true);assert.equal(monthlyPinAIAllowed({...input,property:p2}),false);assert.equal(monthlyPinAIAllowed({...input,now:coverage.paidThrough}),false);assert.equal(monthlyPinAIAllowed({...input,expectedSubscriptionId:"sub_base"}),false);assert.equal(monthlyPinAIAllowed({...input,expectedPriceId:"price_old"}),false);assert.equal(monthlyPinAIAllowed({...input,paidCoverage:{...coverage,organizationId:"org-b"}}),false);
});
test("activation alone, failed invoice, cancellation, and unrelated organizations never grant paid access",()=>{
 assert.equal(monthlyPinAIAllowed({...input,paidCoverage:null}),false);for(const status of ["PENDING","FAILED","REVOKED"] as const)assert.equal(monthlyPinAIAllowed({...input,paidCoverage:{...coverage,status}}),false);assert.equal(monthlyPinAIAllowed({...input,property:{...p,active:false}}),false);assert.equal(monthlyPinAIAllowed({...input,organizationEnabled:false}),false);assert.equal(monthlyPinAIAllowed({...input,baseMembershipUsable:false}),false);
});
test("existing exempt property does not require new invoice, but remains subject to organization and activation",()=>{
 assert.equal(monthlyPinAIAllowed({...input,property:{...p,exempt:true},paidCoverage:null}),true);assert.equal(monthlyPinAIAllowed({...input,property:{...p,exempt:true,active:false},paidCoverage:null}),false);
});
import {isPinAIMonthlySubscription,assertBaseMembershipSubscription} from "./monthly-membership.policy.js";
test("separate AI subscriptions cannot update base membership even on same customer",()=>{
 const env={STRIPE_PRICE_PIN_AI_PROPERTY_MONTHLY:"price_ai"};
 const base={metadata:{organizationId:"org-a"},items:{data:[{price:{id:"price_annual_base"}}]}};
 const ai={metadata:{organizationId:"org-a",flow:"pin_ai_monthly_membership"},items:{data:[{price:{id:"price_ai"}}]}};
 for(const sub of [ai,{...ai,metadata:{organizationId:"org-a"}},{...ai,items:{data:[]}},{...base,items:{data:[...base.items.data,{price:{id:"price_ai"}}]}}]){
  assert.equal(isPinAIMonthlySubscription(sub,env),true);assert.throws(()=>assertBaseMembershipSubscription(sub,env),/SEPARATE_RECONCILIATION/);
 }
 assert.equal(isPinAIMonthlySubscription(base,env),false);assert.doesNotThrow(()=>assertBaseMembershipSubscription(base,env));
});
