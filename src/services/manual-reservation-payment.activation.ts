import {randomUUID} from "node:crypto";
import type {PrismaClient} from "@prisma/client";
import {finishPaidManualIngestAfterCommit,type IngestReservationResult} from "./ingest.service";
import {manualPaidIngestPayload} from "./manual-reservation-payment.canonical";
import type {StoredRequest} from "./manual-reservation-payment.store.ts";
import {sendLoggedEmail} from "./email-delivery.service";
import {sendManualReservationGuestConfirmation} from "../lib/mailer";
import {resolveOrganizationGuestReplyTo} from "./organization-guest-email.service";
import {dispatchPendingCleaningConfirmationForReservation} from "./cleaning-confirmation-dispatch.service";
import {auditReservationCompleteFlowSafe} from "./reservation-complete-flow-audit.service";

type Job={requestId:string;reservationId:string;coreResult:Omit<IngestReservationResult,"guestToken">;phase:"CORE"|"EMAIL"|"CLEANING"|"AUDIT"|"DONE"};
export type ActivationPorts={
 finishCore(row:StoredRequest,result:IngestReservationResult):Promise<void>;
 confirmGuest(reservationId:string,orgId:string,propertyId:string):Promise<"SENT"|"NO_EMAIL"|"REVIEW">;
 dispatchCleaning(reservationId:string):Promise<"SENT_OR_EXISTING"|"NO_PENDING"|"DEFERRED"|"REVIEW">;
 audit(reservationId:string):Promise<void>;
};

/** Pending activation rows are committed with the reservation. Claim once before
 * invoking any external-effect code. A failed/ambiguous claimed phase goes to
 * REVIEW rather than automatically repeating emails or access operations. */
export async function processManualPaidActivation(prisma:PrismaClient,ports:ActivationPorts,requestId:string){
 const claimToken=randomUUID();
 const [job]=await prisma.$queryRawUnsafe<Job[]>(`UPDATE "ManualReservationPaymentActivation" a
  SET "state"='CLAIMED',"claimToken"=$2,"claimedAt"=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),"updatedAt"=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
  FROM "ManualReservationPaymentRequest" r, "Reservation" b
  WHERE a."requestId"=$1 AND a."state"='PENDING' AND a."phase"='CORE'
    AND r."id"=a."requestId" AND r."state"='CONFIRMED' AND r."reservationId"=a."reservationId"
    AND b."id"=a."reservationId" AND b."propertyId"=r."propertyId" AND b."source"='MANUAL'
    AND b."externalProvider"='PIN_GO_MANUAL' AND b."externalId"=r."id" AND b."status"='ACTIVE'
    AND b."paymentState"='PAID' AND b."stripeCheckoutSessionId"=r."sessionId"
    AND b."stripePaymentIntentId"=r."acceptedPaymentIntentId"
  RETURNING a."requestId",a."reservationId",a."coreResult",a."phase"`,requestId,claimToken);
 if(!job)return {status:"NOT_CLAIMED" as const};
 const [row]=await prisma.$queryRawUnsafe<StoredRequest[]>('SELECT * FROM "ManualReservationPaymentRequest" WHERE "id"=$1',job.requestId);
 async function step(phase:Job["phase"],next:Job["phase"]){
   const n=await prisma.$executeRawUnsafe(`UPDATE "ManualReservationPaymentActivation" SET "phase"=$3,
     "state"=CASE WHEN $3='DONE' THEN 'DONE' ELSE 'CLAIMED' END,
     "updatedAt"=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
     WHERE "requestId"=$1 AND "claimToken"=$2 AND "state"='CLAIMED' AND "phase"=$4`,requestId,claimToken,next,phase);
   if(n!==1)throw Error("ACTIVATION_FENCE_LOST");
 }
 async function active(){
   if(!row)throw Error("ACTIVATION_REQUEST_MISSING");
   const b=await prisma.reservation.findFirst({where:{id:job.reservationId,propertyId:row.propertyId,source:"MANUAL",
     externalProvider:"PIN_GO_MANUAL",externalId:row.id,status:"ACTIVE",paymentState:"PAID",
     stripeCheckoutSessionId:row.sessionId,stripePaymentIntentId:row.acceptedPaymentIntentId},
     select:{guestToken:true}});
   if(!b)throw Error("RESERVATION_NOT_ELIGIBLE");
   return b;
 }
 try{
   const b=await active();
   if(job.coreResult.reservationId!==job.reservationId)throw Error("ACTIVATION_CORE_SCOPE_MISMATCH");
   await ports.finishCore(row!,{...job.coreResult,guestToken:b.guestToken}); await step("CORE","EMAIL");
   await active();
   const email=await ports.confirmGuest(job.reservationId,row!.organizationId,row!.propertyId);
   if(email==="REVIEW")throw Error("GUEST_EMAIL_UNCONFIRMED");
   await step("EMAIL","CLEANING"); await active();
   const cleaning=await ports.dispatchCleaning(job.reservationId);
   if(cleaning==="REVIEW")throw Error("CLEANING_DISPATCH_UNCONFIRMED");
   await step("CLEANING","AUDIT");await active();await ports.audit(job.reservationId);
   await step("AUDIT","DONE");return {status:"DONE" as const};
 }catch(e){
   const code=e instanceof Error?e.message:"ACTIVATION_FAILED";
   const safe=["ACTIVATION_FENCE_LOST","ACTIVATION_REQUEST_MISSING","RESERVATION_NOT_ELIGIBLE",
     "ACTIVATION_CORE_SCOPE_MISMATCH","GUEST_EMAIL_UNCONFIRMED","CLEANING_DISPATCH_UNCONFIRMED"].includes(code)?code:"ACTIVATION_FAILED";
   await prisma.$executeRawUnsafe(`UPDATE "ManualReservationPaymentActivation" SET "state"='REVIEW',"reviewReason"=$3,
    "updatedAt"=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC') WHERE "requestId"=$1 AND "claimToken"=$2 AND "state"='CLAIMED'`,requestId,claimToken,safe);
   return {status:"REVIEW" as const,reason:safe};
 }
}
/** Flag a crashed claim for evidence-based reconciliation. Never auto-replay an
 * uncertain phase. The existing message retry mechanism owns logged failures. */
export async function flagStaleManualPaidActivations(prisma:PrismaClient,before:Date){
 return prisma.$executeRawUnsafe(`UPDATE "ManualReservationPaymentActivation" SET "state"='REVIEW',
  "reviewReason"='CLAIM_STALE_RECONCILE_BEFORE_RETRY',"updatedAt"=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
  WHERE "state"='CLAIMED' AND "claimedAt"<($1::timestamptz AT TIME ZONE 'UTC')`,before);
}
export function createCanonicalActivationPorts(prisma:PrismaClient,publicApiOrigin:string):ActivationPorts{
 const origin=new URL(publicApiOrigin);
 if(origin.origin!=="https://api.pin-ngo.com"||origin.pathname!=="/"||origin.search||origin.hash||
   origin.username||origin.password)throw Error("INVALID_PUBLIC_API_ORIGIN");
 return {
   async finishCore(row,result){await finishPaidManualIngestAfterCommit(manualPaidIngestPayload(row),result);},
   async confirmGuest(reservationId,orgId,propertyId){
     const b=await prisma.reservation.findFirst({where:{id:reservationId,propertyId,property:{organizationId:orgId},status:"ACTIVE",paymentState:"PAID"},
       select:{id:true,guestName:true,guestEmail:true,guestToken:true,preferredLanguage:true,reservationNumber:true,checkIn:true,checkOut:true,property:{select:{name:true,timezone:true}}}});
     if(!b)return "REVIEW";if(!b.guestEmail)return "NO_EMAIL";if(!b.guestToken)return "REVIEW";
     const prior=await prisma.messageLog.findMany({where:{reservationId,organizationId:orgId,propertyId,
       communicationType:"MANUAL_RESERVATION_GUEST_CONFIRMATION",channel:"email",to:b.guestEmail},select:{status:true,providerMessageId:true}});
     if(prior.some(p=>p.status==="SENT"&&p.providerMessageId))return "SENT";
     if(prior.length)return "REVIEW"; // leave prior failure/uncertain sender to existing retry/reconciliation
     const replyTo=await resolveOrganizationGuestReplyTo(prisma,orgId);
     const email={to:b.guestEmail,replyTo:replyTo.email,reservationNumber:b.reservationNumber,
       guestName:b.guestName,propertyName:b.property.name,checkIn:b.checkIn,checkOut:b.checkOut,
       propertyTimeZone:b.property.timezone,verificationUrl:origin.origin+"/guest/verify/"+encodeURIComponent(b.guestToken),
       preferredLanguage:b.preferredLanguage};
     const result=await sendLoggedEmail({prisma,type:"MANUAL_RESERVATION_GUEST_CONFIRMATION",to:b.guestEmail,
       subject:`${b.preferredLanguage==="es"?"Reservación - Registro seguro requerido":"Reservation - Secure pre-check-in required"} #${b.reservationNumber} - ${b.property.name}`,
       reservationId,propertyId,organizationId:orgId,retryPayload:{reservationNumber:b.reservationNumber,guestName:b.guestName,
         propertyName:b.property.name,checkIn:b.checkIn,checkOut:b.checkOut,propertyTimeZone:b.property.timezone,preferredLanguage:b.preferredLanguage},
       send:()=>sendManualReservationGuestConfirmation(email)});
     return result.ok&&result.status==="SENT"&&result.providerMessageId?"SENT":"REVIEW";
   },
   async dispatchCleaning(reservationId){
     const result=await dispatchPendingCleaningConfirmationForReservation({prisma,reservationId});
     if(result.sent)return "SENT_OR_EXISTING";
     if(result.reason==="pending_cleaning_confirmation_not_found")return "NO_PENDING";
     // Existing dispatcher may have returned its durable dedup result; do not
     // create any second offer here. Require evidence or surface review.
     const existing=await prisma.cleaningConfirmation.findFirst({where:{reservationId},orderBy:{createdAt:"desc"}});
     if(existing?.status==="CONFIRMED")return "SENT_OR_EXISTING";
     if(result.reason==="already_sent_for_confirmation")return "SENT_OR_EXISTING";
     if(result.reason==="cleaning_nfc_disabled")return "NO_PENDING";
     if(existing?.status==="PENDING"&&["outside_allowed_hours","recent_failed_sms"].includes(result.reason??""))return "DEFERRED";
     return "REVIEW";
   },
   async audit(reservationId){await auditReservationCompleteFlowSafe(reservationId,prisma);}
 };
}

/** Recover a booking committed before a webhook handler could start its
 * activation. Only never-claimed jobs are retried; claimed effects may already
 * have happened. Limit each batch and reuse the same durable claim fence. */
export async function processPendingManualPaidActivations(prisma:PrismaClient,ports:ActivationPorts,limit=10){
 const bounded=Math.max(1,Math.min(20,Math.trunc(limit)||10));
 const rows=await prisma.$queryRawUnsafe<{requestId:string}[]>(`SELECT a."requestId"
 FROM "ManualReservationPaymentActivation" a JOIN "ManualReservationPaymentRequest" r ON r."id"=a."requestId"
 JOIN "Reservation" b ON b."id"=a."reservationId"
 WHERE a."state"='PENDING' AND a."phase"='CORE' AND r."state"='CONFIRMED'
 AND r."reservationId"=a."reservationId" AND b."propertyId"=r."propertyId"
 AND b."source"='MANUAL' AND b."externalProvider"='PIN_GO_MANUAL' AND b."externalId"=r."id"
 AND b."status"='ACTIVE' AND b."paymentState"='PAID'
 AND b."stripeCheckoutSessionId"=r."sessionId" AND b."stripePaymentIntentId"=r."acceptedPaymentIntentId"
 ORDER BY a."createdAt",a."requestId" LIMIT $1`,bounded);
 const result={attempted:rows.length,done:0,review:0,notClaimed:0,failed:0};
 for(const row of rows){
   try{const r=await processManualPaidActivation(prisma,ports,row.requestId);
     if(r.status==="DONE")result.done++;
     else if(r.status==="REVIEW")result.review++;
     else result.notClaimed++;
   }catch{result.failed++;}
 }
 return result;
}

/** Reconcile the existing operational schedule after a paid date change. Never
 * re-run the initial booking confirmation/cleaner invitation. */
export async function processManualPaidDateChangeActivation(prisma:PrismaClient,requestId:string,reconcile:(id:string)=>Promise<unknown>){
 const [job]=await prisma.$queryRawUnsafe<{reservationId:string;checkIn:Date;checkOut:Date}[]>(`UPDATE "ManualReservationDateChangeActivation" a
 SET "state"='CLAIMED' FROM "ManualReservationPaymentRequest" r,"Reservation" b
 WHERE a."requestId"=$1 AND a."state"='PENDING' AND r."id"=a."requestId" AND r."state"='CONFIRMED'
 AND r."targetReservationId"=a."reservationId" AND r."acceptedPaymentIntentId" IS NOT NULL
 AND b."id"=a."reservationId" AND b."propertyId"=r."propertyId" AND b."status"='ACTIVE' AND b."paymentState"='PAID'
 AND b."stripeConnectedAccountId"=r."accountId" AND b."checkIn"=r."checkIn" AND b."checkOut"=r."checkOut"
 RETURNING a."reservationId",r."checkIn",r."checkOut"`,requestId);
 if(!job)return {status:"NOT_CLAIMED" as const};
 try{
  await reconcile(job.reservationId);
  await prisma.$executeRawUnsafe('UPDATE "ManualReservationDateChangeActivation" SET "state"=\'DONE\' WHERE "requestId"=$1 AND "state"=\'CLAIMED\'',requestId);
  return {status:"DONE" as const};
 }catch{
  await prisma.$executeRawUnsafe('UPDATE "ManualReservationDateChangeActivation" SET "state"=\'REVIEW\' WHERE "requestId"=$1 AND "state"=\'CLAIMED\'',requestId);
  return {status:"REVIEW" as const};
 }
}
export async function processPendingManualPaidDateChanges(prisma:PrismaClient,reconcile:(id:string)=>Promise<unknown>,limit=10){
 const rows=await prisma.$queryRawUnsafe<{requestId:string}[]>(`SELECT "requestId" FROM "ManualReservationDateChangeActivation" WHERE "state"='PENDING' ORDER BY "createdAt" LIMIT $1`,Math.max(1,Math.min(20,Math.trunc(limit)||10)));
 const result={checked:rows.length,done:0,review:0};
 for(const row of rows){const r=await processManualPaidDateChangeActivation(prisma,row.requestId,reconcile);if(r.status==="DONE")result.done++;else if(r.status==="REVIEW")result.review++;}
 return result;
}
