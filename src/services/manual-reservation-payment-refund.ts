import {settledBasisForReservation,matchesSettledProviderBalance} from "./manual-reservation-adjusted-balance";
import {CancellationActor, type PrismaClient, type Prisma} from "@prisma/client";
import type Stripe from "stripe";
import {evaluateCancellationPolicy,type CancellationPolicySnapshot} from "./cancellation-policy.service";
import {verifiedManualStripeLinkReservation} from "./manual-reservation-payment-origin";
import {formatInTimeZone} from "date-fns-tz";
import {persistChannexAriReservationIntent} from "../pms/outbound/channex-ari-reservation-producer.service";
import {capturePinAIReservationService} from "../pin-ai/reservation-service-evidence.js";
import {readVerifiedManualPaymentBalance,planManualPaymentRefund,type BalanceStripe} from "./manual-reservation-payment-balance";
import {processManualRefundLegs,readManualRefundLegSummary} from "./manual-reservation-payment-refund-legs";
import {reductionRefundSummary,readManualNoRefundOperation} from "./manual-reservation-reduction-refund";
import {runIngestTransaction} from "./direct-booking-ingest-transaction";
import {createDirectBookingStripeRefund} from "./direct-booking-stripe-refund.service";

type RefundRow={requestId:string;reservationId:string;accountId:string;paymentIntentId:string;amountCents:number;currency:string;
 actor:"HOST"|"GUEST";multiPayment?:boolean;priorRefundCents?:number;evaluation:unknown;state:"REQUESTED"|"SUBMITTING"|"PENDING"|"SUCCEEDED"|"FAILED"|"REVIEW";refundId:string|null;providerStatus:string|null;failureReason:string|null};
export type RefundPort={refunds:{create(params:Stripe.RefundCreateParams,options?:Stripe.RequestOptions):Promise<Stripe.Refund>;
 retrieve(id:string,params:Stripe.RefundRetrieveParams,options:Stripe.RequestOptions):Promise<Stripe.Refund>}};

/** Exact original paid request and frozen rules; the host's explicit full
 * cancellation action matches existing Direct Booking refund behavior.
 * Guest eligibility and amount must come from the existing policy engine.
 * Nothing is charged/refunded by the calculation or staging transaction. */
export async function prepareManualStripeCancellation(prisma:PrismaClient,input:{organizationId:string;reservationId:string;actor:"HOST"|"GUEST";now:Date;commit?:{reason:string;requestedByUserId?:string|null};balanceProvider?:{stripe:BalanceStripe;live:boolean}}){
 const additional=await prisma.$queryRawUnsafe<{id:string}[]>(`SELECT "id" FROM "ManualReservationPaymentRequest" WHERE "targetReservationId"=$1 AND "organizationId"=$2 AND "state"='CONFIRMED'`,input.reservationId,input.organizationId);
 let balance:Awaited<ReturnType<typeof readVerifiedManualPaymentBalance>>|undefined;
 const committed=await prisma.reservation.findFirst({where:{id:input.reservationId,property:{organizationId:input.organizationId}},select:{status:true,totalAmount:true,amountCollected:true}});
 const adjusted=!!committed&&Math.round(Number(committed.totalAmount)*100)!==Math.round(Number(committed.amountCollected)*100);
 if((additional.length||adjusted)&&input.balanceProvider){
  if(committed?.status==="ACTIVE")balance=await readVerifiedManualPaymentBalance(prisma,input.balanceProvider.stripe,{organizationId:input.organizationId,reservationId:input.reservationId,live:input.balanceProvider.live});
 }
 return prisma.$transaction(async tx=>{
  const b=await tx.reservation.findFirst({where:{id:input.reservationId,property:{organizationId:input.organizationId}},include:{property:{select:{organizationId:true,timezone:true,distributionEnabled:true,distributionStatus:true}}}});
  if(!b||!await verifiedManualStripeLinkReservation(tx,b,input.organizationId))throw Error("MANUAL_STRIPE_PAYMENT_NOT_VERIFIED");
  const [original]=await tx.$queryRawUnsafe<{id:string;amountCents:number;quote:{cancellationPolicySnapshot:CancellationPolicySnapshot}}[]>(`
    SELECT "id","amountCents","quote" FROM "ManualReservationPaymentRequest" WHERE "id"=$1 FOR UPDATE`,b.externalId);
  const pendingChange=await tx.$queryRawUnsafe<{id:string}[]>('SELECT "id" FROM "ManualReservationPaymentRequest" WHERE "targetReservationId"=$1 AND "state" NOT IN (\'CONFIRMED\',\'CLOSED_UNPAID\') LIMIT 1',b.id);
  if(pendingChange.length)throw Error("ACTIVE_RESERVATION_MODIFICATION_EXISTS");
  const [prior]=await tx.$queryRawUnsafe<RefundRow[]>('SELECT * FROM "ManualReservationPaymentRefund" WHERE "requestId"=$1',original.id);
  const [previousDecision]=await tx.$queryRawUnsafe<{disposition:string;evaluation:ReturnType<typeof evaluateCancellationPolicy>}[]>('SELECT "disposition","evaluation" FROM "ManualReservationPaymentCancellation" WHERE "requestId"=$1',original.id);
  if(previousDecision&&previousDecision.disposition!=="APPROVAL_REQUIRED"&&b.status==="CANCELLED")return {kind:"ALREADY_CANCELLED" as const,evaluation:previousDecision.evaluation,refund:prior??null};
  if(prior&&!input.commit)return {kind:"REFUND" as const,refund:prior};
  const collected=Math.round(Number(b.amountCollected)*100);
  const quoted=Math.round(Number(b.totalAmount)*100);
  const retained=quoted!==collected;
  // Gross may exceed the current quoted stay price after an applied
  // reduction. Explicit no-refund and verified approved-refund decisions are
  // separate; never count a refunded reduction twice in cancellation policy.
  let reductionRefundCents=0;
  if(retained){
    const adjustedBasis=await settledBasisForReservation(tx,b as any,input.organizationId);
    if(adjustedBasis&&b.currency&&b.stripeConnectedAccountId&&matchesSettledProviderBalance(adjustedBasis,balance,{reservationId:b.id,organizationId:input.organizationId,accountId:b.stripeConnectedAccountId,currency:b.currency,version:b.updatedAt.toISOString()})){
      reductionRefundCents=adjustedBasis.refundCents;
    }else{
    const history=await tx.reservationModification.findMany({where:{reservationId:b.id,requestSource:"MANUAL_STRIPE_GUEST_REDUCTION",status:"APPLIED"},orderBy:{appliedAt:"desc"},take:2});
    const reduction=history[0],consent=reduction?.guestConfirmation as any;
    if(history.length!==1||!reduction.appliedAt||consent?.confirmed!==true||
      consent.originalAmountCollectedCents!==collected||Math.round(Number(reduction.currentTotalAmount)*100)!==collected||
      Math.round(Number(reduction.proposedTotalAmount)*100)!==quoted||quoted<=0||quoted>=collected||
      reduction.proposedCheckIn.getTime()!==b.checkIn.getTime()||reduction.proposedCheckOut.getTime()!==b.checkOut.getTime())
      throw Error("MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED");
    if(reduction.financialAction==="NO_REFUND_DUE_CONFIRMATION_REQUIRED"){
      if(consent.acceptedNoRefundReduction!==true)throw Error("MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED");
      const operation=await readManualNoRefundOperation(tx,reduction.id);
      if(!operation||operation==="CLAIMED")throw Error("MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED");

    }else if(reduction.financialAction==="REDUCTION_REVIEW_REQUIRED"){
      const summary=await reductionRefundSummary(tx,reduction.id);
      if(!summary||summary.state!=="SUCCEEDED"||summary.confirmed!==collected-quoted||summary.row.reservationId!==b.id||
         summary.row.accountId!==b.stripeConnectedAccountId||summary.row.operationsState==="CLAIMED"||!balance||summary.legs.some(l=>!balance!.confirmedRefunds.some(r=>r.refundId===l.refundId&&r.paymentIntentId===l.paymentIntentId&&r.amountCents===l.amountCents)))
         throw Error("MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED");

      reductionRefundCents=summary.confirmed;
    }else throw Error("MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED");
    }
  }
  // A pending amount reduction has not modified the stay. Do not race it with
  // cancellation until it is resolved or explicitly withdrawn.
  const activeReduction=await tx.reservationModification.findFirst({where:{reservationId:b.id,requestSource:"MANUAL_STRIPE_GUEST_REDUCTION",
    status:{in:["HOST_APPROVAL_REQUIRED","APPLYING","PAYMENT_PROCESSING"]}},select:{id:true}});
  if(activeReduction)throw Error("ACTIVE_RESERVATION_MODIFICATION_EXISTS");
  const multi=additional.length>0||retained;
  if(b.status!=="ACTIVE"||b.paymentState!=="PAID"||
     (!multi&&(collected!==original.amountCents||Math.round(Number(b.totalAmount)*100)!==original.amountCents))||
     (multi&&(!balance||balance.reservationVersion!==b.updatedAt.toISOString()||balance.reservationId!==b.id||balance.organizationId!==input.organizationId||
         balance.accountId!==b.stripeConnectedAccountId||balance.collectedCents!==collected||balance.currency!==b.currency||(!retained&&quoted!==collected))))
    throw Error("MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED");
  const priorRefundCents=multi?collected-balance!.availableCents:0;
  const available=collected-priorRefundCents;
  if(multi){
    const receipts=await tx.$queryRawUnsafe<{acceptedPaymentIntentId:string;amountCents:number}[]>(`SELECT "acceptedPaymentIntentId","amountCents" FROM "ManualReservationPaymentRequest" WHERE "organizationId"=$1 AND "propertyId"=$2 AND "state"='CONFIRMED' AND ("reservationId"=$3 OR "targetReservationId"=$3)`,input.organizationId,b.propertyId,b.id);
    if(receipts.length!==balance!.balances.length||receipts.some(r=>!balance!.balances.some(c=>c.paymentIntentId===r.acceptedPaymentIntentId&&c.receivedCents===r.amountCents)))throw Error("MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED");
  }
  const snapshot=original.quote.cancellationPolicySnapshot;
  if(!snapshot||!Array.isArray(snapshot.refundRules))throw Error("FROZEN_CANCELLATION_POLICY_REQUIRED");
  const calculated=evaluateCancellationPolicy({snapshot,checkIn:b.checkIn,totalAmount:b.totalAmount,pricingBreakdown:b.pricingBreakdown,
    requestedAt:input.now,actor:input.actor==="HOST"?CancellationActor.HOST:CancellationActor.GUEST});
  const due=input.actor==="HOST"?available:Math.max(0,Math.min(available,calculated.refundAmountCents-(priorRefundCents-reductionRefundCents)));
  const evaluation=input.actor==="HOST"?{...calculated,refundPercent:100,refundAmount:due/100,refundAmountCents:due,
    requiresHostApproval:false,reason:"HOST_FULL_REFUND"}:multi?{...calculated,refundAmount:due/100,refundAmountCents:due}:calculated;
  const commit=async(disposition:"APPROVAL_REQUIRED"|"NO_REFUND"|"DEFERRED"|"REFUND",amountDueCents:number)=>{
   if(!input.commit)return;
   const actor=input.actor==="HOST"?CancellationActor.HOST:CancellationActor.GUEST;
   const reason=input.commit.reason.trim().slice(0,1000);
   if(!reason)throw Error("CANCELLATION_REASON_REQUIRED");
   if(disposition!=="APPROVAL_REQUIRED"){
    // Cancellation supersedes any not-yet-claimed operational date update.
    // Lock/claim checks above plus SERIALIZABLE fencing prevent stale replays.
    if(retained){
      await tx.$executeRawUnsafe(`UPDATE "ManualReservationNoRefundActivation" SET "state"='SUPERSEDED' WHERE "reservationId"=$1 AND "state"='PENDING'`,b.id);
      await tx.$executeRawUnsafe(`UPDATE "ManualReservationReductionRefund" SET "operationsState"='REVIEW' WHERE "reservationId"=$1 AND "operationsState"='PENDING'`,b.id);
    }
    await capturePinAIReservationService(tx,b.id,process.env,new Date(input.now.getTime()-1));
    const updated=await tx.reservation.updateMany({where:{id:b.id,status:"ACTIVE",paymentState:"PAID",updatedAt:b.updatedAt},data:{
      status:"CANCELLED",cancelledAt:input.now,cancelledBy:actor,cancelledByUserId:input.commit.requestedByUserId??null,
      cancellationRequestedAt:input.now,cancellationRequestedBy:actor,cancellationReason:reason,cancellationEvaluatedAt:input.now,cancellationEvaluation:evaluation as unknown as Prisma.InputJsonValue}});
    if(updated.count!==1)throw Error("RESERVATION_CHANGED_REVIEW_REQUIRED");
    if(b.property.distributionEnabled&&b.property.distributionStatus==="ACTIVE"){
      const tz=b.property.timezone??"America/Puerto_Rico";
      await persistChannexAriReservationIntent({db:tx,organizationId:input.organizationId,propertyId:b.propertyId,reservationId:b.id,
        previous:{checkIn:b.checkIn,checkOut:b.checkOut,status:"ACTIVE"},current:{checkIn:b.checkIn,checkOut:b.checkOut,status:"CANCELLED"},
        propertyTimezone:tz,todayDateKey:formatInTimeZone(input.now,tz,"yyyy-MM-dd"),now:input.now});
    }
   }else{
    await tx.reservation.update({where:{id:b.id},data:{cancellationRequestedAt:input.now,cancellationRequestedBy:actor,cancellationReason:reason,cancellationEvaluatedAt:input.now,cancellationEvaluation:evaluation as unknown as Prisma.InputJsonValue}});
   }
   await tx.$executeRawUnsafe(`INSERT INTO "ManualReservationPaymentCancellation" ("requestId","reservationId","actor","reason","disposition","amountDueCents","evaluation")
      VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb) ON CONFLICT ("requestId") DO UPDATE SET "actor"=EXCLUDED."actor","reason"=EXCLUDED."reason","disposition"=EXCLUDED."disposition","amountDueCents"=EXCLUDED."amountDueCents","evaluation"=EXCLUDED."evaluation","updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
      WHERE "ManualReservationPaymentCancellation"."disposition"='APPROVAL_REQUIRED'`,original.id,b.id,input.actor,reason,disposition,amountDueCents,JSON.stringify(evaluation));
  };
  if(input.actor==="GUEST"){
    if(input.now>=b.checkIn)throw Error("STAY_ALREADY_STARTED");
    if(evaluation.requiresHostApproval){await commit("APPROVAL_REQUIRED",evaluation.refundAmountCents);return {kind:"APPROVAL_REQUIRED" as const,evaluation};}
    if(evaluation.refundAmountCents===0){await commit("NO_REFUND",0);return {kind:"NO_REFUND" as const,evaluation};}
    if(!evaluation.eligibleForAutoRefund){await commit("DEFERRED",evaluation.refundAmountCents);return {kind:"DEFERRED" as const,evaluation};}
  }
  const cents=evaluation.refundAmountCents;
  if(multi&&cents===0){await commit("NO_REFUND",0);return {kind:"NO_REFUND" as const,evaluation};}
  if(!Number.isInteger(cents)||cents<=0||cents>available)throw Error("REFUND_AMOUNT_INVALID");
  if(prior){if(prior.amountCents!==cents||prior.actor!==input.actor)throw Error("REFUND_REQUEST_CONFLICT");await commit("REFUND",cents);return {kind:"REFUND" as const,refund:prior};}
  if(multi&&!input.commit)throw Error("MULTI_REFUND_COMMIT_REQUIRED");
  await commit("REFUND",cents);
  const [refund]=await tx.$queryRawUnsafe<RefundRow[]>(`INSERT INTO "ManualReservationPaymentRefund"
   ("requestId","reservationId","accountId","paymentIntentId","amountCents","currency","actor","evaluation","state","multiPayment","priorRefundCents")
   VALUES ($1,$2,$3,$4,$5,'usd',$6,$7::jsonb,'REQUESTED',$8,$9) RETURNING *`,
   original.id,b.id,b.stripeConnectedAccountId,b.stripePaymentIntentId,cents,input.actor,JSON.stringify(evaluation),multi,priorRefundCents);
  if(multi)for(const leg of planManualPaymentRefund(balance!,cents)){
    await tx.$executeRawUnsafe('INSERT INTO "ManualReservationPaymentRefundLeg" ("requestId","paymentIntentId","amountCents") VALUES ($1,$2,$3)',original.id,leg.paymentIntentId,leg.amountCents);
  }
  return {kind:"REFUND" as const,refund};
 },{isolationLevel:"Serializable"});
}

/** Provider status is durable before any financial acknowledgement. No
 * current refund status can be inferred from an amount or a request receipt.
 * This adapter is not yet mounted in the existing cancellation endpoints. */
export async function processManualStripeCancellationRefund(prisma:PrismaClient,stripe:RefundPort,requestId:string){
 const [parent]=await prisma.$queryRawUnsafe<RefundRow[]>('SELECT * FROM "ManualReservationPaymentRefund" WHERE "requestId"=$1',requestId);
 if(parent?.multiPayment)return processManualRefundLegs(prisma,stripe,{...parent,multiPayment:true,priorRefundCents:parent.priorRefundCents??0});
 const [claimed]=await prisma.$queryRawUnsafe<RefundRow[]>(`UPDATE "ManualReservationPaymentRefund"
 SET "state"='SUBMITTING',"updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
 WHERE "requestId"=$1 AND "state"='REQUESTED' RETURNING *`,requestId);
 const [row]=claimed?[claimed]:await prisma.$queryRawUnsafe<RefundRow[]>('SELECT * FROM "ManualReservationPaymentRefund" WHERE "requestId"=$1',requestId);
 if(!row)throw Error("REFUND_REQUEST_NOT_FOUND");
 if(!claimed&&!((row.state==="PENDING"||row.state==="REVIEW")&&row.refundId))return row;
 const metadata={flow:"manual_reservation_payment_refund",requestId:row.requestId,reservationId:row.reservationId};
 try{
   const refund=claimed?(await createDirectBookingStripeRefund({stripeClient:stripe,connectedAccountId:row.accountId,params:{
     payment_intent:row.paymentIntentId,amount:row.amountCents,refund_application_fee:false,metadata,
   },options:{idempotencyKey:"pingo-manual-refund-v1:"+row.requestId}})).refund:
    await stripe.refunds.retrieve(row.refundId!,{},{stripeAccount:row.accountId});
   if(!refund.id||!refund.id.startsWith("re_")||(row.refundId&&row.refundId!==refund.id)||
    refund.payment_intent!==row.paymentIntentId||refund.currency!==row.currency||refund.amount!==row.amountCents||
    !Object.entries(metadata).every(([k,v])=>refund.metadata?.[k]===v))throw Error("REFUND_SCOPE_MISMATCH");
   const state=refund.status==="succeeded"?"SUCCEEDED":refund.status==="pending"||refund.status==="requires_action"?"PENDING":
    refund.status==="failed"||refund.status==="canceled"?"FAILED":"REVIEW";
   const [updated]=await prisma.$queryRawUnsafe<RefundRow[]>(`UPDATE "ManualReservationPaymentRefund"
    SET "refundId"=$2,"providerStatus"=$3,"state"=$4,"failureReason"=$5,"updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
    WHERE "requestId"=$1 AND "state" NOT IN ('SUCCEEDED','FAILED') RETURNING *`,row.requestId,refund.id,refund.status,state,refund.status==="failed"?refund.failure_reason??null:null);
   return updated??(await prisma.$queryRawUnsafe<RefundRow[]>('SELECT * FROM "ManualReservationPaymentRefund" WHERE "requestId"=$1',row.requestId))[0];
 }catch{
   // Lost create response may have processed. Never create another refund.
   await prisma.$executeRawUnsafe(`UPDATE "ManualReservationPaymentRefund" SET "state"='REVIEW',"updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
    WHERE "requestId"=$1 AND "state" NOT IN ('SUCCEEDED','FAILED')`,row.requestId);
   return (await prisma.$queryRawUnsafe<RefundRow[]>('SELECT * FROM "ManualReservationPaymentRefund" WHERE "requestId"=$1',row.requestId))[0];
 }
}

/** Apply provider-confirmed funds only to a committed cancellation. Pending or
 * failed refunds never change paymentState or payout status. */
export async function reconcileManualStripeRefundFinancialState(prisma:PrismaClient,requestId:string){
 return runIngestTransaction(prisma,"MANUAL",async tx=>{
  const [row]=await tx.$queryRawUnsafe<RefundRow[]>(`SELECT f.* FROM "ManualReservationPaymentRefund" f
   JOIN "ManualReservationPaymentCancellation" c ON c."requestId"=f."requestId" AND c."reservationId"=f."reservationId"
   WHERE f."requestId"=$1 AND f."state"='SUCCEEDED' AND f."providerStatus"='succeeded'
   AND c."disposition"='REFUND' AND c."amountDueCents"=f."amountCents" FOR UPDATE OF f`,requestId);
  if(!row||(!row.refundId&&!row.multiPayment))return false;
  const b=await tx.reservation.findUnique({where:{id:row.reservationId},include:{property:{select:{organizationId:true}}}});
  if(!b||b.status!=="CANCELLED"||!await verifiedManualStripeLinkReservation(tx,b,b.property.organizationId))throw Error("CANCELLED_PAYMENT_SCOPE_MISMATCH");
  const raw=(b.externalRaw&&typeof b.externalRaw==="object"&&!Array.isArray(b.externalRaw)?b.externalRaw:{}) as Record<string,unknown>;
  if(row.multiPayment){
   const aggregate=await readManualRefundLegSummary(tx as unknown as PrismaClient,requestId);
   if(aggregate.total!==row.amountCents||aggregate.confirmed!==row.amountCents||aggregate.state!=="SUCCEEDED")throw Error("REFUND_ALLOCATIONS_INVALID");
   if((raw.manualMultiRefund as {requestId?:string}|undefined)?.requestId===requestId)return false;
   if(b.paymentState!=="PAID")throw Error("REFUND_BALANCE_REVIEW_REQUIRED");
   const collected=Math.round(Number(b.amountCollected)*100),returned=(row.priorRefundCents??0)+aggregate.confirmed;
   if(returned>collected)throw Error("REFUND_BALANCE_REVIEW_REQUIRED");
   const full=returned===collected;
   const updated=await tx.reservation.updateMany({where:{id:b.id,status:"CANCELLED",paymentState:"PAID",updatedAt:b.updatedAt},data:{
     paymentState:full?"REFUNDED":"PARTIALLY_REFUNDED",hostPayoutStatus:full?"REFUNDED":"PARTIALLY_REFUNDED",hostPayoutLastSyncedAt:new Date(),
     cancellationRefundAmount:aggregate.confirmed/100,cancellationRefundPercent:Math.round(aggregate.confirmed*10000/collected)/100,
     externalRaw:{...raw,manualMultiRefund:{requestId,previousHostPayoutStatus:b.hostPayoutStatus,confirmedCents:aggregate.confirmed,priorRefundCents:row.priorRefundCents??0,totalReturnedCents:returned,
       allocations:aggregate.legs.map(l=>({stripeRefundId:l.refundId,paymentIntentId:l.paymentIntentId,amountCents:l.amountCents}))}} as Prisma.InputJsonValue}});
   if(updated.count!==1)throw Error("REFUND_STATE_CHANGED");
   return true;
  }
  if((raw.refund as {stripeRefundId?:string}|undefined)?.stripeRefundId===row.refundId)return false;
  if(b.paymentState!=="PAID"||row.amountCents>Math.round(Number(b.amountCollected)*100))throw Error("REFUND_BALANCE_REVIEW_REQUIRED");
  const full=row.amountCents===Math.round(Number(b.amountCollected)*100),now=new Date();
  const record={stripeRefundId:row.refundId,previousHostPayoutStatus:b.hostPayoutStatus,status:"succeeded",amount:row.amountCents/100,amountCents:row.amountCents,currency:row.currency,
   refundMode:full?"FULL":"PARTIAL",refundPercent:Number((row.amountCents/Number(b.amountCollected)).toFixed(2)),isFullRefund:full,refundedAt:now.toISOString()};
  const updated=await tx.reservation.updateMany({where:{id:b.id,status:"CANCELLED",paymentState:"PAID",updatedAt:b.updatedAt},data:{
   paymentState:full?"REFUNDED":"PARTIALLY_REFUNDED",hostPayoutStatus:full?"REFUNDED":"PARTIALLY_REFUNDED",hostPayoutLastSyncedAt:now,
   cancellationRefundAmount:row.amountCents/100,cancellationRefundPercent:record.refundPercent,
   externalRaw:{...raw,refund:record,refunds:[...(Array.isArray(raw.refunds)?raw.refunds:[]),record]} as Prisma.InputJsonValue}});
  if(updated.count!==1)throw Error("REFUND_STATE_CHANGED");
  return true;
 });
}

/** Exact cancellation record and refund status, no payment credentials. */
export async function getManualStripeCancellationStatus(prisma:PrismaClient,reservationId:string,organizationId:string){
 const rows=await prisma.$queryRawUnsafe<{requestId:string;actor:"HOST"|"GUEST";disposition:string;amountDueCents:number;operationsState:string;refundState:string|null;providerStatus:string|null;failureReason:string|null;multiPayment:boolean|null;evaluation:ReturnType<typeof evaluateCancellationPolicy>}[]>(`
 SELECT c."requestId",c."actor",c."disposition",c."amountDueCents",c."operationsState",c."evaluation",f."state" AS "refundState",f."providerStatus",f."failureReason",f."multiPayment"
 FROM "ManualReservationPaymentCancellation" c JOIN "ManualReservationPaymentRequest" r ON r."id"=c."requestId"
 LEFT JOIN "ManualReservationPaymentRefund" f ON f."requestId"=c."requestId"
 WHERE c."reservationId"=$1 AND r."organizationId"=$2`,reservationId,organizationId);
 const row=rows[0];if(!row)return null;
 const summary=row.multiPayment?await readManualRefundLegSummary(prisma,row.requestId):null;
 if(summary&&(!summary.legs.length||summary.total!==row.amountDueCents))throw Error("REFUND_ALLOCATIONS_INVALID");
 // The parent cache may lag between receipt persistence and worker summary.
 // Display the aggregate receipt evidence coherently; lodging/paymentState
 // financial acknowledgement and cancellation operations remain independent.
 const refundState=summary?.state??row.refundState;
 const providerStatus=summary?(summary.state==="SUCCEEDED"?"succeeded":null):row.providerStatus;
 const disputedRefundCents=summary?.disputed??(refundState==="FAILED"&&row.failureReason==="charge_for_pending_refund_disputed"?row.amountDueCents:0);
 return {...row,refundState,providerStatus,disputedRefundCents,confirmedRefundCents:summary?.confirmed??(refundState==="SUCCEEDED"?row.amountDueCents:0),
   pendingRefundCents:summary?.pending??(row.disposition==="REFUND"&&refundState!=="SUCCEEDED"?row.amountDueCents:0)};
}
/** One operation claim; existing operational finalizer owns actual provider
 * deduplication. Unknown side effects are not repeated automatically. */
export async function runManualStripeCancellationOperations(prisma:PrismaClient,requestId:string,run:()=>Promise<{ok:boolean}>){
 const claimed=await prisma.$executeRawUnsafe(`UPDATE "ManualReservationPaymentCancellation" SET "operationsState"='CLAIMED',"updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
 WHERE "requestId"=$1 AND "disposition"<>'APPROVAL_REQUIRED' AND "operationsState"='PENDING'`,requestId);
 if(claimed!==1)return false;
 let ok=false;try{ok=(await run()).ok;}catch{/* uncertain effects are not replayed */}
 await prisma.$executeRawUnsafe(`UPDATE "ManualReservationPaymentCancellation" SET "operationsState"=$2,"updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
 WHERE "requestId"=$1 AND "operationsState"='CLAIMED'`,requestId,ok?"DONE":"REVIEW");
 return ok;
}
/** Refund processing is independent from door/cleaning cancellation. */
export async function reconcileCommittedManualCancellationRefunds(prisma:PrismaClient,stripe:RefundPort,limit=10){
 // A crash after the claim could have reached Stripe. Do not issue it again.
 await prisma.$executeRawUnsafe(`WITH stale AS (
  UPDATE "ManualReservationPaymentRefundLeg" SET "state"='REVIEW',"updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
  WHERE "state"='SUBMITTING' AND "updatedAt"<(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')-INTERVAL '15 minutes' RETURNING "requestId")
  UPDATE "ManualReservationPaymentRefund" SET "state"='REVIEW',"updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
  WHERE "multiPayment"=TRUE AND "requestId" IN (SELECT "requestId" FROM stale) AND "state"<>'SUCCEEDED'`);
 const rows=await prisma.$queryRawUnsafe<{requestId:string}[]>(`SELECT f."requestId" FROM "ManualReservationPaymentRefund" f
 JOIN "ManualReservationPaymentCancellation" c ON c."requestId"=f."requestId" JOIN "Reservation" b ON b."id"=f."reservationId"
 WHERE c."disposition"='REFUND' AND b."status"='CANCELLED'
 AND (f."state"='REQUESTED' OR (f."state" IN ('PENDING','REVIEW') AND f."refundId" IS NOT NULL)
 OR (f."state"='SUCCEEDED' AND b."paymentState"='PAID') OR (f."multiPayment"=TRUE AND EXISTS (
   SELECT 1 FROM "ManualReservationPaymentRefundLeg" l WHERE l."requestId"=f."requestId" AND (l."state"='REQUESTED' OR (l."state" IN ('PENDING','REVIEW') AND l."refundId" IS NOT NULL)))))
 ORDER BY f."updatedAt",f."requestId" LIMIT $1`,Math.max(1,Math.min(20,Math.trunc(limit)||10)));
 const result={checked:rows.length,updated:0,failed:0};
 for(const r of rows)try{
   await processManualStripeCancellationRefund(prisma,stripe,r.requestId);
   if(await reconcileManualStripeRefundFinancialState(prisma,r.requestId))result.updated++;
 }catch{result.failed++;}
 return result;
}
