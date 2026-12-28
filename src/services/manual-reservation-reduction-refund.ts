import type {PrismaClient,Prisma} from "@prisma/client";
import type Stripe from "stripe";
import {formatInTimeZone} from "date-fns-tz";
import {checkPropertyAvailability} from "./availability.service";
import {persistChannexAriReservationIntent} from "../pms/outbound/channex-ari-reservation-producer.service";
import {reconcileReservation} from "./reservation.reconcile.service";
import {verifiedManualStripeLinkReservation} from "./manual-reservation-payment-origin";
import {readVerifiedManualPaymentBalance,planManualPaymentRefund,type BalanceStripe} from "./manual-reservation-payment-balance";
import {createDirectBookingStripeRefund} from "./direct-booking-stripe-refund.service";
import type {RefundPort} from "./manual-reservation-payment-refund";
import {runIngestTransaction} from "./direct-booking-ingest-transaction";
const SOURCE="MANUAL_STRIPE_GUEST_REDUCTION",FLOW="manual_reservation_reduction_refund";
const admins=new Set(["ORG_ADMIN","ADMIN","PLATFORM_ADMIN"]);
type Parent={modificationId:string;reservationId:string;organizationId:string;originalRequestId:string;accountId:string;currency:string;amountCents:number;approvedBy:string;state:string;operationsState:string};
type Leg={modificationId:string;paymentIntentId:string;amountCents:number;state:string;refundId:string|null;providerStatus:string|null;failureReason:string|null};
type Reader=Pick<PrismaClient,"$queryRawUnsafe">;
type ReductionRefundPort=RefundPort & {refunds:{list?:NonNullable<BalanceStripe["refunds"]>["list"]}};
const cents=(x:unknown)=>Math.round(Number(x)*100);
async function parent(db:Reader,modificationId:string){
 return (await db.$queryRawUnsafe<Parent[]>('SELECT * FROM "ManualReservationReductionRefund" WHERE "modificationId"=$1',modificationId))[0]??null;
}
export async function reductionRefundSummary(db:Reader,modificationId:string){
 const row=await parent(db,modificationId);if(!row)return null;
 const legs=await db.$queryRawUnsafe<Leg[]>('SELECT * FROM "ManualReservationReductionRefundLeg" WHERE "modificationId"=$1 ORDER BY "paymentIntentId"',modificationId);
 const total=legs.reduce((n,l)=>n+l.amountCents,0),confirmed=legs.reduce((n,l)=>n+(l.state==="SUCCEEDED"&&l.providerStatus==="succeeded"&&l.refundId?l.amountCents:0),0);
 if(!legs.length||total!==row.amountCents)throw Error("MANUAL_REDUCTION_REFUND_ALLOCATIONS_INVALID");
 const state=confirmed===total?"SUCCEEDED":legs.some(l=>["FAILED","REVIEW"].includes(l.state))?"REVIEW":legs.some(l=>l.state!=="REQUESTED")?"PENDING":"REQUESTED";
 return {row,legs,total,confirmed,outstanding:total-confirmed,state};
}
export async function readManualReductionStatus(db:PrismaClient,organizationId:string,reservationId:string){
 const b=await db.reservation.findFirst({where:{id:reservationId,property:{organizationId}}});
 if(!b||!await verifiedManualStripeLinkReservation(db,b,organizationId))return null;
 const m=await db.reservationModification.findFirst({where:{reservationId:b.id,requestSource:SOURCE,status:{in:["APPLIED","HOST_APPROVAL_REQUIRED"]}},orderBy:{createdAt:"desc"}});
 if(!m)return null;
 const refund=await reductionRefundSummary(db,m.id);
 return {reference:m.id,status:m.status,currentCheckIn:m.currentCheckIn,currentCheckOut:m.currentCheckOut,
  proposedCheckIn:m.proposedCheckIn,proposedCheckOut:m.proposedCheckOut,currentTotalAmount:Number(m.currentTotalAmount),
  proposedTotalAmount:Number(m.proposedTotalAmount),differenceCents:cents(m.amountDifference),currency:m.currency,
  amountCollected:Number(b.amountCollected),operationsState:refund?.row.operationsState??await readManualNoRefundOperation(db,m.id),reviewReason:(m.reductionPolicy as any)?.reviewReason??null,
  refund:refund?{amountCents:refund.total,confirmedCents:refund.confirmed,outstandingCents:refund.outstanding,
    state:refund.state,operationsState:refund.row.operationsState}:null};
}
/** Approval is for precisely the quoted difference, not an arbitrary or
 * automatic refund. The canonical date change and independent refund intent
 * are committed together; only then may the worker call the connected account.
 * Pending or failed refunds do not undo confirmed lodging dates. */
export async function approveManualReduction(db:PrismaClient,stripe:BalanceStripe,input:{
 organizationId:string;reservationId:string;modificationId:string;requestedByRole:string;requestedByUserId:string;expectedRefundCents:number;now:Date;live:boolean;
}){
 if(!admins.has(input.requestedByRole)||!input.requestedByUserId.trim()||!Number.isSafeInteger(input.expectedRefundCents)||input.expectedRefundCents<=0)
   throw Error("MANUAL_REDUCTION_APPROVAL_REQUIRED");
 const b=await db.reservation.findFirst({where:{id:input.reservationId,property:{organizationId:input.organizationId}}});
 if(!b||!await verifiedManualStripeLinkReservation(db,b,input.organizationId))throw Error("MANUAL_REDUCTION_NOT_AVAILABLE");
 const prior=await parent(db,input.modificationId);
 if(prior){
   if(prior.reservationId!==b.id||prior.organizationId!==input.organizationId||prior.amountCents!==input.expectedRefundCents)throw Error("MANUAL_REDUCTION_APPROVAL_CHANGED");
   return {reference:prior.modificationId,replayed:true};
 }
 const balance=await readVerifiedManualPaymentBalance(db,stripe,{organizationId:input.organizationId,reservationId:b.id,live:input.live});
 // A prior refund unrelated to this reviewed change requires reconciliation
 // rather than guessing credit/refund entitlement; do not double subtract.
 if(balance.availableCents!==balance.collectedCents||balance.confirmedRefunds.length)throw Error("MANUAL_REDUCTION_BALANCE_REVIEW_REQUIRED");
 return runIngestTransaction(db,"MANUAL",async tx=>{
   await tx.$queryRaw`SELECT "id" FROM "Reservation" WHERE "id"=${b.id} FOR UPDATE`;
   const existing=await parent(tx,input.modificationId);
   if(existing){
    if(existing.reservationId!==b.id||existing.organizationId!==input.organizationId||existing.amountCents!==input.expectedRefundCents)throw Error("MANUAL_REDUCTION_APPROVAL_CHANGED");
    return {reference:existing.modificationId,replayed:true};
   }
   const current=await tx.reservation.findFirst({where:{id:b.id,property:{organizationId:input.organizationId}},include:{property:{select:{organizationId:true,timezone:true,status:true,distributionEnabled:true,distributionStatus:true}}}});
   const m=await tx.reservationModification.findFirst({where:{id:input.modificationId,reservationId:b.id,requestSource:SOURCE,status:"HOST_APPROVAL_REQUIRED",financialAction:"REDUCTION_REVIEW_REQUIRED"}});
   const consent=m?.guestConfirmation as any;
   if(!current||!m||!await verifiedManualStripeLinkReservation(tx,current,input.organizationId)||current.property.status!=="ACTIVE"||
      current.status!=="ACTIVE"||current.paymentState!=="PAID"||current.cancellationRequestedAt||current.checkIn<=input.now||m.proposedCheckIn<=input.now||
      current.updatedAt.toISOString()!==balance.reservationVersion||current.updatedAt.getTime()!==m.baseReservationUpdatedAt.getTime()||
      current.checkIn.getTime()!==m.currentCheckIn.getTime()||current.checkOut.getTime()!==m.currentCheckOut.getTime()||
      cents(current.totalAmount)!==balance.collectedCents||cents(current.amountCollected)!==balance.collectedCents||
      cents(m.currentTotalAmount)!==balance.collectedCents||cents(m.proposedTotalAmount)<=0||
      cents(m.currentTotalAmount)-cents(m.proposedTotalAmount)!==input.expectedRefundCents||-cents(m.amountDifference)!==input.expectedRefundCents||
      current.stripeConnectedAccountId!==balance.accountId||current.currency!==balance.currency||m.currency!==balance.currency||
      consent?.confirmed!==true||consent.acceptedNoRefundReduction!==false||consent.confirmedPreviewFingerprint!==m.requestFingerprint)
     throw Error("MANUAL_REDUCTION_APPROVAL_CHANGED");
   const pending=await tx.$queryRawUnsafe<{id:string}[]>('SELECT "id" FROM "ManualReservationPaymentRequest" WHERE "targetReservationId"=$1 AND "state" NOT IN (\'CONFIRMED\',\'CLOSED_UNPAID\') LIMIT 1',b.id);
   if(pending.length||await tx.reservationModification.findFirst({where:{reservationId:b.id,id:{not:m.id},status:{in:["HOST_APPROVAL_REQUIRED","APPLYING","AWAITING_PAYMENT","PAYMENT_PROCESSING"]}}}))
      throw Error("ACTIVE_RESERVATION_MODIFICATION_EXISTS");
   const receipts=await tx.$queryRawUnsafe<{acceptedPaymentIntentId:string;amountCents:number;accountId:string;currency:string}[]>(`SELECT "acceptedPaymentIntentId","amountCents","accountId","currency" FROM "ManualReservationPaymentRequest" WHERE "organizationId"=$1 AND "propertyId"=$2 AND "state"='CONFIRMED' AND ("reservationId"=$3 OR "targetReservationId"=$3)`,input.organizationId,current.propertyId,current.id);
   if(receipts.length!==balance.balances.length||receipts.some(r=>r.accountId!==balance.accountId||r.currency!==balance.currency||!balance.balances.some(x=>x.paymentIntentId===r.acceptedPaymentIntentId&&x.receivedCents===r.amountCents)))throw Error("MANUAL_REDUCTION_BALANCE_REVIEW_REQUIRED");
   const available=await checkPropertyAvailability({propertyId:current.propertyId,checkIn:m.proposedCheckIn,checkOut:m.proposedCheckOut,excludeReservationId:b.id},tx);
   if(!available.available)throw Error("DATES_UNAVAILABLE");
   await tx.$executeRawUnsafe(`INSERT INTO "ManualReservationReductionRefund" ("modificationId","reservationId","originalRequestId","organizationId","accountId","currency","amountCents","approvedBy")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,m.id,b.id,current.externalId,input.organizationId,balance.accountId,balance.currency,input.expectedRefundCents,input.requestedByUserId);
   for(const leg of planManualPaymentRefund(balance,input.expectedRefundCents))await tx.$executeRawUnsafe('INSERT INTO "ManualReservationReductionRefundLeg" ("modificationId","paymentIntentId","amountCents") VALUES ($1,$2,$3)',m.id,leg.paymentIntentId,leg.amountCents);
   const update=await tx.reservation.updateMany({where:{id:current.id,updatedAt:current.updatedAt,status:"ACTIVE",paymentState:"PAID"},data:{
     checkIn:m.proposedCheckIn,checkOut:m.proposedCheckOut,totalAmount:m.proposedTotalAmount,pricingBreakdown:m.proposedPricing as Prisma.InputJsonValue,
     guestTokenExpiresAt:new Date(m.proposedCheckOut.getTime()+48*3600000),lastReconciledCheckIn:current.lastReconciledCheckIn??current.checkIn,
     lastReconciledCheckOut:current.lastReconciledCheckOut??current.checkOut,lastHardwareSyncAt:null}});
   if(update.count!==1)throw Error("MANUAL_REDUCTION_APPROVAL_CHANGED");
   const mod=await tx.reservationModification.updateMany({where:{id:m.id,status:"HOST_APPROVAL_REQUIRED"},data:{status:"APPLIED",appliedAt:input.now}});
   if(mod.count!==1)throw Error("MANUAL_REDUCTION_APPROVAL_CHANGED");
   if(current.property.distributionEnabled&&current.property.distributionStatus==="ACTIVE"){
    const tz=current.property.timezone??"America/Puerto_Rico";
    await persistChannexAriReservationIntent({db:tx,organizationId:input.organizationId,propertyId:current.propertyId,reservationId:b.id,
     previous:{checkIn:current.checkIn,checkOut:current.checkOut,status:"ACTIVE"},current:{checkIn:m.proposedCheckIn,checkOut:m.proposedCheckOut,status:"ACTIVE"},
     propertyTimezone:tz,todayDateKey:formatInTimeZone(input.now,tz,"yyyy-MM-dd"),now:input.now,coalesceMs:0});
   }
   return {reference:m.id,replayed:false};
 });
}
export async function declineManualReduction(db:PrismaClient,input:{organizationId:string;reservationId:string;modificationId:string;requestedByRole:string;requestedByUserId:string;now:Date}){
 if(!admins.has(input.requestedByRole)||!input.requestedByUserId)throw Error("MANUAL_REDUCTION_APPROVAL_REQUIRED");
 return runIngestTransaction(db,"MANUAL",async tx=>{
   await tx.$queryRaw`SELECT "id" FROM "Reservation" WHERE "id"=${input.reservationId} FOR UPDATE`;
   const b=await tx.reservation.findFirst({where:{id:input.reservationId,property:{organizationId:input.organizationId}}});
   if(!b||!await verifiedManualStripeLinkReservation(tx,b,input.organizationId))throw Error("MANUAL_REDUCTION_NOT_AVAILABLE");
   const m=await tx.reservationModification.findFirst({where:{id:input.modificationId,reservationId:b.id,requestSource:SOURCE}});
   if(!m||m.status!=="HOST_APPROVAL_REQUIRED"||await parent(tx,m.id))throw Error("MANUAL_REDUCTION_APPROVAL_CHANGED");
   await tx.reservationModification.update({where:{id:m.id},data:{status:"CANCELLED",cancelledAt:input.now,failureCode:"HOST_DECLINED_REDUCTION"}});
   return {status:"CANCELLED"};
 });
}
function verifyRefund(row:Parent,leg:Leg,proof:Stripe.Refund){
 if(!proof.id?.startsWith("re_")||(leg.refundId&&proof.id!==leg.refundId)||proof.payment_intent!==leg.paymentIntentId||
   proof.amount!==leg.amountCents||proof.currency!==row.currency||proof.metadata?.flow!==FLOW||
   proof.metadata?.modificationId!==row.modificationId||proof.metadata?.reservationId!==row.reservationId||
   proof.metadata?.paymentIntentId!==leg.paymentIntentId)throw Error("MANUAL_REDUCTION_REFUND_SCOPE_MISMATCH");
}
function stateFor(proof:Stripe.Refund){return proof.status==="succeeded"?"SUCCEEDED":proof.status==="pending"||proof.status==="requires_action"?"PENDING":proof.status==="failed"||proof.status==="canceled"?"FAILED":"REVIEW";}
async function refreshParent(db:PrismaClient,id:string){
 return db.$transaction(async tx=>{
   await tx.$queryRawUnsafe('SELECT "modificationId" FROM "ManualReservationReductionRefund" WHERE "modificationId"=$1 FOR UPDATE',id);
   const summary=await reductionRefundSummary(tx,id);if(!summary)throw Error("MANUAL_REDUCTION_REFUND_NOT_FOUND");
   await tx.$executeRawUnsafe('UPDATE "ManualReservationReductionRefund" SET "state"=$2,"updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE \'UTC\' WHERE "modificationId"=$1',id,summary.state);
   return summary;
 },{isolationLevel:"Serializable"});
}
// An uncertain create is not permission to create again, even after Stripe's
// idempotency-key retention. Bind only unique, complete, same-account evidence
// for this previously claimed operation. Partial lists or ambiguous metadata
// leave the durable decision in REVIEW. Never adopt an unrelated equal refund.
async function recoverUnboundReductionRefund(db:PrismaClient,stripe:ReductionRefundPort,row:Parent,leg:Leg,expectedId?:string){
 if(leg.state!=="REVIEW"||leg.refundId||!stripe.refunds.list)return false;
 const options={stripeAccount:row.accountId};
 const result=await stripe.refunds.list({payment_intent:leg.paymentIntentId,limit:100},options);
 if(result.has_more||result.data.some(f=>f.payment_intent!==leg.paymentIntentId||f.currency!==row.currency)||
    new Set(result.data.map(f=>f.id)).size!==result.data.length)return false;
 // Reject even a conflicting amount on the same durable operation, rather
 // than treating it as an unrelated refund and adopting a second candidate.
 const matches=result.data.filter(f=>f.metadata?.flow===FLOW&&f.metadata?.modificationId===row.modificationId&&f.metadata?.paymentIntentId===leg.paymentIntentId);
 if(matches.length!==1||(expectedId&&matches[0].id!==expectedId))return false;
 verifyRefund(row,leg,matches[0]);
 const proof=await stripe.refunds.retrieve(matches[0].id,{},options);
 if(proof.id!==matches[0].id)return false;
 verifyRefund(row,leg,proof);
 const state=stateFor(proof);
 const count=await db.$executeRawUnsafe(`UPDATE "ManualReservationReductionRefundLeg" SET "state"=$3,"refundId"=$4,"providerStatus"=$5,"failureReason"=$6,
   "updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC' WHERE "modificationId"=$1 AND "paymentIntentId"=$2 AND "state"='REVIEW' AND "refundId" IS NULL`,
   row.modificationId,leg.paymentIntentId,state,proof.id,proof.status,proof.status==="failed"?proof.failure_reason??null:null);
 return count===1;
}
export async function processManualReductionRefund(db:PrismaClient,stripe:ReductionRefundPort,id:string){
 const summary=await reductionRefundSummary(db,id);if(!summary)throw Error("MANUAL_REDUCTION_REFUND_NOT_FOUND");
 const row=summary.row;
 for(const leg of summary.legs){
  const [claimed]=await db.$queryRawUnsafe<Leg[]>(`UPDATE "ManualReservationReductionRefundLeg" SET "state"='SUBMITTING',"updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
     WHERE "modificationId"=$1 AND "paymentIntentId"=$2 AND "state"='REQUESTED' RETURNING *`,id,leg.paymentIntentId);
  if(!claimed&&leg.state==="REVIEW"&&!leg.refundId){
   // A recovered receipt is a read-only provider operation. Throttle future
   // scans of unresolved rows without resetting them to REQUESTED.
   try{await recoverUnboundReductionRefund(db,stripe,row,leg);}catch{/* missing or ambiguous evidence stays in REVIEW */}
   await db.$executeRawUnsafe(`UPDATE "ManualReservationReductionRefundLeg" SET "updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC' WHERE "modificationId"=$1 AND "paymentIntentId"=$2 AND "state"='REVIEW' AND "refundId" IS NULL`,id,leg.paymentIntentId);
   continue;
  }
  if(!claimed&&!((leg.state==="PENDING"||leg.state==="REVIEW")&&leg.refundId))continue;
  const metadata={flow:FLOW,modificationId:id,reservationId:row.reservationId,paymentIntentId:leg.paymentIntentId};
  try{
   const proof=claimed?(await createDirectBookingStripeRefund({stripeClient:stripe,connectedAccountId:row.accountId,
     params:{payment_intent:leg.paymentIntentId,amount:leg.amountCents,refund_application_fee:false,metadata},options:{idempotencyKey:"pingo-manual-reduction-v1:"+id+":"+leg.paymentIntentId}})).refund:
     await stripe.refunds.retrieve(leg.refundId!,{},{stripeAccount:row.accountId});
   verifyRefund(row,leg,proof);
   await db.$executeRawUnsafe(`UPDATE "ManualReservationReductionRefundLeg" SET "state"=$3,"refundId"=$4,"providerStatus"=$5,"failureReason"=$6,
     "updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC' WHERE "modificationId"=$1 AND "paymentIntentId"=$2 AND "state" NOT IN ('FAILED','SUCCEEDED') AND ("refundId" IS NULL OR "refundId"=$4)`,
    id,leg.paymentIntentId,stateFor(proof),proof.id,proof.status,proof.status==="failed"?proof.failure_reason??null:null);
  }catch{
   await db.$executeRawUnsafe(`UPDATE "ManualReservationReductionRefundLeg" SET "state"='REVIEW',"updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
    WHERE "modificationId"=$1 AND "paymentIntentId"=$2 AND "state" NOT IN ('FAILED','SUCCEEDED')`,id,leg.paymentIntentId);
  }
 }
 return refreshParent(db,id);
}
export async function reconcileManualReductionOperations(db:PrismaClient,id:string,reconcile:(id:string)=>Promise<unknown>=reconcileReservation){
 const [r]=await db.$queryRawUnsafe<Parent[]>(`UPDATE "ManualReservationReductionRefund" p SET "operationsState"='CLAIMED',"updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
    FROM "ReservationModification" m JOIN "Reservation" b ON b."id"=m."reservationId"
    WHERE p."modificationId"=$1 AND p."operationsState"='PENDING' AND m."id"=p."modificationId" AND p."reservationId"=b."id"
    AND m."requestSource"=$2 AND m."status"='APPLIED' AND b."status"='ACTIVE'
    AND b."checkIn"=m."proposedCheckIn" AND b."checkOut"=m."proposedCheckOut" RETURNING p.*`,id,SOURCE);
 if(!r){
   await db.$executeRawUnsafe(`UPDATE "ManualReservationReductionRefund" SET "operationsState"='REVIEW' WHERE "modificationId"=$1 AND "operationsState"='PENDING'`,id);
   return;
 }
 try{await reconcile(r.reservationId);await db.$executeRawUnsafe('UPDATE "ManualReservationReductionRefund" SET "operationsState"=\'DONE\' WHERE "modificationId"=$1 AND "operationsState"=\'CLAIMED\'',id);}
 catch{await db.$executeRawUnsafe('UPDATE "ManualReservationReductionRefund" SET "operationsState"=\'REVIEW\' WHERE "modificationId"=$1 AND "operationsState"=\'CLAIMED\'',id);}
}
export function isManualReductionRefundEvent(event:Stripe.Event){
 const o=event.data.object as Stripe.Refund;
 return ["refund.created","refund.updated","refund.failed"].includes(event.type)&&o.object==="refund"&&o.metadata?.flow===FLOW;
}
export async function handleVerifiedManualReductionRefundEvent(db:PrismaClient,stripe:ReductionRefundPort,event:Stripe.Event,live:boolean){
 if(!isManualReductionRefundEvent(event)||event.livemode!==live||!event.account)return "IGNORED";
 const hint=event.data.object as Stripe.Refund,id=hint.metadata?.modificationId;
 if(!id)return "IGNORED";
 const summary=await reductionRefundSummary(db,id);
 if(!summary||summary.row.accountId!==event.account||hint.metadata?.reservationId!==summary.row.reservationId)return "IGNORED";
 const leg=summary.legs.find(l=>l.paymentIntentId===hint.metadata?.paymentIntentId);
 if(!leg||hint.payment_intent!==leg.paymentIntentId||hint.currency!==summary.row.currency||hint.amount!==leg.amountCents)return "IGNORED";
 if(!leg.refundId){
  if(await recoverUnboundReductionRefund(db,stripe,summary.row,leg,hint.id))return (await refreshParent(db,id)).state;
  throw Error("MANUAL_REDUCTION_REFUND_RECEIPT_NOT_BOUND");
 }
 if(leg.refundId!==hint.id)return "IGNORED";
 const proof=await stripe.refunds.retrieve(leg.refundId,{},{stripeAccount:summary.row.accountId});
 verifyRefund(summary.row,leg,proof);
 // Once a provider confirms failure, an old success event must not revive it.
 const state=stateFor(proof);
 if(state==="FAILED"||state==="SUCCEEDED")await db.$executeRawUnsafe(`UPDATE "ManualReservationReductionRefundLeg" SET "state"=$3,"providerStatus"=$4,"failureReason"=$5,
   "updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC' WHERE "modificationId"=$1 AND "paymentIntentId"=$2 AND "state"<>'FAILED'`,
    id,leg.paymentIntentId,state,proof.status,proof.status==="failed"?proof.failure_reason??null:null);
 return (await refreshParent(db,id)).state;
}
export async function recoverManualReductionRefunds(db:PrismaClient,stripe:ReductionRefundPort,limit=10){
 await db.$executeRawUnsafe(`UPDATE "ManualReservationReductionRefundLeg" SET "state"='REVIEW' WHERE "state"='SUBMITTING' AND "updatedAt"<CURRENT_TIMESTAMP AT TIME ZONE 'UTC'-INTERVAL '10 minutes'`);
 await db.$executeRawUnsafe(`UPDATE "ManualReservationReductionRefund" SET "operationsState"='REVIEW' WHERE "operationsState"='CLAIMED' AND "updatedAt"<CURRENT_TIMESTAMP AT TIME ZONE 'UTC'-INTERVAL '10 minutes'`);
 const rows=await db.$queryRawUnsafe<{modificationId:string}[]>(`SELECT DISTINCT p."modificationId" FROM "ManualReservationReductionRefund" p
   JOIN "ManualReservationReductionRefundLeg" l ON l."modificationId"=p."modificationId" WHERE p."operationsState"='PENDING'
   OR l."state"='REQUESTED' OR (l."state" IN ('PENDING','REVIEW') AND l."refundId" IS NOT NULL)
   OR (l."state"='REVIEW' AND l."refundId" IS NULL AND l."updatedAt"<CURRENT_TIMESTAMP AT TIME ZONE 'UTC'-INTERVAL '10 minutes') LIMIT $1`,Math.min(20,Math.max(1,limit)));
 for(const row of rows){try{await reconcileManualReductionOperations(db,row.modificationId);await processManualReductionRefund(db,stripe,row.modificationId);}catch{/* durable receipts remain available for review */}}
 return {checked:rows.length};
}

export async function readManualNoRefundOperation(db:Reader,modificationId:string){
 return (await db.$queryRawUnsafe<{state:string}[]>('SELECT "state" FROM "ManualReservationNoRefundActivation" WHERE "modificationId"=$1',modificationId))[0]?.state??null;
}
export async function reconcileManualNoRefundOperation(db:PrismaClient,id:string,reconcile:(id:string)=>Promise<unknown>=reconcileReservation){
 // Claim only the exact active reservation and current applied date interval.
 // Later cancellation/date changes supersede a pending operation.
 const [row]=await db.$queryRawUnsafe<{reservationId:string}[]>(`UPDATE "ManualReservationNoRefundActivation" a SET "state"='CLAIMED',"updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
    FROM "ReservationModification" m JOIN "Reservation" b ON b."id"=m."reservationId"
    WHERE a."modificationId"=$1 AND a."state"='PENDING' AND m."id"=a."modificationId" AND a."reservationId"=b."id"
    AND m."requestSource"=$2 AND m."status"='APPLIED' AND b."status"='ACTIVE'
    AND b."checkIn"=m."proposedCheckIn" AND b."checkOut"=m."proposedCheckOut" RETURNING a."reservationId"`,id,SOURCE);
 if(!row){
   await db.$executeRawUnsafe(`UPDATE "ManualReservationNoRefundActivation" a SET "state"='SUPERSEDED',"updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
      FROM "Reservation" b WHERE a."modificationId"=$1 AND a."state"='PENDING' AND b."id"=a."reservationId" AND b."status"='CANCELLED'`,id);
   await db.$executeRawUnsafe(`UPDATE "ManualReservationNoRefundActivation" SET "state"='REVIEW' WHERE "modificationId"=$1 AND "state"='PENDING'`,id);
   return readManualNoRefundOperation(db,id);
 }
 try{await reconcile(row.reservationId);
   await db.$executeRawUnsafe('UPDATE "ManualReservationNoRefundActivation" SET "state"=\'DONE\',"updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE \'UTC\' WHERE "modificationId"=$1 AND "state"=\'CLAIMED\'',id);}
 catch{await db.$executeRawUnsafe('UPDATE "ManualReservationNoRefundActivation" SET "state"=\'REVIEW\',"updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE \'UTC\' WHERE "modificationId"=$1 AND "state"=\'CLAIMED\'',id);}
 return readManualNoRefundOperation(db,id);
}
export async function recoverNoRefundReductionOperations(db:PrismaClient,limit=10){
 await db.$executeRawUnsafe(`UPDATE "ManualReservationNoRefundActivation" SET "state"='REVIEW' WHERE "state"='CLAIMED' AND "updatedAt"<CURRENT_TIMESTAMP AT TIME ZONE 'UTC'-INTERVAL '10 minutes'`);
 const rows=await db.$queryRawUnsafe<{modificationId:string}[]>('SELECT "modificationId" FROM "ManualReservationNoRefundActivation" WHERE "state"=\'PENDING\' ORDER BY "createdAt" LIMIT $1',Math.max(1,Math.min(20,limit)));
 for(const row of rows)try{await reconcileManualNoRefundOperation(db,row.modificationId);}catch{/* leave explicit evidence */}
 return {checked:rows.length};
}
