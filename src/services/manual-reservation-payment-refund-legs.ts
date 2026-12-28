import type {PrismaClient,Prisma} from "@prisma/client";
import type Stripe from "stripe";
import type {RefundPort} from "./manual-reservation-payment-refund";
import {runIngestTransaction} from "./direct-booking-ingest-transaction";
import {createDirectBookingStripeRefund} from "./direct-booking-stripe-refund.service";

type Leg={requestId:string;paymentIntentId:string;amountCents:number;state:string;refundId:string|null;providerStatus:string|null;failureReason:string|null};
type Parent={requestId:string;reservationId:string;accountId:string;currency:string;amountCents:number;priorRefundCents:number;multiPayment:boolean};
export async function readManualRefundLegSummary(db:Pick<PrismaClient,"$queryRawUnsafe">,requestId:string){
 const legs=await db.$queryRawUnsafe<Leg[]>('SELECT * FROM "ManualReservationPaymentRefundLeg" WHERE "requestId"=$1 ORDER BY "paymentIntentId"',requestId);
 const total=legs.reduce((n,l)=>n+l.amountCents,0),confirmed=legs.reduce((n,l)=>n+(l.state==="SUCCEEDED"&&l.providerStatus==="succeeded"&&l.refundId?l.amountCents:0),0);
 const review=legs.some(l=>l.state==="REVIEW"||l.state==="FAILED");
 const disputed=legs.reduce((n,l)=>n+(l.state==="FAILED"&&l.failureReason==="charge_for_pending_refund_disputed"?l.amountCents:0),0);
 return {legs,total,confirmed,disputed,pending:total-confirmed,review,state:legs.length&&confirmed===total?"SUCCEEDED":review?"REVIEW":legs.some(l=>l.state!=="REQUESTED")?"PENDING":"REQUESTED"};
}
/** Each charge has its own durable claim, provider idempotency and receipt.
 * Do not retry a create after an ambiguous response. */
export async function processManualRefundLegs(prisma:PrismaClient,stripe:RefundPort,parent:Parent){
 if(!parent.multiPayment)throw Error("MULTI_REFUND_REQUIRED");
 const initial=await readManualRefundLegSummary(prisma,parent.requestId);
 if(!initial.legs.length||initial.total!==parent.amountCents)throw Error("REFUND_ALLOCATIONS_INVALID");
 for(const leg of initial.legs){
  const [claimed]=await prisma.$queryRawUnsafe<Leg[]>(`UPDATE "ManualReservationPaymentRefundLeg" SET "state"='SUBMITTING',"updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC' WHERE "requestId"=$1 AND "paymentIntentId"=$2 AND "state"='REQUESTED' RETURNING *`,leg.requestId,leg.paymentIntentId);
  if(!claimed&&!((leg.state==="PENDING"||leg.state==="REVIEW")&&leg.refundId))continue;
  const metadata={flow:"manual_reservation_payment_refund",requestId:parent.requestId,reservationId:parent.reservationId,paymentIntentId:leg.paymentIntentId};
  try{
   const refund=claimed?(await createDirectBookingStripeRefund({stripeClient:stripe,connectedAccountId:parent.accountId,params:{
    payment_intent:leg.paymentIntentId,amount:leg.amountCents,refund_application_fee:false,metadata},
    options:{idempotencyKey:"pingo-manual-refund-leg-v1:"+parent.requestId+":"+leg.paymentIntentId}})).refund:
    await stripe.refunds.retrieve(leg.refundId!,{},{stripeAccount:parent.accountId});
   if(!refund.id?.startsWith("re_")||(leg.refundId&&leg.refundId!==refund.id)||refund.payment_intent!==leg.paymentIntentId||
    refund.currency!==parent.currency||refund.amount!==leg.amountCents||!Object.entries(metadata).every(([k,v])=>refund.metadata?.[k]===v))
    throw Error("REFUND_SCOPE_MISMATCH");
   const state=refund.status==="succeeded"?"SUCCEEDED":refund.status==="pending"||refund.status==="requires_action"?"PENDING":
    refund.status==="failed"||refund.status==="canceled"?"FAILED":"REVIEW";
   await prisma.$executeRawUnsafe(`UPDATE "ManualReservationPaymentRefundLeg" SET "state"=$3,"refundId"=$4,"providerStatus"=$5,"failureReason"=$6,
    "updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC' WHERE "requestId"=$1 AND "paymentIntentId"=$2 AND "state" NOT IN ('SUCCEEDED','FAILED') AND ("refundId" IS NULL OR "refundId"=$4)`,
    leg.requestId,leg.paymentIntentId,state,refund.id,refund.status,refund.status==="failed"?refund.failure_reason??null:null);
  }catch{
   await prisma.$executeRawUnsafe(`UPDATE "ManualReservationPaymentRefundLeg" SET "state"='REVIEW',"updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
    WHERE "requestId"=$1 AND "paymentIntentId"=$2 AND "state" NOT IN ('SUCCEEDED','FAILED')`,leg.requestId,leg.paymentIntentId);
  }
 }
 // Serialize parent summary; failure after success is handled separately by exact provider-event reconciliation.
 return runIngestTransaction(prisma,"MANUAL",async tx=>{
  await tx.$queryRawUnsafe('SELECT "requestId" FROM "ManualReservationPaymentRefund" WHERE "requestId"=$1 FOR UPDATE',parent.requestId);
  const final=await readManualRefundLegSummary(tx as unknown as PrismaClient,parent.requestId);
  if(final.total!==parent.amountCents)throw Error("REFUND_ALLOCATIONS_INVALID");
  const [result]=await tx.$queryRawUnsafe<any[]>(`UPDATE "ManualReservationPaymentRefund" SET "state"=$2,"providerStatus"=$3,
   "updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC' WHERE "requestId"=$1 AND "multiPayment"=TRUE RETURNING *`,
   parent.requestId,final.state,final.state==="SUCCEEDED"?"succeeded":null);
  return result;
 });
}
