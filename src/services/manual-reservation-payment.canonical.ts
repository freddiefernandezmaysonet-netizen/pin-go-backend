import {settledBasisForReservation,sameSettledBasis,type SettledReductionBasis} from "./manual-reservation-adjusted-balance";
import type {Prisma} from "@prisma/client";
import {formatInTimeZone} from "date-fns-tz";
import {checkPropertyAvailability} from "./availability.service";
import {persistPaidManualIngestCore,type IngestPayload} from "./ingest.service";
import {persistChannexAriReservationIntent} from "../pms/outbound/channex-ari-reservation-producer.service";
import {verifiedManualStripeLinkReservation} from "./manual-reservation-payment-origin";
import {createChannexAriOutboxEvent} from "../pms/outbound/channex-ari-outbox.service";
import type {Ports,StoredRequest,Tx} from "./manual-reservation-payment.store.ts";

type FrozenQuote={guestName:string;guestEmail?:string|null;guestPhone?:string|null;propertyLabel:string;
 preferredLanguage:"es"|"en";checkInDateKey:string;checkOutDateKey:string;pricingBreakdown:Prisma.InputJsonValue;
 cancellationPolicyId?:string|null;cancellationPolicySnapshot:Prisma.InputJsonValue;cancellationPolicyDisclosure:string};
const dateKey=/^\d{4}-\d{2}-\d{2}$/;
function frozenQuote(r:StoredRequest):FrozenQuote {
 const q=r.quote as FrozenQuote;
 if(!q||typeof q.guestName!=="string"||!q.guestName.trim()||
   typeof q.propertyLabel!=="string"||!q.propertyLabel.trim()||
   (q.preferredLanguage!=="es"&&q.preferredLanguage!=="en")||
   !dateKey.test(q.checkInDateKey)||!dateKey.test(q.checkOutDateKey)||
   q.checkOutDateKey<=q.checkInDateKey||!q.pricingBreakdown||!q.cancellationPolicySnapshot||typeof q.cancellationPolicyDisclosure!=="string"||!q.cancellationPolicyDisclosure.trim())
   throw new Error("MANUAL_PAYMENT_FROZEN_QUOTE_REQUIRED");
 return q;
}
export function manualPaidIngestPayload(r:StoredRequest):IngestPayload {
 const q=frozenQuote(r);
 return {source:"MANUAL",externalProvider:"PIN_GO_MANUAL",externalId:r.id,
   propertyId:r.propertyId,guestName:q.guestName,guestEmail:q.guestEmail??null,guestPhone:q.guestPhone??null,
   preferredLanguage:q.preferredLanguage,roomName:q.propertyLabel,
   checkIn:r.checkIn.toISOString(),checkOut:r.checkOut.toISOString(),status:"ACTIVE",paymentState:"PAID",
   currency:r.currency,totalAmount:r.amountCents/100,
   externalRaw:{createdFrom:"MANUAL_STRIPE_LINK",paymentRequestId:r.id,pricingSource:"PIN_GO_PRICING_ENGINE",cancellationPolicyDisclosure:q.cancellationPolicyDisclosure}
 };
}
function dbTx(tx:Tx):Prisma.TransactionClient{return tx as unknown as Prisma.TransactionClient;}

/** Do not change Channex adapters/the certified producer. Reuse their exact existing interfaces.
 * Caller already owns the request/property transaction and removes its hold
 * before finalizing. Ordinary reservation writers retain the original ingest path. */
export const canonicalManualPaymentPorts:Ports={
 async available(t,propertyId,checkIn,checkOut,ownHoldId,targetReservationId){
   const tx=dbTx(t);
   // Existing authoritative reader counts reservations, stay modifications,
   // turnover protection, and owner blocks. Exclude only our exact owned block.
   const availabilityClient={
     reservation:tx.reservation,reservationModification:tx.reservationModification,
     propertyBlockedDate:{
       ...tx.propertyBlockedDate,
       findFirst:(args:any)=>tx.propertyBlockedDate.findFirst({
         ...args,where:{AND:[args.where??{},...(ownHoldId?[{id:{not:ownHoldId}}]:[])]}
       })
     } as typeof tx.propertyBlockedDate
   };
   const availability=await checkPropertyAvailability({propertyId,checkIn,checkOut,...(targetReservationId?{excludeReservationId:targetReservationId}:{})},availabilityClient);
   return availability.available;
 },
 async finalize(t,row,paymentIntentId){
   const tx=dbTx(t),q=frozenQuote(row),payload=manualPaidIngestPayload(row);
   if(!row.sessionId||!paymentIntentId)throw Error("MANUAL_PAYMENT_RECEIPT_REQUIRED");
   const property=await tx.property.findFirst({where:{id:row.propertyId,organizationId:row.organizationId,status:"ACTIVE"},select:{timezone:true}});
   if(!property)throw Error("PROPERTY_NOT_AUTHORIZED");
   const tz=property.timezone??"America/Puerto_Rico";
   if(formatInTimeZone(row.checkIn,tz,"yyyy-MM-dd")!==q.checkInDateKey||
      formatInTimeZone(row.checkOut,tz,"yyyy-MM-dd")!==q.checkOutDateKey)
      throw Error("MANUAL_PAYMENT_DATES_CHANGED");
   if(row.targetReservationId){
     const details=row.quote as FrozenQuote&{baseUpdatedAt:string;originalTotalCents:number;proposedTotalCents:number;originalRequestId:string;settledReductionBasis?:SettledReductionBasis};
     await tx.$queryRaw`SELECT "id" FROM "Reservation" WHERE "id"=${row.targetReservationId} FOR UPDATE`;
     const b=await tx.reservation.findFirst({where:{id:row.targetReservationId,propertyId:row.propertyId,property:{organizationId:row.organizationId}}});
     if(!b||!await verifiedManualStripeLinkReservation(tx,b,row.organizationId)||b.externalId!==details.originalRequestId||
       b.status!=="ACTIVE"||b.paymentState!=="PAID"||b.cancellationRequestedAt||b.checkIn<=new Date()||row.checkIn<=new Date()||
       b.updatedAt.toISOString()!==details.baseUpdatedAt||b.stripeConnectedAccountId!==row.accountId||
       Math.round(Number(b.totalAmount)*100)!==details.originalTotalCents||Math.round(Number(b.amountCollected)*100)!==(details.settledReductionBasis?.grossCents??details.originalTotalCents)||
       details.proposedTotalCents!==details.originalTotalCents+row.amountCents)throw Error("DATE_CHANGE_SCOPE_MISMATCH");
     if(details.settledReductionBasis&&!sameSettledBasis(await settledBasisForReservation(tx,b as any,row.organizationId),details.settledReductionBasis))throw Error("MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED");
     const update=await tx.reservation.updateMany({where:{id:b.id,updatedAt:b.updatedAt,status:"ACTIVE",paymentState:"PAID"},data:{
       checkIn:row.checkIn,checkOut:row.checkOut,totalAmount:details.proposedTotalCents/100,amountCollected:((details.settledReductionBasis?.grossCents??details.originalTotalCents)+row.amountCents)/100,
       pricingBreakdown:details.pricingBreakdown,guestTokenExpiresAt:new Date(row.checkOut.getTime()+48*60*60*1000),
       lastReconciledCheckIn:b.lastReconciledCheckIn??b.checkIn,lastReconciledCheckOut:b.lastReconciledCheckOut??b.checkOut,lastHardwareSyncAt:null,
     }});
     if(update.count!==1)throw Error("DATE_CHANGE_SCOPE_MISMATCH");
     if(row.distributionRequired)await persistChannexAriReservationIntent({db:tx,organizationId:row.organizationId,propertyId:row.propertyId,reservationId:b.id,
       previous:{checkIn:b.checkIn,checkOut:b.checkOut,status:"ACTIVE"},current:{checkIn:row.checkIn,checkOut:row.checkOut,status:"ACTIVE"},
       propertyTimezone:tz,todayDateKey:formatInTimeZone(new Date(),tz,"yyyy-MM-dd"),now:new Date(),coalesceMs:0});
     await t.$executeRawUnsafe('INSERT INTO "ManualReservationDateChangeActivation" ("requestId","reservationId") VALUES ($1,$2)',row.id,b.id);
     return b.id;
   }
   const result=await persistPaidManualIngestCore(payload,tx);
   if(!result.didChange||result.cancelled)throw Error("MANUAL_PAYMENT_INGEST_NOT_NEW");
   await tx.reservation.update({where:{id:result.reservationId},data:{
     stripeConnectedAccountId:row.accountId,stripeCheckoutSessionId:row.sessionId,
     stripePaymentIntentId:paymentIntentId,totalAmount:row.amountCents/100,amountCollected:row.amountCents/100,
     currency:row.currency,pricingBreakdown:q.pricingBreakdown,
     cancellationPolicyId:q.cancellationPolicyId??null,cancellationPolicySnapshot:q.cancellationPolicySnapshot,
   }});
   // Existing postcommit must run separately; its durable marker is committed
   // with the booking and hold conversion. Do not persist the guest token again.
   const {guestToken:_privateToken,...coreResult}=result;
   await t.$executeRawUnsafe(`INSERT INTO "ManualReservationPaymentActivation" ("requestId","reservationId","coreResult")
     VALUES ($1,$2,$3::jsonb)`,row.id,result.reservationId,JSON.stringify(coreResult));
   return result.reservationId;
 },
 async availabilityChanged(t,row,change){
   if(change==="CONFIRMED")return; // canonical ingest already persists ARI reservation intent.
   const q=frozenQuote(row),tx=dbTx(t);
   await createChannexAriOutboxEvent(tx,{
     organizationId:row.organizationId,propertyId:row.propertyId,messageKind:"AVAILABILITY",
     trigger:change==="HOLD"?"BLOCKED_DATE_CREATE":"BLOCKED_DATE_DELETE",syncMode:"INCREMENTAL",
     dateRange:{from:q.checkInDateKey,toExclusive:q.checkOutDateKey},
     sourceEntityType:"PROPERTY_BLOCKED_DATE",sourceEntityId:row.holdReference,now:new Date()
   });
 }
};
