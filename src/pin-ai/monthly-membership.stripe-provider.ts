import type Stripe from "stripe";
import {assertMonthlyPrice} from "../services/signup-pricing.service.js";
import {PIN_AI_MONTHLY_TERMS} from "./monthly-membership.policy.js";
import {monthlySubscriptionMetadata,validateMonthlySubscription,type MonthlyScope,type MonthlyStripeSubscription,type MonthlyStripeInvoice} from "./monthly-membership.stripe-evidence.js";
export function createMonthlyPinAIProvider(stripe:Stripe, env:Readonly<Record<string,string|undefined>>, live:boolean){
 const configured=env.STRIPE_PRICE_PIN_AI_PROPERTY_MONTHLY?.trim();
 const readSubscription=async(scope:MonthlyScope,subscriptionId:string)=>{
  const sub=await stripe.subscriptions.retrieve(subscriptionId,{expand:["items.data.price"]});
  validateMonthlySubscription(scope,sub as MonthlyStripeSubscription,live);
  const latest=typeof sub.latest_invoice==="string"?sub.latest_invoice:sub.latest_invoice?.id;
  const invoice=latest?await stripe.invoices.retrieve(latest,{expand:["lines.data.price"]}):null;
  return {subscription:sub as MonthlyStripeSubscription,invoice:invoice as MonthlyStripeInvoice|null};
 };
 return {
  async checkout(scope:MonthlyScope,returnUrl:string,language:"en"|"es"){
   if(env.PIN_AI_MONTHLY_MEMBERSHIP_NEW_CHECKOUT_ENABLED!=="true"||!configured||scope.stripePriceId!==configured)throw Error("PIN_AI_MONTHLY_CHECKOUT_DISABLED");
   if(!scope.id||!scope.propertyId||!scope.organizationId||!scope.stripeCustomerId||scope.stripeSubscriptionId)throw Error("PIN_AI_MONTHLY_CHECKOUT_SCOPE_INVALID");
   const url=new URL(returnUrl);const configuredOrigin=new URL(env.APP_URL??"http://localhost:5173").origin;
   if(url.origin!==configuredOrigin||url.username||url.password||(live&&url.protocol!=="https:"))throw Error("PIN_AI_MONTHLY_RETURN_SCOPE_INVALID");
   const price=await stripe.prices.retrieve(configured);
   if(price.id!==configured||price.livemode!==live)throw Error("PIN_AI_MONTHLY_PRICE_SCOPE_INVALID");
   assertMonthlyPrice(price,PIN_AI_MONTHLY_TERMS.amountCents,"month");
   const metadata=monthlySubscriptionMetadata(scope);
   const session=await stripe.checkout.sessions.create({mode:"subscription",customer:scope.stripeCustomerId,
    locale:language,line_items:[{price:configured,quantity:1}],automatic_tax:{enabled:true},billing_address_collection:"required",customer_update:{address:"auto"},
    metadata,subscription_data:{metadata},success_url:returnUrl,cancel_url:returnUrl,
   },{idempotencyKey:`pin-ai-monthly:${scope.id}:${scope.revision}:checkout`});
   if(session.livemode!==live||session.mode!=="subscription"||session.customer!==scope.stripeCustomerId||!session.url)throw Error("PIN_AI_MONTHLY_CHECKOUT_EVIDENCE_INVALID");
   const checkoutUrl=new URL(session.url);if(checkoutUrl.protocol!=="https:"||checkoutUrl.hostname!=="checkout.stripe.com")throw Error("PIN_AI_MONTHLY_CHECKOUT_URL_INVALID");
   return {id:session.id,url:session.url};
  },
  readSubscription,
  async closeCheckout(scope:MonthlyScope,sessionId:string){
   const ref=(x:unknown)=>typeof x==="string"?x:x&&typeof x==="object"&&"id" in x?x.id:null;
   const read=async()=>{
    const session=await stripe.checkout.sessions.retrieve(sessionId);
    const metadata=monthlySubscriptionMetadata(scope);
    if(session.id!==sessionId||session.livemode!==live||session.mode!=="subscription"||ref(session.customer)!==scope.stripeCustomerId||
     Object.entries(metadata).some(([k,v])=>session.metadata?.[k]!==v))throw Error("PIN_AI_MONTHLY_CHECKOUT_EVIDENCE_INVALID");
    return session;
   };
   let session=await read();
   if(session.status==="open"){
    try{await stripe.checkout.sessions.expire(sessionId,{}, {idempotencyKey:`pin-ai-monthly:${scope.id}:${scope.revision}:expire`});}
    catch(error){session=await read();if(session.status==="open")throw error;}
    session=await read();
   }
   if(session.status==="expired"&&session.payment_status==="unpaid"&&!session.subscription)return {kind:"expired" as const};
   const subscriptionId=ref(session.subscription);
   if(session.status==="complete"&&typeof subscriptionId==="string")return {kind:"subscription" as const,subscriptionId};
   throw Error("PIN_AI_MONTHLY_CHECKOUT_EXPIRY_UNVERIFIED");
  },
  async cancelAtRenewal(scope:MonthlyScope,forceTerminal=false){
   if(!scope.stripeSubscriptionId)throw Error("PIN_AI_MONTHLY_NO_SUBSCRIPTION");
   const before=await readSubscription(scope,scope.stripeSubscriptionId);
   if(before.subscription.status==="canceled")return before;
   if(forceTerminal||["incomplete","incomplete_expired","unpaid"].includes(before.subscription.status)){
    if(before.subscription.status==="incomplete_expired")return before;
    await stripe.subscriptions.cancel(scope.stripeSubscriptionId,{invoice_now:false,prorate:false},{idempotencyKey:`pin-ai-monthly:${scope.id}:${scope.revision}:cancel-terminal`});
   }else if(!before.subscription.cancel_at_period_end){
    await stripe.subscriptions.update(scope.stripeSubscriptionId,{cancel_at_period_end:true},{idempotencyKey:`pin-ai-monthly:${scope.id}:${scope.revision}:cancel`});
   }
   const read=await readSubscription(scope,scope.stripeSubscriptionId);
   if(forceTerminal?read.subscription.status!=="canceled":!read.subscription.cancel_at_period_end&&read.subscription.status!=="canceled")throw Error("PIN_AI_MONTHLY_CANCELLATION_UNCONFIRMED");
   return read;
  },
 };
}
