/**
 * Read-only calculation for the paid MANUAL flow. A price reduction can
 * leave the collected balance above the current quoted stay price.
 * Never infer funds from amountDifference, a Checkout ID or APPLIED alone.
 * The caller must supply exact current provider evidence scoped to the
 * verified connected account before committing any refund intent.
 */
type ChargeEvidence = {
 paymentIntentId: string;
 accountId: string;
 currency: string;
 receivedCents: number;
 refundedCents: number;
 status: string;
};
type AppliedCharge = {
 modificationId: string;
 paymentIntentId: string;
 additionalChargeCents: number;
 stripeConnectedAccountId: string;
 currency: string;
 status: string;
 stripePaymentStatus: string;
};
function cents(value:number){return Number.isSafeInteger(value)&&value>=0;}
export function calculateManualPaymentBalance(input:{
 accountId:string;currency:string;originalPaymentIntentId:string;originalAmountCents:number;
 amountCollectedCents:number;additional:AppliedCharge[];providerEvidence:ChargeEvidence[];
}){
 const fail=()=>{throw Error("MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED");};
 if(!input.accountId||!input.currency||!input.originalPaymentIntentId||!cents(input.originalAmountCents)||
  input.originalAmountCents===0||!cents(input.amountCollectedCents))return fail();
 const expected=new Map<string,number>([[input.originalPaymentIntentId,input.originalAmountCents]]);
 const modificationIds=new Set<string>();
 for(const a of input.additional){
  if(!a.modificationId||modificationIds.has(a.modificationId)||!a.paymentIntentId||expected.has(a.paymentIntentId)||
   a.status!=="APPLIED"||a.stripePaymentStatus!=="paid"||a.stripeConnectedAccountId!==input.accountId||
   a.currency!==input.currency||!cents(a.additionalChargeCents)||a.additionalChargeCents===0)return fail();
  modificationIds.add(a.modificationId);expected.set(a.paymentIntentId,a.additionalChargeCents);
 }
 if(input.providerEvidence.length!==expected.size)return fail();
 const seen=new Set<string>();
 const balances=input.providerEvidence.map(c=>{
  if(seen.has(c.paymentIntentId)||!expected.has(c.paymentIntentId)||c.accountId!==input.accountId||
   c.currency!==input.currency||c.status!=="succeeded"||!cents(c.receivedCents)||!cents(c.refundedCents)||
   c.receivedCents!==expected.get(c.paymentIntentId)||c.refundedCents>c.receivedCents)return fail();
  seen.add(c.paymentIntentId);
  return {paymentIntentId:c.paymentIntentId,receivedCents:c.receivedCents,refundedCents:c.refundedCents,availableCents:c.receivedCents-c.refundedCents};
 });
 const collectedCents=balances.reduce((sum,c)=>sum+c.receivedCents,0);
 const availableCents=balances.reduce((sum,c)=>sum+c.availableCents,0);
 if(!cents(collectedCents)||!cents(availableCents)||collectedCents!==input.amountCollectedCents)return fail();
 // Stable allocation, original first, remaining intents ordered by ID. A
 // committed plan must be persisted before submission; this never calls Stripe.
 balances.sort((a,b)=>a.paymentIntentId===input.originalPaymentIntentId?-1:b.paymentIntentId===input.originalPaymentIntentId?1:a.paymentIntentId.localeCompare(b.paymentIntentId));
 return {collectedCents,availableCents,balances};
}
export function planManualPaymentRefund(balance:ReturnType<typeof calculateManualPaymentBalance>,amountCents:number){
 if(!cents(amountCents)||amountCents>balance.availableCents)throw Error("MANUAL_STRIPE_REFUND_AMOUNT_INVALID");
 let remaining=amountCents;
 const allocations:{paymentIntentId:string;amountCents:number}[]=[];
 for(const c of balance.balances){
  const amount=Math.min(remaining,c.availableCents);
  if(amount>0)allocations.push({paymentIntentId:c.paymentIntentId,amountCents:amount});
  remaining-=amount;
 }
 if(remaining!==0)throw Error("MANUAL_STRIPE_REFUND_AMOUNT_INVALID");
 return allocations;
}

/** Connect the arithmetic to the durable manual-payment receipts. Read-only:
 * never issue a refund or assume that the checkout amount equals actual funds.
 * Additional receipts are stored in the same manual-payment table and bound to
 * the existing reservation; original receipt remains unchanged. */
import type {PrismaClient} from "@prisma/client";
import type Stripe from "stripe";
import {verifiedManualStripeLinkReservation} from "./manual-reservation-payment-origin";
export type BalanceStripe={paymentIntents:{retrieve(id:string,params:Stripe.PaymentIntentRetrieveParams,options:Stripe.RequestOptions):Promise<Stripe.PaymentIntent>};refunds?:{list(params:Stripe.RefundListParams,options:Stripe.RequestOptions):Promise<Stripe.ApiList<Stripe.Refund>>}};
export async function readVerifiedManualPaymentBalance(prisma:PrismaClient,stripe:BalanceStripe,input:{organizationId:string;reservationId:string;live:boolean}){
 const b=await prisma.reservation.findFirst({where:{id:input.reservationId,property:{organizationId:input.organizationId}}});
 if(!b||!await verifiedManualStripeLinkReservation(prisma,b,input.organizationId))throw Error("MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED");
 const receipts=await prisma.$queryRawUnsafe<{id:string;accountId:string;currency:string;amountCents:number;acceptedPaymentIntentId:string|null;targetReservationId:string|null;organizationId:string;propertyId:string}[]>(`
  SELECT "id","accountId","currency","amountCents","acceptedPaymentIntentId","targetReservationId","organizationId","propertyId" FROM "ManualReservationPaymentRequest"
  WHERE "organizationId"=$1 AND "propertyId"=$2 AND "state"='CONFIRMED' AND ("reservationId"=$3 OR "targetReservationId"=$3)
  ORDER BY "createdAt","id"`,input.organizationId,b.propertyId,b.id);
 const original=receipts.find(r=>r.id===b.externalId&&!r.targetReservationId);
 if(!original||!original.acceptedPaymentIntentId||original.acceptedPaymentIntentId!==b.stripePaymentIntentId||original.accountId!==b.stripeConnectedAccountId)
  throw Error("MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED");
 const providerEvidence:ChargeEvidence[]=[];
 const confirmedRefunds:{refundId:string;paymentIntentId:string;amountCents:number}[]=[];
 const additional:AppliedCharge[]=[];
 for(const r of receipts){
  if(!r.acceptedPaymentIntentId||r.accountId!==original.accountId||r.currency!==original.currency||
    (r.id!==original.id&&r.targetReservationId!==b.id))throw Error("MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED");
  const pi=await stripe.paymentIntents.retrieve(r.acceptedPaymentIntentId,{expand:["latest_charge"]},{stripeAccount:r.accountId});
  const charge=pi.latest_charge;
  if(pi.id!==r.acceptedPaymentIntentId||pi.livemode!==input.live||pi.currency!==r.currency||pi.amount!==r.amountCents||
    pi.status!=="succeeded"||pi.metadata?.flow!=="manual_reservation_payment"||pi.metadata?.requestId!==r.id||
    pi.metadata?.organizationId!==r.organizationId||pi.metadata?.propertyId!==r.propertyId||
    !charge||typeof charge==="string"||charge.livemode!==input.live||charge.payment_intent!==pi.id||
    charge.currency!==r.currency||charge.amount!==r.amountCents||!charge.paid||!charge.captured||charge.disputed||
    charge.status!=="succeeded")throw Error("MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED");
  // Charge.amount_refunded alone does not establish all individual refund
  // outcomes. Confirm any prior refunds independently; pending/unknown
  // refunds are treated as a balance-review condition, never spare funds.
  {
   if(!stripe.refunds?.list)throw Error("MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED");
   const result=await stripe.refunds.list({payment_intent:pi.id,limit:100},{stripeAccount:r.accountId});
   if(result.has_more||result.data.some(f=>f.payment_intent!==pi.id||f.currency!==r.currency||!["succeeded","failed","canceled"].includes(f.status??""))||
      new Set(result.data.map(f=>f.id)).size!==result.data.length||
      result.data.reduce((sum,f)=>sum+(f.status==="succeeded"?f.amount:0),0)!==charge.amount_refunded)throw Error("MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED");
   for(const refund of result.data)if(refund.status==="succeeded"){
     if(!refund.id?.startsWith("re_")||!Number.isSafeInteger(refund.amount)||refund.amount<=0)throw Error("MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED");
     confirmedRefunds.push({refundId:refund.id,paymentIntentId:pi.id,amountCents:refund.amount});
   }
  }
  providerEvidence.push({paymentIntentId:pi.id,accountId:r.accountId,currency:r.currency,receivedCents:pi.amount_received,refundedCents:charge.amount_refunded,status:pi.status});
  if(r.id!==original.id)additional.push({modificationId:r.id,paymentIntentId:pi.id,additionalChargeCents:r.amountCents,
    stripeConnectedAccountId:r.accountId,currency:r.currency,status:"APPLIED",stripePaymentStatus:"paid"});
 }
 const balance=calculateManualPaymentBalance({accountId:original.accountId,currency:original.currency,originalPaymentIntentId:original.acceptedPaymentIntentId,
  originalAmountCents:original.amountCents,amountCollectedCents:Math.round(Number(b.amountCollected)*100),additional,providerEvidence});
 return {...balance,confirmedRefunds,reservationId:b.id,organizationId:input.organizationId,reservationVersion:b.updatedAt.toISOString(),accountId:original.accountId,currency:original.currency};
}
