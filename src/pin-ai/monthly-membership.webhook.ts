import type Stripe from "stripe";
import type {PrismaClient,PinAIMonthlyMembership} from "@prisma/client";
import {PIN_AI_MONTHLY_SUBSCRIPTION_FLOW,isPinAIMonthlySubscription} from "./monthly-membership.policy.js";
import {createMonthlyPinAIProvider} from "./monthly-membership.stripe-provider.js";
import {reconcileMonthlyPinAISubscription,stopMonthlyForTerminatedBase,baseRequiresMonthlyPinAIStop} from "./monthly-membership.service.js";
type Env=Readonly<Record<string,string|undefined>>;
function ref(value:unknown):string|null {return typeof value==="string"?value: value&&typeof value==="object"&&"id" in value&&typeof value.id==="string"?value.id:null;}
export function monthlyStripeLiveMode(env:Env):boolean{
 const key=env.STRIPE_SECRET_KEY?.trim()??"";if(/^([sr]k)_live_/.test(key))return true;if(/^([sr]k)_test_/.test(key))return false;throw Error("PIN_AI_MONTHLY_STRIPE_MODE_UNKNOWN");
}
async function exactMembership(db:PrismaClient,metadata:Record<string,string>,subscriptionId:string|null){
 const membershipId=metadata.membershipId;const revision=Number(metadata.membershipRevision);
 if(!membershipId||!metadata.organizationId||!metadata.propertyId||!Number.isSafeInteger(revision)||revision<1)throw Error("PIN_AI_MONTHLY_EVENT_SCOPE_MISSING");
 const row=await db.pinAIMonthlyMembership.findUnique({where:{id:membershipId}});
 if(!row||row.organizationId!==metadata.organizationId||row.propertyId!==metadata.propertyId)throw Error("PIN_AI_MONTHLY_EVENT_SCOPE_MISMATCH");
 if(row.revision>revision)return null; // Old event for an earlier completed attempt; never route to base.
 if(row.revision!==revision||(row.stripeSubscriptionId&&subscriptionId&&row.stripeSubscriptionId!==subscriptionId))throw Error("PIN_AI_MONTHLY_EVENT_SCOPE_MISMATCH");
 return row;
}
/** Called only from the existing verified Stripe webhook. Add-on event ownership is
 * resolved before the standard membership, signup or Tuya synchronizers. */
export async function handleMonthlyPinAIStripeEvent(db:PrismaClient,stripe:Stripe,event:Stripe.Event,env:Env=process.env):Promise<boolean>{
 const object=event.data.object as any;const metadata=object.metadata??{};
 let row:PinAIMonthlyMembership|null=null;let subscriptionId:string|null=null;
 const checkout=event.type.startsWith("checkout.session.");const subscription=event.type.startsWith("customer.subscription.");
 const invoice=event.type==="invoice.paid"||event.type==="invoice.payment_failed";
 const risk=["charge.refunded","charge.dispute.created","radar.early_fraud_warning.created"].includes(event.type);
 if(checkout&&metadata.flow===PIN_AI_MONTHLY_SUBSCRIPTION_FLOW){
  if(event.account||event.livemode!==monthlyStripeLiveMode(env)||object.mode!=="subscription")throw Error("PIN_AI_MONTHLY_EVENT_MODE_MISMATCH");
  subscriptionId=ref(object.subscription);row=await exactMembership(db,metadata,subscriptionId);if(!row)return true;
  if(ref(object.customer)!==row.stripeCustomerId||(row.stripeCheckoutSessionId&&row.stripeCheckoutSessionId!==object.id))throw Error("PIN_AI_MONTHLY_CHECKOUT_EVENT_MISMATCH");
  if(event.type==="checkout.session.expired"){
   if(subscriptionId||object.status!=="expired"||object.payment_status!=="unpaid")throw Error("PIN_AI_MONTHLY_CHECKOUT_EXPIRY_UNVERIFIED");
   await db.pinAIMonthlyMembership.updateMany({where:{id:row.id,revision:row.revision,state:"CHECKOUT_PENDING",stripeSubscriptionId:null,OR:[{stripeCheckoutSessionId:null},{stripeCheckoutSessionId:object.id}]},data:{state:"CHECKOUT_EXPIRED",stripeCheckoutSessionId:object.id}});return true;
  }
  if(event.type==="checkout.session.async_payment_failed")return true;
  if(!subscriptionId)return true;
 }else if(subscription&&isPinAIMonthlySubscription(object,env)){
  if(event.account||event.livemode!==monthlyStripeLiveMode(env))throw Error("PIN_AI_MONTHLY_EVENT_MODE_MISMATCH");
  subscriptionId=object.id;row=await exactMembership(db,metadata,subscriptionId);if(!row)return true;
 }else if(invoice){
  // Stripe event payloads use the endpoint/account event API version, even
  // though the authenticated provider readback below remains pinned to 2023-10-16.
  const parent=object.parent?.type==="subscription_details"?object.parent.subscription_details:null;
  const detail=object.subscription_details?.metadata??parent?.metadata??{};
  if(env.PIN_AI_MONTHLY_MEMBERSHIP_ROUTING_ENABLED!=="true"&&detail.flow!==PIN_AI_MONTHLY_SUBSCRIPTION_FLOW)return false;
  const legacyRef=ref(object.subscription),parentRef=ref(parent?.subscription);
  if(legacyRef&&parentRef&&legacyRef!==parentRef)throw Error("PIN_AI_MONTHLY_INVOICE_EVENT_SCOPE_MISMATCH");
  subscriptionId=legacyRef??parentRef;if(!subscriptionId){if(detail.flow===PIN_AI_MONTHLY_SUBSCRIPTION_FLOW)throw Error("PIN_AI_MONTHLY_EVENT_SCOPE_MISSING");return false;}
  row=await db.pinAIMonthlyMembership.findUnique({where:{stripeSubscriptionId:subscriptionId}});
  if(!row&&detail.flow===PIN_AI_MONTHLY_SUBSCRIPTION_FLOW){row=await exactMembership(db,detail,subscriptionId);if(!row)return true;}
  if(!row)return false;
  if(event.account||event.livemode!==monthlyStripeLiveMode(env)||ref(object.customer)!==row.stripeCustomerId)throw Error("PIN_AI_MONTHLY_INVOICE_EVENT_SCOPE_MISMATCH");
 }else if(risk&&!event.account&&env.PIN_AI_MONTHLY_MEMBERSHIP_ROUTING_ENABLED==="true"){
  // A direct refund or fraud/dispute of the current paid invoice suspends only
  // the add-on; do not invoke the base-subscription grace path.
  const chargeId=event.type==="charge.refunded"?ref(object):ref(object.charge);
  const paymentIntentId=ref(object.payment_intent);
  const invoiceId=event.type==="charge.refunded"?ref(object.invoice):null;
  const conditions=[...(chargeId?[{stripeChargeId:chargeId}]:[]),...(paymentIntentId?[{stripePaymentIntentId:paymentIntentId}]:[]),...(invoiceId?[{stripeInvoiceId:invoiceId}]:[])];
  if(!conditions.length)return false;
  row=await db.pinAIMonthlyMembership.findFirst({where:{OR:conditions}});if(!row)return false;
  if(event.livemode!==monthlyStripeLiveMode(env)||(chargeId&&row.stripeChargeId&&chargeId!==row.stripeChargeId)||(paymentIntentId&&row.stripePaymentIntentId&&paymentIntentId!==row.stripePaymentIntentId)||(invoiceId&&row.stripeInvoiceId!==invoiceId)||(event.type==="charge.refunded"&&ref(object.customer)!==row.stripeCustomerId))throw Error("PIN_AI_MONTHLY_RISK_EVENT_SCOPE_MISMATCH");
  // Keep confirmed terminal cancellation terminal; the event ledger retains
  // the risk evidence without making an already-closed contract unarchivable.
  if(!["CANCELED","CHECKOUT_EXPIRED"].includes(row.state))await db.pinAIMonthlyMembership.updateMany({where:{id:row.id,revision:row.revision,stripeInvoiceId:row.stripeInvoiceId,state:{notIn:["CANCELED","CHECKOUT_EXPIRED"]}},data:{state:"RISK_REVIEW"}});return true;
 }else return false;
 if(!row||!subscriptionId)return true;
 const provider=createMonthlyPinAIProvider(stripe,env,monthlyStripeLiveMode(env));
 await reconcileMonthlyPinAISubscription(db,env,row,subscriptionId,provider,monthlyStripeLiveMode(env),new Date());
 const base=await db.subscription.findUnique({where:{organizationId:row.organizationId},select:{stripeSubscriptionId:true,stripeCustomerId:true,status:true}});
 if(base?.stripeSubscriptionId&&base.stripeCustomerId===row.stripeCustomerId&&baseRequiresMonthlyPinAIStop(base.status)){
  await stopMonthlyForTerminatedBase(db,env,{organizationId:row.organizationId,stripeCustomerId:row.stripeCustomerId,stripeSubscriptionId:base.stripeSubscriptionId},provider,monthlyStripeLiveMode(env));
 }
 return true;
}
