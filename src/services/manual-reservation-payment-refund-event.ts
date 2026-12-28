import type {PrismaClient,Prisma,HostPayoutStatus} from "@prisma/client";
import type Stripe from "stripe";
import type {RefundPort} from "./manual-reservation-payment-refund";
import {readManualRefundLegSummary} from "./manual-reservation-payment-refund-legs";
import {runIngestTransaction} from "./direct-booking-ingest-transaction";
import {verifiedManualStripeLinkReservation} from "./manual-reservation-payment-origin";

type Row={requestId:string;reservationId:string;accountId:string;paymentIntentId:string;amountCents:number;currency:string;multiPayment:boolean;priorRefundCents:number;state:string;refundId:string|null;failureReason:string|null};
const eventTypes=new Set(["refund.created","refund.updated","refund.failed"]);
export function isManualRefundEvent(event:Stripe.Event){
 const object=event.data.object as Stripe.Refund;
 return eventTypes.has(event.type)&&object.object==="refund"&&object.metadata?.flow==="manual_reservation_payment_refund";
}
/** A signed event is a hint, never financial proof. Only the same connected
 * account and an exact already-bound refund may correct a cancelled stay.
 * This deliberately never creates a replacement refund or calls operational
 * finalization. An old success event cannot undo a confirmed failure. */
export async function handleVerifiedManualRefundEvent(prisma:PrismaClient,stripe:RefundPort,event:Stripe.Event,live:boolean){
 if(!isManualRefundEvent(event))return "IGNORED";
 const hint=event.data.object as Stripe.Refund,requestId=hint.metadata?.requestId;
 if(event.livemode!==live||!event.account||!requestId||!hint.id?.startsWith("re_"))return "IGNORED";
 const scope=async(reader:Pick<PrismaClient,"$queryRawUnsafe">,lock=false)=>{
  const [parent]=await reader.$queryRawUnsafe<Row[]>(`SELECT f.* FROM "ManualReservationPaymentRefund" f
    JOIN "ManualReservationPaymentCancellation" c ON c."requestId"=f."requestId" AND c."reservationId"=f."reservationId"
    WHERE f."requestId"=$1 AND c."disposition"='REFUND' AND c."amountDueCents"=f."amountCents"${lock?" FOR UPDATE OF f":""}`,requestId);
  if(!parent||parent.accountId!==event.account||hint.metadata?.reservationId!==parent.reservationId)return null;
  const summary=parent.multiPayment?await readManualRefundLegSummary(reader,requestId):null;
  const target=summary?summary.legs.find(l=>l.paymentIntentId===hint.metadata?.paymentIntentId):parent;
  if(!target||hint.payment_intent!==target.paymentIntentId||hint.amount!==target.amountCents||hint.currency!==parent.currency)return null;
  // An event may beat the local create receipt. Let Stripe retry instead of
  // adopting an unbound ID or acknowledging a lost race as complete.
  if(!target.refundId)throw Error("MANUAL_REFUND_RECEIPT_NOT_BOUND");
  if(target.refundId!==hint.id)return null;
  return {parent,target};
 };
 const initial=await scope(prisma);if(!initial)return "IGNORED";
 // Provider readback must not hold a serializable database row lock while
 // the worker is persisting sibling receipts or the refund parent summary.
 const proof=await stripe.refunds.retrieve(initial.target.refundId!,{},{stripeAccount:initial.parent.accountId});
 const verifyProof=({parent,target}:NonNullable<Awaited<ReturnType<typeof scope>>>)=>{
  if(proof.id!==target.refundId||proof.payment_intent!==target.paymentIntentId||proof.amount!==target.amountCents||proof.currency!==parent.currency||
     proof.metadata?.flow!=="manual_reservation_payment_refund"||proof.metadata?.requestId!==requestId||proof.metadata?.reservationId!==parent.reservationId||
     (parent.multiPayment&&proof.metadata?.paymentIntentId!==target.paymentIntentId))throw Error("MANUAL_REFUND_READBACK_MISMATCH");
 };
 verifyProof(initial);
 // Successful/pending events need no write lock: normal processing and
 // financial acknowledgement stay with the durable refund worker.
 if(proof.status!=="failed"&&proof.status!=="canceled")return "NO_FAILURE";
 // Only retry the database-only correction, never a refund creation. The
 // exact provider receipt and current cancellation are validated again.
 return runIngestTransaction(prisma,"MANUAL",async tx=>{
  const current=await scope(tx,true);if(!current)return "IGNORED";
  verifyProof(current);
  const {parent,target}=current;
  if(target.state==="FAILED")return "ALREADY_REVIEW";
  const b=await tx.reservation.findUnique({where:{id:parent.reservationId},include:{property:{select:{organizationId:true}}}});
  if(!b||b.status!=="CANCELLED"||!await verifiedManualStripeLinkReservation(tx,b,b.property.organizationId))throw Error("CANCELLED_PAYMENT_SCOPE_MISMATCH");
  if(parent.multiPayment){
    await tx.$executeRawUnsafe(`UPDATE "ManualReservationPaymentRefundLeg" SET "state"='FAILED',"providerStatus"=$3,"failureReason"=$4,
     "updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC' WHERE "requestId"=$1 AND "paymentIntentId"=$2`,requestId,target.paymentIntentId,proof.status,proof.status==="failed"?proof.failure_reason??null:null);
  }
  await tx.$executeRawUnsafe(`UPDATE "ManualReservationPaymentRefund" SET "state"=$2,"providerStatus"=$3,"failureReason"=$4,
    "updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC' WHERE "requestId"=$1`,requestId,parent.multiPayment?"REVIEW":"FAILED",parent.multiPayment?null:proof.status,parent.multiPayment?null:proof.status==="failed"?proof.failure_reason??null:null);
  const next=parent.multiPayment?await readManualRefundLegSummary(tx as unknown as PrismaClient,requestId):null;
  if(next&&next.total!==parent.amountCents)throw Error("REFUND_ALLOCATIONS_INVALID");
  const confirmed=next?.confirmed??0,returned=parent.priorRefundCents+confirmed,collected=Math.round(Number(b.amountCollected)*100);
  if(returned>=collected)throw Error("REFUND_REVERSAL_BALANCE_INVALID");
  const raw=(b.externalRaw&&typeof b.externalRaw==="object"&&!Array.isArray(b.externalRaw)?b.externalRaw:{}) as Record<string,unknown>;
  const previous=(parent.multiPayment?raw.manualMultiRefund:raw.refund) as Record<string,unknown>|undefined;
  const correction={requestId,refundId:proof.id,paymentIntentId:target.paymentIntentId,providerStatus:proof.status,failureReason:proof.failure_reason??null,confirmedCents:confirmed,
    outstandingCents:parent.amountCents-confirmed,previouslyAcknowledged:target.state==="SUCCEEDED",checkedAt:new Date().toISOString()};
  // Only correct financial acknowledgement if all legs were formerly accepted;
  // pre-settlement failure leaves prior PAID accounting unchanged.
  const hadAcknowledgement=previous&&(parent.multiPayment?previous.requestId===requestId:previous.stripeRefundId===proof.id);
  const previousPayout=previous?.previousHostPayoutStatus;
  const recoverablePayout=new Set(["NOT_APPLICABLE","BLOCKED","PENDING_CONNECT","ROUTED_TO_CONNECT","PAID_TO_HOST","FAILED"]);
  const payout=returned>0?"PARTIALLY_REFUNDED":typeof previousPayout==="string"&&recoverablePayout.has(previousPayout)?previousPayout as HostPayoutStatus:"BLOCKED";
  const revised=parent.multiPayment?{...raw,manualMultiRefund:{...previous,requestId,confirmedCents:confirmed,priorRefundCents:parent.priorRefundCents,
     totalReturnedCents:returned,status:"REVIEW",allocations:next!.legs.map(l=>({stripeRefundId:l.refundId,paymentIntentId:l.paymentIntentId,amountCents:l.amountCents,state:l.state,providerStatus:l.providerStatus,failureReason:l.failureReason}))}}:
    {...raw,refund:{...previous,stripeRefundId:proof.id,status:proof.status,amount:0,amountCents:0,
       isFullRefund:false},refunds:Array.isArray(raw.refunds)?raw.refunds.map(r=>r&&typeof r==="object"&&(r as any).stripeRefundId===proof.id?{...r,status:proof.status,isFullRefund:false}:r):[]};
  const updated=await tx.reservation.updateMany({where:{id:b.id,status:"CANCELLED",updatedAt:b.updatedAt},data:{
    ...(hadAcknowledgement?{paymentState:returned>0?"PARTIALLY_REFUNDED" as const:"PAID" as const,hostPayoutStatus:payout,hostPayoutLastSyncedAt:new Date(),
      cancellationRefundAmount:confirmed/100,cancellationRefundPercent:Math.round(confirmed*10000/collected)/100}:{}),
    externalRaw:{...revised,manualRefundCorrection:correction} as Prisma.InputJsonValue}});
  if(updated.count!==1)throw Error("REFUND_STATE_CHANGED");
  return "REVIEW";
 });
}
