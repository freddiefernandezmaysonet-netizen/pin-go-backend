import {settledBasisForTarget,sameSettledBasis,matchesSettledProviderBalance,type ProviderBalance,type SettledReductionBasis} from "./manual-reservation-adjusted-balance";
import {randomUUID} from "node:crypto";
import {preparePaymentLink,reconcileManualPayment} from "./manual-reservation-payment.policy.ts";
import type {PaymentIntentRecord,HoldEvidence,PaymentSnapshot,IntentState,Decision} from "./manual-reservation-payment.policy.ts";

/** Adapter for Prisma transaction client. Runtime port implementations must call
 * Pin&Go's canonical availability, ingest and existing ARI outbox in this tx.
 * Never invoke an external Stripe call or dispatch email in a DB transaction.
 */
export interface Tx {
  $queryRawUnsafe<T=unknown>(query:string,...values:unknown[]):Promise<T>;
  $executeRawUnsafe(query:string,...values:unknown[]):Promise<number>;
}
export interface DB {
  $transaction<T>(run:(tx:Tx)=>Promise<T>,opts:{isolationLevel:"Serializable"}):Promise<T>;
}
export interface Ports {
  available(tx:Tx,propertyId:string,checkIn:Date,checkOut:Date,ownHoldId?:string,targetReservationId?:string):Promise<boolean>;
  /** Fully persist one canonical MANUAL/PAID reservation and durable side-effect
   * intents in THIS tx. Must not call the existing outer ingest+dispatch wrapper. */
  finalize(tx:Tx,request:StoredRequest,paymentIntentId:string):Promise<string>;
  /** Use existing availability outbox for the exact changed range; never Full Sync. */
  availabilityChanged(tx:Tx,request:StoredRequest,change:"HOLD"|"RELEASE"|"CONFIRMED"):Promise<void>;
}
export type StoredRequest = Omit<PaymentIntentRecord,"holdId"|"requestId"> & {
  id:string; clientRequestId:string; holdId:string|null; holdReference:string;
  checkIn:Date;checkOut:Date;createdAt:Date;checkoutStartedAt:Date|null;cancelRequestedAt:Date|null;quote:unknown; reservationId:string|null;
  distributionRequired:boolean;distributionConfirmed:boolean;reviewReason:string|null;targetReservationId?:string|null;
};
export function manualCheckoutExpiresAt(row:StoredRequest){
  return Math.floor(Math.min(row.createdAt.getTime()+24*60*60*1000,row.checkIn.getTime(),
    row.targetReservationId?Date.parse((row.quote as {paymentDeadline:string}).paymentDeadline):Infinity)/1000);
}
export function manualCheckoutWindowAvailable(row:StoredRequest,now:Date){
  const remaining=manualCheckoutExpiresAt(row)-Math.floor(now.getTime()/1000);
  return Number.isFinite(remaining)&&remaining>=30*60+5&&remaining<=24*60*60;
}
function arrivalCutoff(row:StoredRequest){
  return Math.min(row.checkIn.getTime(),row.targetReservationId?Date.parse((row.quote as {originalCheckIn:string}).originalCheckIn):Infinity);
}
type StartInput={organizationId:string;propertyId:string;clientRequestId:string;
  checkIn:Date;checkOut:Date;amountCents:number;currency:"usd";quote:unknown;targetReservationId?:string};
type Property={id:string;organizationId:string;accountId:string|null;chargesEnabled:boolean;
  distributionRequired:boolean};

const projection='"id","organizationId","propertyId","clientRequestId","holdId","holdReference","checkIn","checkOut","createdAt","checkoutStartedAt","cancelRequestedAt","accountId","amountCents","currency","quote","state","sessionId","acceptedPaymentIntentId","reservationId","targetReservationId","distributionRequired","distributionConfirmed","reviewReason"';
function transient(e:unknown) { const x=e as {code?:string;meta?:{code?:string}};
  return x?.code==="P2034" || (x?.code==="P2010" && ["40001","40P01"].includes(x.meta?.code??"")); }
async function serial<T>(db:DB,work:(tx:Tx)=>Promise<T>):Promise<T>{
  for(let i=0;;i++)try{return await db.$transaction(work,{isolationLevel:"Serializable"});}
    catch(e){if(!transient(e)||i===4)throw e;}
}
function asPolicy(row:StoredRequest):PaymentIntentRecord{
  return {...row,requestId:row.id,holdId:row.holdReference,state:row.state as IntentState};
}
async function read(tx:Tx,id:string):Promise<StoredRequest|null>{
  const rows=await tx.$queryRawUnsafe<StoredRequest[]>(`SELECT ${projection} FROM "ManualReservationPaymentRequest" WHERE "id"=$1 FOR UPDATE`,id);
  return rows[0]??null;
}
async function lockProperty(tx:Tx,propertyId:string,orgId:string):Promise<Property>{
  const [p]=await tx.$queryRawUnsafe<Property[]>(`SELECT p."id",p."organizationId",
    o."stripeConnectAccountId" AS "accountId",o."stripeConnectChargesEnabled" AS "chargesEnabled",
    (p."distributionEnabled" AND p."distributionStatus"='ACTIVE') AS "distributionRequired"
    FROM "Property" p JOIN "Organization" o ON o."id"=p."organizationId"
    WHERE p."id"=$1 AND p."organizationId"=$2 AND p."status"='ACTIVE' FOR UPDATE OF p`,propertyId,orgId);
  if(!p)throw new Error("PROPERTY_NOT_AUTHORIZED"); return p;
}
async function holdEvidence(tx:Tx,row:StoredRequest,ports:Ports):Promise<HoldEvidence>{
  const h=row.holdId?await tx.$queryRawUnsafe<{id:string;propertyId:string;startDate:Date;endDate:Date;reason:string}[]>(
    'SELECT "id","propertyId","startDate","endDate","reason" FROM "PropertyBlockedDate" WHERE "id"=$1',row.holdId):[];
  const own=h[0]?.id===row.holdReference&&h[0]?.propertyId===row.propertyId&&
    h[0]?.reason==="MANUAL_PAYMENT_HOLD"&&h[0]?.startDate.getTime()===row.checkIn.getTime()&&h[0]?.endDate.getTime()===row.checkOut.getTime();
  let targetValid=true;
  if(row.targetReservationId){
    const q=row.quote as {baseUpdatedAt:string;originalRequestId:string;originalTotalCents:number;proposedTotalCents:number;settledReductionBasis?:SettledReductionBasis};
    const targets=await tx.$queryRawUnsafe<{updatedAt:Date;totalAmount:unknown;amountCollected:unknown;checkIn:Date}[]>(`SELECT b."updatedAt",b."totalAmount",b."amountCollected",b."checkIn"
      FROM "Reservation" b JOIN "ManualReservationPaymentRequest" r ON r."id"=b."externalId" AND r."reservationId"=b."id"
      WHERE b."id"=$1 AND b."propertyId"=$2 AND r."organizationId"=$3 AND r."id"=$4 AND b."status"='ACTIVE'
      AND b."paymentState"='PAID' AND b."source"='MANUAL' AND b."externalProvider"='PIN_GO_MANUAL' AND b."externalRaw"->>'createdFrom'='MANUAL_STRIPE_LINK'
      AND b."cancellationRequestedAt" IS NULL AND r."state"='CONFIRMED' AND b."stripeConnectedAccountId"=$5 AND r."accountId"=$5
      AND r."sessionId"=b."stripeCheckoutSessionId" AND r."acceptedPaymentIntentId"=b."stripePaymentIntentId"`,row.targetReservationId,row.propertyId,row.organizationId,q.originalRequestId,row.accountId);
    targetValid=targets.length===1&&targets[0].updatedAt.toISOString()===q.baseUpdatedAt&&targets[0].checkIn>new Date()&&row.checkIn>new Date()&&
      Math.round(Number(targets[0].totalAmount)*100)===q.originalTotalCents&&Math.round(Number(targets[0].amountCollected)*100)===(q.settledReductionBasis?.grossCents??q.originalTotalCents)&&q.proposedTotalCents===q.originalTotalCents+row.amountCents;
    if(targetValid&&q.settledReductionBasis)targetValid=sameSettledBasis(await settledBasisForTarget(tx,{reservationId:row.targetReservationId,organizationId:row.organizationId,propertyId:row.propertyId,accountId:row.accountId,originalRequestId:q.originalRequestId,currency:row.currency}),q.settledReductionBasis);
  }
  return {id:row.holdReference,organizationId:row.organizationId,propertyId:row.propertyId,requestId:row.id,
    state:own?"ACTIVE":row.state==="CONFIRMED"?"CONSUMED":"RELEASED",distributionRequired:row.distributionRequired,
    distributionConfirmed:row.distributionConfirmed,
    conflictingBooking:own?(!targetValid||!(await ports.available(tx,row.propertyId,row.checkIn,row.checkOut,row.holdReference,row.targetReservationId??undefined))):true};
}
export async function startPaymentRequest(db:DB,ports:Ports,input:StartInput):Promise<StoredRequest>{
  if(!input.clientRequestId || !Number.isInteger(input.amountCents)||input.amountCents<=0||
      input.amountCents>2147483647||input.currency!=="usd"||
      !Number.isFinite(input.checkIn.getTime())||!Number.isFinite(input.checkOut.getTime())||
      input.checkOut<=input.checkIn)throw new Error("INVALID_PAYMENT_REQUEST");
  return serial(db,async tx=>{
    const property=await lockProperty(tx,input.propertyId,input.organizationId);
    // A replay must reuse the same immutable quote and dates; never silently alter price.
    const existing=await tx.$queryRawUnsafe<StoredRequest[]>(`SELECT ${projection} FROM "ManualReservationPaymentRequest"
      WHERE "organizationId"=$1 AND "clientRequestId"=$2 FOR UPDATE`,input.organizationId,input.clientRequestId);
    if(existing[0]){
      const r=existing[0];
      const [same]=await tx.$queryRawUnsafe<{same:boolean}[]>(
        'SELECT "quote"=$2::jsonb AS same FROM "ManualReservationPaymentRequest" WHERE "id"=$1',r.id, JSON.stringify(input.quote));
      if((r.targetReservationId??null)!==(input.targetReservationId??null)||r.propertyId!==input.propertyId||r.checkIn.getTime()!==input.checkIn.getTime()||
        r.checkOut.getTime()!==input.checkOut.getTime()||r.amountCents!==input.amountCents||r.currency!==input.currency||!same?.same)
        throw new Error("IDEMPOTENCY_CONFLICT");
      return r;
    }
    if(!property.accountId||!property.chargesEnabled)throw new Error("STRIPE_CONNECT_NOT_READY");
    if(input.targetReservationId){
      const q=input.quote as {baseUpdatedAt?:string;originalTotalCents?:number;proposedTotalCents?:number;originalRequestId?:string;settledReductionBasis?:SettledReductionBasis};
      const [target]=await tx.$queryRawUnsafe<{id:string;updatedAt:Date;amountCollected:unknown;totalAmount:unknown;checkIn:Date;accountId:string;originalRequestId:string;currency:string}[]>(`SELECT b."id",b."updatedAt",b."amountCollected",b."totalAmount",b."checkIn",r."accountId",r."id" AS "originalRequestId",r."currency"
       FROM "Reservation" b JOIN "ManualReservationPaymentRequest" r ON r."reservationId"=b."id" AND r."id"=b."externalId"
       WHERE b."id"=$1 AND b."propertyId"=$2 AND r."organizationId"=$3 AND r."propertyId"=b."propertyId"
       AND b."status"='ACTIVE' AND b."source"='MANUAL' AND b."externalProvider"='PIN_GO_MANUAL' AND b."paymentState"='PAID'
       AND b."externalRaw"->>'createdFrom'='MANUAL_STRIPE_LINK' AND b."cancellationRequestedAt" IS NULL
       AND r."state"='CONFIRMED' AND r."sessionId"=b."stripeCheckoutSessionId" AND r."acceptedPaymentIntentId"=b."stripePaymentIntentId"
       AND r."accountId"=b."stripeConnectedAccountId" FOR UPDATE OF b`,input.targetReservationId,input.propertyId,input.organizationId);
      if(!target||target.updatedAt.toISOString()!==q.baseUpdatedAt||target.checkIn<=new Date()||
         target.accountId!==property.accountId||target.originalRequestId!==q.originalRequestId||target.currency!==input.currency||
         Math.round(Number(target.totalAmount)*100)!==q.originalTotalCents||
         Math.round(Number(target.amountCollected)*100)!==(q.settledReductionBasis?.grossCents??q.originalTotalCents)||
         q.proposedTotalCents!==Number(q.originalTotalCents)+input.amountCents)
        throw Error("DATE_CHANGE_SCOPE_MISMATCH");
      if(q.settledReductionBasis&&!sameSettledBasis(await settledBasisForTarget(tx,{reservationId:target.id,organizationId:input.organizationId,propertyId:input.propertyId,accountId:target.accountId,originalRequestId:target.originalRequestId,currency:input.currency}),q.settledReductionBasis))throw Error("MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED");
      const [activation]=await tx.$queryRawUnsafe<{state:string}[]>('SELECT "state" FROM "ManualReservationPaymentActivation" WHERE "requestId"=$1',target.originalRequestId);
      if(activation?.state!=="DONE")throw Error("ORIGINAL_RESERVATION_ACTIVATION_PENDING");
      const existingChange=await tx.$queryRawUnsafe<{id:string}[]>(`SELECT "id" FROM "ManualReservationPaymentRequest" WHERE "targetReservationId"=$1 AND "state" NOT IN ('CLOSED_UNPAID','CONFIRMED')`,target.id);
      if(existingChange.length)throw Error("ACTIVE_RESERVATION_MODIFICATION_EXISTS");
      const [receiptCheck]=await tx.$queryRawUnsafe<{total:bigint;bad:bigint}[]>(`SELECT COALESCE(SUM(r."amountCents"),0)::bigint AS total,
        COUNT(*) FILTER (WHERE r."accountId"<>$4 OR r."currency"<>$5 OR r."acceptedPaymentIntentId" IS NULL OR
          (r."targetReservationId" IS NOT NULL AND a."state" IS DISTINCT FROM 'DONE'))::bigint AS bad
        FROM "ManualReservationPaymentRequest" r LEFT JOIN "ManualReservationDateChangeActivation" a ON a."requestId"=r."id"
        WHERE r."organizationId"=$1 AND r."propertyId"=$2 AND (r."reservationId"=$3 OR r."targetReservationId"=$3) AND r."state"='CONFIRMED'`,
        input.organizationId,input.propertyId,target.id,property.accountId,input.currency);
      if(!receiptCheck||Number(receiptCheck.bad)!==0||Number(receiptCheck.total)!==(q.settledReductionBasis?.grossCents??q.originalTotalCents))
        throw Error("DATE_CHANGE_SCOPE_MISMATCH");

      const existingModification=await tx.$queryRawUnsafe<{id:string}[]>(`SELECT "id" FROM "ReservationModification" WHERE "reservationId"=$1 AND "status" IN ('AWAITING_PAYMENT','PAYMENT_PROCESSING','HOST_APPROVAL_REQUIRED','APPLYING') LIMIT 1`,target.id);
      if(existingModification.length)throw Error("ACTIVE_RESERVATION_MODIFICATION_EXISTS");
    }
    if(!await ports.available(tx,input.propertyId,input.checkIn,input.checkOut,undefined,input.targetReservationId))throw new Error("DATES_UNAVAILABLE");
    const id=randomUUID(),holdId=randomUUID();
    await tx.$executeRawUnsafe(`INSERT INTO "PropertyBlockedDate" ("id","propertyId","startDate","endDate","reason","createdAt","updatedAt")
      VALUES ($1,$2,($3::timestamptz AT TIME ZONE 'UTC'),($4::timestamptz AT TIME ZONE 'UTC'),'MANUAL_PAYMENT_HOLD',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,holdId,input.propertyId,input.checkIn,input.checkOut);
    const rows=await tx.$queryRawUnsafe<StoredRequest[]>(`INSERT INTO "ManualReservationPaymentRequest"
      ("id","organizationId","propertyId","clientRequestId","holdId","holdReference","checkIn","checkOut","accountId","amountCents","currency","quote","state","distributionRequired","targetReservationId")
      VALUES ($1,$2,$3,$4,$5,$5,($6::timestamptz AT TIME ZONE 'UTC'),($7::timestamptz AT TIME ZONE 'UTC'),$8,$9,$10,$11::jsonb,'HOLD_STAGED',$12,$13) RETURNING ${projection}`,
      id,input.organizationId,input.propertyId,input.clientRequestId,holdId,input.checkIn,input.checkOut,property.accountId,input.amountCents,input.currency,JSON.stringify(input.quote),property.distributionRequired,input.targetReservationId??null);
    const row=rows[0]!; if(row.distributionRequired)await ports.availabilityChanged(tx,row,"HOLD");return row;
  });
}
/** Authenticated host API: call this only after role/tenant authorization.
 * The provider request happens after the read transaction has committed,
 * and bindSession rechecks hold and configuration before any link is returned. */
export async function inspectCheckout(db:DB,ports:Ports,requestId:string,organizationId:string,clock:()=>Date=()=>new Date()){
  return serial(db,async tx=>{
    const row=await read(tx,requestId);
    if(!row||row.organizationId!==organizationId)throw new Error("REQUEST_NOT_FOUND");
    const p=await lockProperty(tx,row.propertyId,row.organizationId);
    if(p.accountId!==row.accountId||!p.chargesEnabled||
      p.distributionRequired!==row.distributionRequired)throw new Error("PAYMENT_CONFIGURATION_CHANGED");
    if(row.cancelRequestedAt)throw Error("PAYMENT_CANCELLATION_REQUESTED");
    const evidence=await holdEvidence(tx,row,ports);
    const decision=preparePaymentLink(asPolicy(row),evidence);
    // Inventory acknowledgement can arrive too late. If no creation was ever
    // attempted, close ONLY the exact owned block in the same transaction.
    if(row.state==="HOLD_STAGED"&&!row.sessionId&&!manualCheckoutWindowAvailable(row,clock())){
      if(!row.checkoutStartedAt&&evidence.state==="ACTIVE"){
        await closeUnissuedHold(tx,ports,row);
        return {row,decision:{action:"REJECT",reason:"PAYMENT_LINK_WINDOW_UNAVAILABLE"} as Decision};
      }
      // A prior provider attempt might exist. Never free it based on time alone.
      return {row,decision:{action:"REJECT",reason:"PAYMENT_LINK_WINDOW_UNAVAILABLE"} as Decision};
    }
    // Persist before any external Checkout creation; cancellation can release
    // a staged hold only if creation has never been attempted.
    if(decision.action==="CREATE_LINK"&&!row.checkoutStartedAt){
      await tx.$executeRawUnsafe('UPDATE "ManualReservationPaymentRequest" SET "checkoutStartedAt"=(CURRENT_TIMESTAMP AT TIME ZONE \'UTC\') WHERE "id"=$1',row.id);
    }
    return {row,decision};
  });
}
/** Server-side provider event lookup. Not a guest API or host cross-tenant lookup. */
export async function readBoundSession(db:DB,requestId:string,accountId:string,sessionId:string){
  return serial(db,async tx=>{
    const row=await read(tx,requestId);
    return row&&row.accountId===accountId&&row.sessionId===sessionId?row:null;
  });
}

/** Bind the result of a single idempotent external checkout creation. Callers
 * must verify the Checkout object, use deterministic provider idempotency and
 * not hand out the URL until this commit. */
export async function bindSession(db:DB,ports:Ports,requestId:string,sessionId:string):Promise<StoredRequest>{
  return serial(db,async tx=>{
    const row=await read(tx,requestId);if(!row)throw new Error("REQUEST_NOT_FOUND");
    const property=await lockProperty(tx,row.propertyId,row.organizationId);
    if(property.accountId!==row.accountId || !property.chargesEnabled ||
      property.distributionRequired!==row.distributionRequired)throw new Error("PAYMENT_CONFIGURATION_CHANGED");
    if(row.sessionId===sessionId&&row.state==="AWAITING_PAYMENT")return row;
    if(!sessionId || preparePaymentLink(asPolicy(row),await holdEvidence(tx,row,ports)).action!=="CREATE_LINK")
      throw new Error("LINK_NOT_ELIGIBLE");
    const [updated]=await tx.$queryRawUnsafe<StoredRequest[]>(`UPDATE "ManualReservationPaymentRequest"
      SET "sessionId"=$2,"state"='AWAITING_PAYMENT',"updatedAt"=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC') WHERE "id"=$1 RETURNING ${projection}`,row.id,sessionId);
    return updated!;
  });
}
/** Provider event must already have passed signature verification and current
 * connected-account retrieval; request state is read under lock again. */
export async function applyPaymentEvidence(db:DB,ports:Ports,requestId:string,snapshot:PaymentSnapshot,now=new Date(),verifiedPreviousBalance?:ProviderBalance){
  return serial(db,async tx=>{
    const row=await read(tx,requestId);if(!row)throw new Error("REQUEST_NOT_FOUND");
    const property=await lockProperty(tx,row.propertyId,row.organizationId);
    const evidence=await holdEvidence(tx,row,ports);
    // A change in inventory connectivity invalidates the former distribution confirmation.
    const currentEvidence=property.distributionRequired===row.distributionRequired?evidence:
      {...evidence,distributionRequired:true,distributionConfirmed:false};
    let decision=reconcileManualPayment(asPolicy(row),currentEvidence,snapshot);
    // A delayed payment settled after arrival is not a safe autonomous
    // check-in. Preserve the held inventory and verified payment for review.
    const q=row.quote as {settledReductionBasis?:SettledReductionBasis;baseUpdatedAt:string};
    if(decision.action==="FINALIZE_ATOMICALLY"&&row.targetReservationId&&q.settledReductionBasis&&
      !matchesSettledProviderBalance(q.settledReductionBasis,verifiedPreviousBalance,{reservationId:row.targetReservationId,organizationId:row.organizationId,accountId:row.accountId,currency:row.currency,version:q.baseUpdatedAt}))
      decision={action:"REVIEW",reason:"PREVIOUS_REFUND_BALANCE_NOT_VERIFIED"};
    const cutoff=arrivalCutoff(row);
    if(decision.action==="FINALIZE_ATOMICALLY"&&(!Number.isFinite(cutoff)||now.getTime()>=cutoff))
      decision={action:"REVIEW",reason:"PAYMENT_CONFIRMED_AFTER_ARRIVAL_CUTOFF"};
    if(decision.action==="WAIT" && row.state!=="HOLD_STAGED"){
      await tx.$executeRawUnsafe('UPDATE "ManualReservationPaymentRequest" SET "state"=$2,"updatedAt"=(CURRENT_TIMESTAMP AT TIME ZONE \'UTC\') WHERE "id"=$1',row.id,decision.state);
    } else if(decision.action==="REVIEW"){
      // Do not downgrade confirmed/closed rows or undo any existing reservation.
      await tx.$executeRawUnsafe(`UPDATE "ManualReservationPaymentRequest" SET "reviewReason"=$2,
        "state"=CASE WHEN "state" IN ('CONFIRMED','CLOSED_UNPAID') THEN "state" ELSE 'REVIEW' END,"updatedAt"=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC') WHERE "id"=$1`,row.id,decision.reason);
    } else if(decision.action==="FINALIZE_ATOMICALLY"||decision.action==="RELEASE_ATOMICALLY"){
      // Remove only exact owned hold and convert in same transaction. If ingest or
      // outbox fails, rollback restores the hold and request. FK blocks unrelated deletion.
      const holdId=row.holdId;
      if(!holdId||holdId!==row.holdReference)throw new Error("HOLD_NOT_OWNED");
      await tx.$executeRawUnsafe('UPDATE "ManualReservationPaymentRequest" SET "holdId"=NULL,"state"=\'REVIEW\' WHERE "id"=$1',row.id);
      const deleted=await tx.$executeRawUnsafe('DELETE FROM "PropertyBlockedDate" WHERE "id"=$1 AND "propertyId"=$2',holdId,row.propertyId);
      if(deleted!==1)throw new Error("HOLD_NOT_OWNED");
      if(decision.action==="FINALIZE_ATOMICALLY"){
        const reservationId=await ports.finalize(tx,row,decision.paymentIntentId);
        await tx.$executeRawUnsafe(`UPDATE "ManualReservationPaymentRequest" SET "state"='CONFIRMED',"reservationId"=CASE WHEN "targetReservationId" IS NULL THEN $2 ELSE NULL END,"acceptedPaymentIntentId"=$3,"updatedAt"=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC') WHERE "id"=$1`,row.id,reservationId,decision.paymentIntentId);
        if(row.distributionRequired)await ports.availabilityChanged(tx,row,"CONFIRMED");
      }else{
        await tx.$executeRawUnsafe(`UPDATE "ManualReservationPaymentRequest" SET "state"='CLOSED_UNPAID',"updatedAt"=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC') WHERE "id"=$1`,row.id);
        if(row.distributionRequired)await ports.availabilityChanged(tx,row,"RELEASE");
      }
    }
    return decision;
  });
}

async function closeUnissuedHold(tx:Tx,ports:Ports,row:StoredRequest){
  if(row.state!=="HOLD_STAGED"||row.sessionId||row.checkoutStartedAt||!row.holdId||row.holdId!==row.holdReference)
    throw Error("HOLD_NOT_OWNED");
  await tx.$executeRawUnsafe(`UPDATE "ManualReservationPaymentRequest" SET "holdId"=NULL,"state"='CLOSED_UNPAID',"reviewReason"='PAYMENT_LINK_WINDOW_UNAVAILABLE',"updatedAt"=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC') WHERE "id"=$1`,row.id);
  if(await tx.$executeRawUnsafe('DELETE FROM "PropertyBlockedDate" WHERE "id"=$1 AND "propertyId"=$2 AND "reason"=\'MANUAL_PAYMENT_HOLD\'',row.holdId,row.propertyId)!==1)throw Error("HOLD_NOT_OWNED");
  if(row.distributionRequired)await ports.availabilityChanged(tx,row,"RELEASE");
}
export async function expireUnissuedManualPaymentHold(db:DB,ports:Ports,requestId:string,now:Date){
  return serial(db,async tx=>{
    const row=await read(tx,requestId);
    if(!row||row.state!=="HOLD_STAGED"||row.sessionId||row.checkoutStartedAt||manualCheckoutWindowAvailable(row,now))return false;
    await lockProperty(tx,row.propertyId,row.organizationId);
    if((await holdEvidence(tx,row,ports)).state!=="ACTIVE")return false;
    await closeUnissuedHold(tx,ports,row);return true;
  });
}
/** Fence future link creation before initiating cancellation; an in-flight or
 * lost provider create response means the dates remain held until reconciled. */
export async function requestPaymentCancellation(db:DB,ports:Ports,requestId:string,organizationId:string,propertyId:string){
  return serial(db,async tx=>{
    const row=await read(tx,requestId);
    if(!row||row.organizationId!==organizationId||row.propertyId!==propertyId)throw Error("REQUEST_NOT_FOUND");
    await lockProperty(tx,row.propertyId,row.organizationId);
    if(row.state==="CLOSED_UNPAID")return {kind:"CLOSED" as const,row};
    if(row.state==="CONFIRMED"||row.state==="REVIEW")return {kind:"NOT_CANCELLABLE" as const,row};
    await tx.$executeRawUnsafe(`UPDATE "ManualReservationPaymentRequest" SET "cancelRequestedAt"=COALESCE("cancelRequestedAt",CURRENT_TIMESTAMP AT TIME ZONE 'UTC') WHERE "id"=$1`,row.id);
    if(row.sessionId)return {kind:"BOUND" as const,row};
    if(row.checkoutStartedAt)return {kind:"PENDING_VERIFICATION" as const,row};
    if(row.state!=="HOLD_STAGED"||!row.holdId||row.holdId!==row.holdReference||
       (await holdEvidence(tx,row,ports)).state!=="ACTIVE")throw Error("HOLD_NOT_OWNED");
    await tx.$executeRawUnsafe(`UPDATE "ManualReservationPaymentRequest" SET "holdId"=NULL,"state"='CLOSED_UNPAID',"updatedAt"=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC') WHERE "id"=$1`,row.id);
    if(await tx.$executeRawUnsafe('DELETE FROM "PropertyBlockedDate" WHERE "id"=$1 AND "propertyId"=$2',row.holdId,row.propertyId)!==1)throw Error("HOLD_NOT_OWNED");
    if(row.distributionRequired)await ports.availabilityChanged(tx,row,"RELEASE");
    return {kind:"CLOSED" as const,row};
  });
}
