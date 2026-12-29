import type {Prisma,PrismaClient,PinAIMonthlyMembership} from "@prisma/client";
import type {createMonthlyPinAIProvider} from "./monthly-membership.stripe-provider.js";
import {PIN_AI_MONTHLY_TERMS} from "./monthly-membership.policy.js";
import {PIN_AI_HAAS_INCLUDED_TERMS,lookupPropertyHaasCoverage} from "./haas-inclusion.policy.js";
import {resolveMonthlyEvidence} from "./monthly-membership.stripe-evidence.js";
import {pinAIAllOrganizationsAvailable} from "./fee-connect.service.js";
import {PinAIActivationError} from "../services/pin-ai-activation.service.js";
type Db=PrismaClient;type Tx=Prisma.TransactionClient;
type Env=Readonly<Record<string,string|undefined>>;
type Actor={id:string;orgId:string};
type Provider=ReturnType<typeof createMonthlyPinAIProvider>;
const bad=(status:number,code:string):never=>{throw new PinAIActivationError(status,code);};
const nowDefault=()=>new Date();
async function authorize(tx:Tx,actor:Actor){
 if(!actor.id||!actor.orgId||!await tx.dashboardUser.findFirst({where:{id:actor.id,organizationId:actor.orgId,isActive:true,role:{in:["PLATFORM_ADMIN","ORG_ADMIN","ADMIN"]}},select:{id:true}}))bad(403,"PIN_AI_ACTIVATION_FORBIDDEN");
}
async function scopedProperty(tx:Tx,actor:Actor,propertyId:string){
 await authorize(tx,actor);
 const row=await tx.property.findFirst({where:{id:propertyId,organizationId:actor.orgId,status:"ACTIVE"},select:{id:true,organizationId:true,pinAIEnabled:true,pinAIRevision:true,pinAIFeeExempt:true,isTestProperty:true,pinAITermsVersion:true,organization:{select:{pinAIEnabled:true,pinAIRevision:true}}}});
 if(!row)return bad(404,"PROPERTY_NOT_FOUND");return row;
}
function parseConsent(body:unknown,version:string){
 const value=body as Record<string,unknown>|undefined;
 if(!value||Object.keys(value).some(k=>!["expectedRevision","organizationRevision","acceptedTermsVersion","language"].includes(k))||value.acceptedTermsVersion!==version||!Number.isSafeInteger(value.expectedRevision)||!Number.isSafeInteger(value.organizationRevision)||Number(value.expectedRevision)<0||Number(value.organizationRevision)<0)return bad(428,"PIN_AI_MONTHLY_TERMS_REQUIRED");
 return{revision:Number(value.expectedRevision),organizationRevision:Number(value.organizationRevision),language:value.language==="es"?"es" as const:"en" as const};
}
function currentPropertyAuthority(row:Awaited<ReturnType<typeof scopedProperty>>,env:Env){
 return row.organization.pinAIEnabled||(row.organization.pinAIRevision===0&&pinAIAllOrganizationsAvailable(env));
}
function assertRevision(row:Awaited<ReturnType<typeof scopedProperty>>,input:ReturnType<typeof parseConsent>,env:Env){
 if(row.pinAIRevision!==input.revision||row.organization.pinAIRevision!==input.organizationRevision)bad(409,"PIN_AI_ACTIVATION_CONFLICT");
 if(!currentPropertyAuthority(row,env))bad(403,"PIN_AI_ORGANIZATION_NOT_ENABLED");
}
function organizationConsentStillValid(consentRevision:number,current:{pinAIRevision:number;pinAIEnabled:boolean},env:Env){
 return current.pinAIRevision===consentRevision||
  (consentRevision===0&&current.pinAIRevision===1&&current.pinAIEnabled&&pinAIAllOrganizationsAvailable(env));
}
function checkoutRowView(row:PinAIMonthlyMembership|null){return row?{state:row.state,canCancel:(!!row.stripeSubscriptionId||!!row.stripeCheckoutSessionId&&row.state==="CHECKOUT_PENDING")&&!["CANCELED","CHECKOUT_EXPIRED"].includes(row.state),cancelAtPeriodEnd:row.cancelAtPeriodEnd,paidThrough:row.paidThrough,revision:row.revision}:null;}
export async function getMonthlyPinAISettings(db:Db,env:Env,actor:Actor,propertyId:string){return db.$transaction(async tx=>{
 const row=await scopedProperty(tx,actor,propertyId);const membership=await tx.pinAIMonthlyMembership.findUnique({where:{propertyId:row.id}});
 const haas=env.PIN_AI_HAAS_INCLUDED_ENABLED==="true"?await lookupPropertyHaasCoverage(tx,{organizationId:actor.orgId,propertyId:row.id}):"NOT_INCLUDED";
 return{enabled:row.pinAIEnabled,propertyRevision:row.pinAIRevision,organizationRevision:row.organization.pinAIRevision,termsVersion:row.pinAITermsVersion,exempt:row.pinAIFeeExempt,haas,monthly:checkoutRowView(membership),monthlyAvailable:env.PIN_AI_MONTHLY_MEMBERSHIP_NEW_CHECKOUT_ENABLED==="true"&&!!env.STRIPE_PRICE_PIN_AI_PROPERTY_MONTHLY&&currentPropertyAuthority(row,env),monthlyTerms:PIN_AI_MONTHLY_TERMS,haasTerms:PIN_AI_HAAS_INCLUDED_TERMS};
});}
export async function beginMonthlyPinAICheckout(db:Db,env:Env,actor:Actor,propertyId:string,body:unknown,provider:Provider,now=nowDefault()){
 if(env.PIN_AI_MONTHLY_MEMBERSHIP_NEW_CHECKOUT_ENABLED!=="true"||!env.STRIPE_PRICE_PIN_AI_PROPERTY_MONTHLY?.trim())return bad(503,"PIN_AI_MONTHLY_CHECKOUT_DISABLED");
 const input=parseConsent(body,PIN_AI_MONTHLY_TERMS.version);
 const scope=await db.$transaction(async tx=>{
  const row=await scopedProperty(tx,actor,propertyId);assertRevision(row,input,env);
  if(row.pinAIFeeExempt||row.isTestProperty)return bad(409,"PIN_AI_FEE_EXEMPT");
  const haas=await lookupPropertyHaasCoverage(tx,{organizationId:actor.orgId,propertyId:row.id});
  if(haas!=="NOT_INCLUDED")return bad(409,haas==="INCLUDED"?"PIN_AI_HAAS_INCLUDED":"PIN_AI_HAAS_REVIEW");
  const base=await tx.subscription.findUnique({where:{organizationId:actor.orgId},select:{stripeCustomerId:true,stripeSubscriptionId:true,status:true}});
  if(!base?.stripeCustomerId||!base.stripeSubscriptionId||!["ACTIVE","TRIALING"].includes(base.status))return bad(409,"PIN_AI_BASE_MEMBERSHIP_REQUIRED");
  const prior=await tx.pinAIMonthlyMembership.findUnique({where:{propertyId:row.id}});
  if(prior){
   if(prior.organizationId!==actor.orgId||prior.stripeCustomerId!==base.stripeCustomerId||prior.stripePriceId!==env.STRIPE_PRICE_PIN_AI_PROPERTY_MONTHLY!.trim())return bad(409,"PIN_AI_MONTHLY_SCOPE_REVIEW");
   // Only provider-confirmed terminal states may start a new independent payment attempt.
   if(prior.state==="CHECKOUT_EXPIRED"||prior.state==="CANCELED"){
    return tx.pinAIMonthlyMembership.update({where:{id:prior.id},data:{revision:{increment:1},state:"CHECKOUT_PENDING",termsVersion:PIN_AI_MONTHLY_TERMS.version,acceptedAt:now,acceptedBy:actor.id,consentPropertyRevision:input.revision,consentOrganizationRevision:input.organizationRevision,stripeCheckoutSessionId:null,stripeSubscriptionId:null,stripeInvoiceId:null,stripeChargeId:null,stripePaymentIntentId:null,paidFrom:null,paidThrough:null,cancelAtPeriodEnd:false,lastVerifiedAt:null}});
   }
   if(prior.stripeSubscriptionId||prior.state!=="CHECKOUT_PENDING")return bad(409,"PIN_AI_MONTHLY_MEMBERSHIP_EXISTS");
   if(+now-+prior.acceptedAt>=23*3600_000)return bad(409,"PIN_AI_MONTHLY_CHECKOUT_RECONCILIATION_REQUIRED");
   if(prior.consentPropertyRevision!==input.revision||!organizationConsentStillValid(prior.consentOrganizationRevision,row.organization,env))return bad(409,"PIN_AI_ACTIVATION_CONFLICT");
   return prior;
  }
  return tx.pinAIMonthlyMembership.create({data:{organizationId:actor.orgId,propertyId:row.id,termsVersion:PIN_AI_MONTHLY_TERMS.version,acceptedAt:now,acceptedBy:actor.id,consentPropertyRevision:input.revision,consentOrganizationRevision:input.organizationRevision,stripeCustomerId:base.stripeCustomerId,stripePriceId:env.STRIPE_PRICE_PIN_AI_PROPERTY_MONTHLY!.trim()}});
 },{isolationLevel:"Serializable"});
 const redirect=new URL(`/properties/${encodeURIComponent(propertyId)}/edit`,env.APP_URL??"http://localhost:5173");redirect.searchParams.set("pinAiPayment","return");
 const session=await provider.checkout(scope,redirect.toString(),input.language);
 const saved=await db.pinAIMonthlyMembership.updateMany({where:{id:scope.id,revision:scope.revision,state:"CHECKOUT_PENDING",OR:[{stripeCheckoutSessionId:null},{stripeCheckoutSessionId:session.id}]},data:{stripeCheckoutSessionId:session.id}});
 if(saved.count!==1)return bad(409,"PIN_AI_MONTHLY_CHECKOUT_RECONCILIATION_REQUIRED");
 return{state:"CHECKOUT_PENDING",checkoutUrl:session.url};
}
async function applyEnabledProperty(tx:Tx,scope:PinAIMonthlyMembership,env:Env){
 const row=await tx.property.findFirst({where:{id:scope.propertyId,organizationId:scope.organizationId,status:"ACTIVE"},select:{id:true,pinAIEnabled:true,pinAITermsVersion:true,pinAIRevision:true,pinAIFeeExempt:true,organization:{select:{pinAIRevision:true,pinAIEnabled:true}}}});
 if(!row||row.pinAIFeeExempt)return false;
 const currentBase=await tx.subscription.findUnique({where:{organizationId:scope.organizationId},select:{stripeCustomerId:true,stripeSubscriptionId:true,status:true}});
 if(!currentBase?.stripeSubscriptionId||currentBase.stripeCustomerId!==scope.stripeCustomerId||!["ACTIVE","TRIALING"].includes(currentBase.status))return false;
 if(await lookupPropertyHaasCoverage(tx,{organizationId:scope.organizationId,propertyId:scope.propertyId})!=="NOT_INCLUDED")return false;
 if(row.pinAITermsVersion===PIN_AI_MONTHLY_TERMS.version)return true; // Never toggle on renewal.
 // A first successful property checkout initializes an otherwise unconfigured
 // organization (0 -> 1, enabled). Other already-consented checkouts for that
 // organization remain valid; any later revision or explicit disable still fails closed.
 if(row.pinAIRevision!==scope.consentPropertyRevision||!organizationConsentStillValid(scope.consentOrganizationRevision,row.organization,env))return false;
 if(!row.organization.pinAIEnabled){if(row.organization.pinAIRevision!==0||!pinAIAllOrganizationsAvailable(env))return false;const org=await tx.organization.updateMany({where:{id:scope.organizationId,pinAIRevision:0},data:{pinAIEnabled:true,pinAIRevision:{increment:1}}});if(org.count!==1)throw Error("PIN_AI_ACTIVATION_CONFLICT");}
 const update=await tx.property.updateMany({where:{id:scope.propertyId,organizationId:scope.organizationId,pinAIRevision:scope.consentPropertyRevision},data:{pinAIEnabled:true,pinAIRevision:{increment:1},pinAITermsVersion:PIN_AI_MONTHLY_TERMS.version,pinAITermsAcceptedBy:scope.acceptedBy,pinAITermsAcceptedAt:scope.acceptedAt}});
 if(update.count!==1)throw Error("PIN_AI_ACTIVATION_CONFLICT");return true;
}
// Only fresh, exact Stripe readback may promote a property to monthly terms.
export async function reconcileMonthlyPinAISubscription(db:Db,env:Env,scope:PinAIMonthlyMembership,subscriptionId:string,provider:Provider,live:boolean,now=nowDefault()){
 const read=await provider.readSubscription(scope,subscriptionId);
 return db.$transaction(async tx=>{
  const current=await tx.pinAIMonthlyMembership.findUniqueOrThrow({where:{id:scope.id}});
  if(current.revision!==scope.revision||current.organizationId!==scope.organizationId||current.propertyId!==scope.propertyId||current.stripeCustomerId!==scope.stripeCustomerId||current.stripePriceId!==scope.stripePriceId)return bad(409,"PIN_AI_MONTHLY_SCOPE_REVIEW");
  const evidence=resolveMonthlyEvidence(current,read.subscription,read.invoice,now,live);
  let state:string=evidence.state;
  // A cancellation/readback must never resurrect a disputed or refunded paid
  // interval. Terminal cancellation can still close that billing exposure.
  if(current.state==="RISK_REVIEW"&&state!=="CANCELED")state="RISK_REVIEW";
  if(state==="PAID"&&!await applyEnabledProperty(tx,current,env))state="PAID_REVIEW";
  const saved=await tx.pinAIMonthlyMembership.updateMany({where:{id:current.id,revision:current.revision,OR:[{stripeSubscriptionId:null},{stripeSubscriptionId:subscriptionId}],AND:[{OR:[{lastVerifiedAt:null},{lastVerifiedAt:{lte:now}}]}]},data:{...evidence,state,lastVerifiedAt:now}});
  if(saved.count!==1)return bad(409,"PIN_AI_MONTHLY_SCOPE_REVIEW");return{state};
 },{isolationLevel:"Serializable"});
}
async function stopMonthlyBilling(db:Db,env:Env,scope:PinAIMonthlyMembership,provider:Provider,live:boolean,now:Date,forceTerminal=false){
 if(["CANCELED","CHECKOUT_EXPIRED"].includes(scope.state))return{state:scope.state};
 let subscriptionId=scope.stripeSubscriptionId;
 if(!subscriptionId){
  if(!scope.stripeCheckoutSessionId||scope.state!=="CHECKOUT_PENDING")return bad(409,"PIN_AI_MONTHLY_CHECKOUT_RECONCILIATION_REQUIRED");
  const checked=await provider.closeCheckout(scope,scope.stripeCheckoutSessionId);
  if(checked.kind==="expired"){
   const saved=await db.pinAIMonthlyMembership.updateMany({where:{id:scope.id,revision:scope.revision,stripeSubscriptionId:null,stripeCheckoutSessionId:scope.stripeCheckoutSessionId,state:{in:["CHECKOUT_PENDING","CHECKOUT_EXPIRED"]}},data:{state:"CHECKOUT_EXPIRED",lastVerifiedAt:now}});
   if(saved.count!==1)return bad(409,"PIN_AI_MONTHLY_SCOPE_REVIEW");return{state:"CHECKOUT_EXPIRED"};
  }
  subscriptionId=checked.subscriptionId;
  // Checkout may have completed just as cancellation was requested.
  // Persist exact paid/readback evidence first so terminal cancellation does
  // not discard the invoice or consent; never send a second payment request.
  await reconcileMonthlyPinAISubscription(db,env,scope,subscriptionId,provider,live,now);
  const refreshed=await db.pinAIMonthlyMembership.findUniqueOrThrow({where:{id:scope.id}});
  if(refreshed.revision!==scope.revision||refreshed.stripeSubscriptionId!==subscriptionId)return bad(409,"PIN_AI_MONTHLY_SCOPE_REVIEW");
  scope=refreshed;
 }
 await provider.cancelAtRenewal({...scope,stripeSubscriptionId:subscriptionId},forceTerminal);
 return reconcileMonthlyPinAISubscription(db,env,scope,subscriptionId,provider,live,now);
}
// An unpaid base has exhausted Stripe payment retries. Stop the separately
// billed add-on, not the base itself. PAST_DUE is temporary and stays untouched.
// If the base recovers, a new add-on checkout requires renewed property consent.
export function baseRequiresMonthlyPinAIStop(status: string): boolean {
 return ["CANCELED","INCOMPLETE_EXPIRED","UNPAID"].includes(status);
}
// Exact current base id/customer and shutdown status must still match.
// Stripe cancellation creates no invoice or automatic refund.
export async function stopMonthlyForTerminatedBase(db:Db,env:Env,baseScope:{organizationId:string;stripeSubscriptionId:string;stripeCustomerId:string},provider:Provider,live:boolean,now=nowDefault()){
 if(env.PIN_AI_MONTHLY_MEMBERSHIP_ROUTING_ENABLED!=="true")return;
 const stillTerminated=async()=>{const base=await db.subscription.findUnique({where:{organizationId:baseScope.organizationId},select:{stripeSubscriptionId:true,stripeCustomerId:true,status:true}});
 return base?.stripeSubscriptionId===baseScope.stripeSubscriptionId&&base.stripeCustomerId===baseScope.stripeCustomerId&&baseRequiresMonthlyPinAIStop(base.status);};
 if(!await stillTerminated())return;
 const rows=await db.pinAIMonthlyMembership.findMany({where:{organizationId:baseScope.organizationId,stripeCustomerId:baseScope.stripeCustomerId,state:{notIn:["CANCELED","CHECKOUT_EXPIRED"]}}});
 let requiresReconciliation=false;
 for(const row of rows){
  if(!await stillTerminated())break;
  try {
   await stopMonthlyBilling(db,env,row,provider,live,now,true);
  } catch {
   // An unresolved/lost Checkout or provider error on one property must not
   // prevent stopping identifiable renewals on other properties. Do not guess
   // provider IDs or mark the unresolved scope terminal without evidence.
   requiresReconciliation=true;
  }
 }
 // Keep the delivery retryable; verified closed rows are excluded on replay.
 if(requiresReconciliation)return bad(409,"PIN_AI_MONTHLY_BASE_SHUTDOWN_RECONCILIATION_REQUIRED");
}
export async function cancelMonthlyPinAI(db:Db,env:Env,actor:Actor,propertyId:string,provider:Provider,live:boolean,now=nowDefault()){
 const scope=await db.$transaction(async tx=>{const property=await scopedProperty(tx,actor,propertyId);const row=await tx.pinAIMonthlyMembership.findUnique({where:{propertyId:property.id}});if(!row||row.organizationId!==actor.orgId)return bad(404,"PIN_AI_MONTHLY_SUBSCRIPTION_NOT_FOUND");return row;});
 return stopMonthlyBilling(db,env,scope,provider,live,now);
}
export async function enableIncludedHaasPinAI(db:Db,env:Env,actor:Actor,propertyId:string,body:unknown,now=nowDefault()){
 if(env.PIN_AI_HAAS_INCLUDED_ENABLED!=="true")return bad(503,"PIN_AI_HAAS_INCLUDED_UNAVAILABLE");
 const input=parseConsent(body,PIN_AI_HAAS_INCLUDED_TERMS.version);
 return db.$transaction(async tx=>{
  const row=await scopedProperty(tx,actor,propertyId);assertRevision(row,input,env);
  if(await lookupPropertyHaasCoverage(tx,{organizationId:actor.orgId,propertyId:row.id})!=="INCLUDED")return bad(409,"PIN_AI_HAAS_COVERAGE_NOT_CONFIRMED");
  const monthly=await tx.pinAIMonthlyMembership.findUnique({where:{propertyId:row.id}});
  // Keep the historical record and Stripe references; only a provider-confirmed
  // terminal subscription or an expired checkout permits included activation.
  if(monthly&&(monthly.organizationId!==actor.orgId||!["CANCELED","CHECKOUT_EXPIRED"].includes(monthly.state)))return bad(409,"PIN_AI_MONTHLY_MEMBERSHIP_REVIEW");
  if(!row.organization.pinAIEnabled){const org=await tx.organization.updateMany({where:{id:actor.orgId,pinAIRevision:0},data:{pinAIEnabled:true,pinAIRevision:{increment:1}}});if(org.count!==1)return bad(409,"PIN_AI_ACTIVATION_CONFLICT");}
  const saved=await tx.property.updateMany({where:{id:row.id,organizationId:actor.orgId,pinAIRevision:row.pinAIRevision},data:{pinAIEnabled:true,pinAIRevision:{increment:1},pinAITermsVersion:PIN_AI_HAAS_INCLUDED_TERMS.version,pinAITermsAcceptedBy:actor.id,pinAITermsAcceptedAt:now}});
  if(saved.count!==1)return bad(409,"PIN_AI_ACTIVATION_CONFLICT");return{state:"INCLUDED",enabled:true};
 },{isolationLevel:"Serializable"});
}
