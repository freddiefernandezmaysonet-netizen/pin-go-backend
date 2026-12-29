import {test} from "node:test";import assert from "node:assert/strict";
import {propertyHaasCoverage,PIN_AI_HAAS_INCLUDED_TERMS} from "./haas-inclusion.policy.js";
const scope={organizationId:"org-a",propertyId:"p1"};const membership={organizationId:"org-a",stripeSubscriptionId:"sub_haas",stripeCustomerId:"cus_1",status:"ACTIVE"};
const contract={organizationId:"org-a",stripeSubscriptionId:"sub_haas",stripeCustomerId:"cus_1",status:"COMPLETED",metadata:{haasSelection:{plan:"haas",lock:"essential",termMonths:12},haasPayment:{status:"paid",sessionId:"cs_paid"},haasInstallation:{status:"COMPLETED",lockId:"l1"}}};
const lock={id:"l1",propertyId:"p1",organizationId:"org-a",isActive:true};
test("all six HaaS packages include Pin AI for their assigned property at no separate fee",()=>{for(const model of ["essential","pro","elite"])for(const termMonths of [12,24])assert.equal(propertyHaasCoverage(scope,membership,[{...contract,metadata:{...contract.metadata,haasSelection:{plan:"haas",lock:model,termMonths}}}],[lock]),"INCLUDED");assert.equal(PIN_AI_HAAS_INCLUDED_TERMS.amountCents,0);});
test("HaaS entitlement cannot leak to another property or organization",()=>{assert.equal(propertyHaasCoverage({...scope,propertyId:"p2"},membership,[contract],[lock]),"NOT_INCLUDED");assert.equal(propertyHaasCoverage({...scope,organizationId:"org-b"},membership,[contract],[lock]),"NOT_INCLUDED");});
test("unpaid, uninstalled, cancelled or unbound contract blocks extra charge until reviewed",()=>{for(const c of [{...contract,metadata:{...contract.metadata,haasPayment:{status:"pending"}}},{...contract,metadata:{...contract.metadata,haasInstallation:{status:"PENDING"}}},{...contract,stripeSubscriptionId:"sub_else"}])assert.equal(propertyHaasCoverage(scope,membership,[c],[lock]),"REVIEW");assert.equal(propertyHaasCoverage(scope,{...membership,status:"CANCELED"},[contract],[lock]),"REVIEW");assert.equal(propertyHaasCoverage(scope,membership,[contract],[]),"REVIEW");});
test("standard SaaS membership remains eligible for optional paid add-on",()=>{assert.equal(propertyHaasCoverage(scope,membership,[],[]),"NOT_INCLUDED");});
import {legacyPinAIFeeAllowedByHaas} from "./haas-inclusion.policy.js";
test("activation flag does not alter existing fee logic while off; when on included and unresolved HaaS cannot accrue new reservation fees",async()=>{
 let reads=0;const db:any={subscription:{findUnique:async()=>{reads++;return membership;}},pendingSignup:{findMany:async()=>[contract]},lock:{findMany:async()=>[{...lock,property:{organizationId:"org-a"}}]}};
 assert.equal(await legacyPinAIFeeAllowedByHaas(db,{},scope),true);assert.equal(reads,0);
 const env={PIN_AI_HAAS_INCLUDED_ENABLED:"true"};assert.equal(await legacyPinAIFeeAllowedByHaas(db,env,scope),false);
 assert.equal(await legacyPinAIFeeAllowedByHaas(db,env,{...scope,propertyId:"p2"}),true);
 db.lock.findMany=async()=>[];assert.equal(await legacyPinAIFeeAllowedByHaas(db,env,scope),false);
});
