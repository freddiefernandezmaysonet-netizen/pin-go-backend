import {PIN_AI_MONTHLY_SUBSCRIPTION_FLOW, PIN_AI_MONTHLY_TERMS} from "./monthly-membership.policy.js";
/** Provider readback projection only. No base membership writes or payment actions. */
export type MonthlyScope={id:string;revision:number;organizationId:string;propertyId:string;stripeCustomerId:string;stripePriceId:string;stripeSubscriptionId:string|null;stripeInvoiceId:string|null;stripeChargeId?:string|null;stripePaymentIntentId?:string|null;paidFrom:Date|null;paidThrough:Date|null};
type StripeRef=string|{id:string}|null|undefined;
const id=(x:StripeRef)=>typeof x==="string"?x:x?.id??null;
type StripePrice={id:string;currency:string;unit_amount:number|null;recurring?:{interval:string;interval_count:number;usage_type?:string}|null};
type Line={price:StripePrice|null;quantity:number|null;period?:{start:number;end:number};proration?:boolean};
export type MonthlyStripeSubscription={id:string;livemode:boolean;customer:StripeRef;status:string;metadata:Record<string,string>;items:{data:Line[]};cancel_at_period_end:boolean;current_period_start:number;current_period_end:number;latest_invoice:StripeRef};
export type MonthlyStripeInvoice={id:string;livemode:boolean;subscription:StripeRef;customer:StripeRef;status:string|null;paid:boolean;currency:string;amount_due:number;amount_paid:number;charge?:StripeRef;payment_intent?:StripeRef;lines:{data:Line[];has_more:boolean};};
const exactPrice=(line:Line,priceId:string)=>line.quantity===1&&line.price?.id===priceId&&line.price.currency==="usd"&&line.price.unit_amount===PIN_AI_MONTHLY_TERMS.amountCents&&line.price.recurring?.interval==="month"&&line.price.recurring.interval_count===1&&line.price.recurring.usage_type==="licensed";
export function monthlySubscriptionMetadata(scope:MonthlyScope){return {flow:PIN_AI_MONTHLY_SUBSCRIPTION_FLOW,membershipId:scope.id,membershipRevision:String(scope.revision),organizationId:scope.organizationId,propertyId:scope.propertyId};}
export function validateMonthlySubscription(scope:MonthlyScope, sub:MonthlyStripeSubscription, live:boolean){
 const meta=monthlySubscriptionMetadata(scope);
 if(!scope.id||!scope.organizationId||!scope.propertyId||!scope.stripeCustomerId||!scope.stripePriceId||sub.livemode!==live||id(sub.customer)!==scope.stripeCustomerId||
  (scope.stripeSubscriptionId&&sub.id!==scope.stripeSubscriptionId)||Object.entries(meta).some(([k,v])=>sub.metadata[k]!==v)||sub.items.data.length!==1||!exactPrice(sub.items.data[0],scope.stripePriceId))throw Error("PIN_AI_MONTHLY_SUBSCRIPTION_EVIDENCE_MISMATCH");
}
export function resolveMonthlyEvidence(scope:MonthlyScope,sub:MonthlyStripeSubscription,invoice:MonthlyStripeInvoice|null,now:Date,live:boolean){
 validateMonthlySubscription(scope,sub,live);
 if(!Number.isFinite(+now))throw Error("INVALID_PIN_AI_MONTHLY_TIME");
 const common={stripeSubscriptionId:sub.id,cancelAtPeriodEnd:sub.cancel_at_period_end,stripeChargeId:scope.stripeChargeId??null,stripePaymentIntentId:scope.stripePaymentIntentId??null};
 if(["canceled","incomplete_expired","unpaid"].includes(sub.status))return {...common,state:["canceled","incomplete_expired"].includes(sub.status)?"CANCELED" as const:"INACTIVE" as const,paidFrom:scope.paidFrom,paidThrough:scope.paidThrough,stripeInvoiceId:scope.stripeInvoiceId};
 if(invoice){
  if(invoice.livemode!==live||id(invoice.customer)!==scope.stripeCustomerId||id(invoice.subscription)!==sub.id||invoice.id!==id(sub.latest_invoice)||invoice.currency!=="usd")throw Error("PIN_AI_MONTHLY_INVOICE_SCOPE_MISMATCH");
  if(invoice.paid&&invoice.status==="paid"){
   if(invoice.lines.has_more||invoice.lines.data.length!==1||!exactPrice(invoice.lines.data[0],scope.stripePriceId)||invoice.lines.data[0].proration===true||invoice.amount_due<1000||invoice.amount_paid<invoice.amount_due)throw Error("PIN_AI_MONTHLY_INVOICE_AMOUNT_MISMATCH");
   const period=invoice.lines.data[0].period;
   if(!period||!Number.isSafeInteger(period.start)||!Number.isSafeInteger(period.end)||period.start!==sub.current_period_start||period.end!==sub.current_period_end||period.end<=period.start)throw Error("PIN_AI_MONTHLY_INVOICE_PERIOD_MISMATCH");
   const from=new Date(period.start*1000),through=new Date(period.end*1000);
   if((sub.status==="active"||sub.status==="past_due")&&+from<=+now&&+now<+through)return {...common,state:"PAID" as const,paidFrom:from,paidThrough:through,stripeInvoiceId:invoice.id,stripeChargeId:id(invoice.charge),stripePaymentIntentId:id(invoice.payment_intent)};
  }
 }
 // Keep already paid coverage on a renewal failure only through its original expiry.
 if(scope.paidFrom&&scope.paidThrough&&scope.stripeInvoiceId&&+scope.paidFrom<=+now&&+now<+scope.paidThrough&&["active","past_due"].includes(sub.status))return {...common,state:"PAID" as const,paidFrom:scope.paidFrom,paidThrough:scope.paidThrough,stripeInvoiceId:scope.stripeInvoiceId};
 return {...common,state:sub.status==="past_due"?"PAST_DUE" as const:"PAYMENT_PENDING" as const,paidFrom:scope.paidFrom,paidThrough:scope.paidThrough,stripeInvoiceId:scope.stripeInvoiceId};
}
