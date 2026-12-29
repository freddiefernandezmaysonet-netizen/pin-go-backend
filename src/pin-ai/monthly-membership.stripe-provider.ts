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
  async cancelAtRenewal(scope:MonthlyScope){
   if(!scope.stripeSubscriptionId)throw Error("PIN_AI_MONTHLY_NO_SUBSCRIPTION");
   await readSubscription(scope,scope.stripeSubscriptionId);
   await stripe.subscriptions.update(scope.stripeSubscriptionId,{cancel_at_period_end:true},{idempotencyKey:`pin-ai-monthly:${scope.id}:${scope.revision}:cancel`});
   const read=await readSubscription(scope,scope.stripeSubscriptionId);
   if(!read.subscription.cancel_at_period_end&&read.subscription.status!=="canceled")throw Error("PIN_AI_MONTHLY_CANCELLATION_UNCONFIRMED");
   return read;
  },
 };
}
