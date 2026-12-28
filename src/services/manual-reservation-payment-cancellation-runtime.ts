import type {BalanceStripe} from "./manual-reservation-payment-balance";
import {manualStripeLiveMode} from "./manual-reservation-payment.runtime";
import type {PrismaClient} from "@prisma/client";
import {prepareManualStripeCancellation,processManualStripeCancellationRefund,reconcileManualStripeRefundFinancialState,getManualStripeCancellationStatus,runManualStripeCancellationOperations,type RefundPort} from "./manual-reservation-payment-refund";
import {finalizeManualCancellationOperationsSafe} from "./manual-reservation-cancellation.service";

/** Only called for the specifically marked, verified manual payment link. */
export async function cancelPaidManualReservationByHost(input:{prisma:PrismaClient;stripe:RefundPort & Partial<BalanceStripe>;organizationId:string;reservationId:string;reason:string;requestedByUserId:string;now:Date}){
 const {prisma,stripe,organizationId,reservationId,reason,requestedByUserId,now}=input;
 if(!reason.trim()||!requestedByUserId.trim())throw Error("CANCELLATION_REASON_AND_ADMIN_REQUIRED");
 const decision=await prepareManualStripeCancellation(prisma,{organizationId,reservationId,actor:"HOST",now,commit:{reason,requestedByUserId},...(stripe.paymentIntents?{balanceProvider:{stripe:stripe as BalanceStripe,live:manualStripeLiveMode()}}:{})});
 const initial=await getManualStripeCancellationStatus(prisma,reservationId,organizationId);
 if(!initial||initial.disposition==="APPROVAL_REQUIRED")throw Error("CANCELLATION_NOT_COMMITTED");
 await runManualStripeCancellationOperations(prisma,initial.requestId,()=>finalizeManualCancellationOperationsSafe({reservationId,cancelledAt:now}));
 // Never change booking state based on refund outcome. Failures are recovered
 // separately after the committed cancellation; no duplicate provider create.
 if(initial.disposition==="REFUND"){
   try{await processManualStripeCancellationRefund(prisma,stripe,initial.requestId);await reconcileManualStripeRefundFinancialState(prisma,initial.requestId);}
   catch{/* status is read below; worker may reconcile a later provider response */}
 }
 const state=await getManualStripeCancellationStatus(prisma,reservationId,organizationId);
 const reservation=await prisma.reservation.findFirstOrThrow({where:{id:reservationId,property:{organizationId}},
  select:{id:true,status:true,paymentState:true,cancelledAt:true,cancelledBy:true,cancellationReason:true}});
 return {ok:true,alreadyCancelled:decision.kind==="ALREADY_CANCELLED",reservation,
  refund:{state:state?.refundState??state?.disposition??"REVIEW",amountCents:state?.amountDueCents??null,confirmedCents:state?.confirmedRefundCents??0,pendingCents:state?.pendingRefundCents??0},
  operationalFinalization:{ok:state?.operationsState==="DONE",skipped:decision.kind==="ALREADY_CANCELLED",errors:[]}};
}

/** Recover a crash before operational activation. An already claimed phase
 * is not blindly replayed; the existing message log can reconcile uncertainty. */
export async function recoverPendingManualStripeCancellationOperations(prisma:PrismaClient,limit=10){
 const rows=await prisma.$queryRawUnsafe<{requestId:string;reservationId:string;organizationId:string;actor:"HOST"|"GUEST";cancelledAt:Date}[]>(`
 SELECT c."requestId",c."reservationId",r."organizationId",c."actor",b."cancelledAt" FROM "ManualReservationPaymentCancellation" c
 JOIN "ManualReservationPaymentRequest" r ON r."id"=c."requestId" JOIN "Reservation" b ON b."id"=c."reservationId"
 WHERE c."operationsState"='PENDING' AND c."disposition"<>'APPROVAL_REQUIRED' AND b."status"='CANCELLED'
 ORDER BY c."createdAt",c."requestId" LIMIT $1`,Math.max(1,Math.min(20,Math.trunc(limit)||10)));
 const result={checked:rows.length,done:0,failed:0};
 for(const row of rows)try{
   const ok=await runManualStripeCancellationOperations(prisma,row.requestId,async()=>{
     if(row.actor==="HOST")return finalizeManualCancellationOperationsSafe({reservationId:row.reservationId,cancelledAt:row.cancelledAt});
     const guest=await import("./guest-cancellation.service");
     return guest.finalizeManualStripeGuestCancellationOperations(row.reservationId,row.organizationId);
   });
   if(ok)result.done++;
 }catch{result.failed++;}
 return result;
}
