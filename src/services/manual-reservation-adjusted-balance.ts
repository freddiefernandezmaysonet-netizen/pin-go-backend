/** Only settled, explicitly approved manual reduction refunds qualify for
 * another paid date adjustment. The original charge and actual refund remain
 * distinct. No-refund reductions are NOT inferred to be reusable credits. */
import type {Tx} from "./manual-reservation-payment.store";
import type {readVerifiedManualPaymentBalance} from "./manual-reservation-payment-balance";
type Reader=Pick<Tx,"$queryRawUnsafe">;
type Receipt={id:string;amountCents:number;accountId:string;currency:string;acceptedPaymentIntentId:string;targetReservationId:string|null;quote:any;checkIn:Date;checkOut:Date;activationState:string};
type Leg={refundId:string;paymentIntentId:string;amountCents:number;state:string;providerStatus:string};
export type SettledReductionBasis={reductionId:string;grossCents:number;quotedCents:number;refundCents:number;legs:{refundId:string;paymentIntentId:string;amountCents:number}[]};
export type ProviderBalance=Awaited<ReturnType<typeof readVerifiedManualPaymentBalance>>;
const cents=(n:unknown)=>Math.round(Number(n)*100);
const iso=(d:Date)=>d.toISOString();
export async function readSettledReductionBasis(db:Reader,input:{reservationId:string;organizationId:string;propertyId:string;originalRequestId:string;accountId:string;currency:string;grossCents:number;quotedCents:number;checkIn:Date;checkOut:Date}):Promise<SettledReductionBasis|null>{
 const bad=()=>null;
 const {reservationId,organizationId,propertyId,originalRequestId,accountId,currency,grossCents,quotedCents}=input;
 if(!Number.isSafeInteger(grossCents)||!Number.isSafeInteger(quotedCents)||grossCents<=quotedCents||quotedCents<=0)return bad();
 const reductions=await db.$queryRawUnsafe<any[]>(`SELECT m."id",m."financialAction",m."appliedAt",m."currentTotalAmount",m."proposedTotalAmount",m."guestConfirmation",m."proposedCheckIn",m."proposedCheckOut",m."stripeConnectedAccountId",m."currency",r."amountCents",r."accountId",r."organizationId",r."originalRequestId",r."reservationId" AS "refundReservationId",r."operationsState",r."state" AS "refundState",r."approvedBy"
 FROM "ReservationModification" m LEFT JOIN "ManualReservationReductionRefund" r ON r."modificationId"=m."id"
 WHERE m."reservationId"=$1 AND m."status"='APPLIED' AND m."requestSource"='MANUAL_STRIPE_GUEST_REDUCTION'`,reservationId);
 if(reductions.length!==1)return bad();
 const r=reductions[0],initialGross=cents(r.currentTotalAmount),initialQuote=cents(r.proposedTotalAmount),refundCents=initialGross-initialQuote;
 if(!r.appliedAt||r.financialAction!=="REDUCTION_REVIEW_REQUIRED"||r.guestConfirmation?.confirmed!==true||
  r.guestConfirmation?.originalAmountCollectedCents!==initialGross||r.stripeConnectedAccountId!==accountId||r.currency!==currency||
  r.organizationId!==organizationId||r.refundReservationId!==reservationId||r.originalRequestId!==originalRequestId||r.accountId!==accountId||
  !r.approvedBy||r.operationsState!=="DONE"||r.refundState!=="SUCCEEDED"||r.amountCents!==refundCents||refundCents<=0||grossCents-quotedCents!==refundCents)return bad();
 const legs=await db.$queryRawUnsafe<Leg[]>(`SELECT "refundId","paymentIntentId","amountCents","state","providerStatus" FROM "ManualReservationReductionRefundLeg" WHERE "modificationId"=$1 ORDER BY "paymentIntentId"`,r.id);
 if(!legs.length||legs.some(l=>l.state!=="SUCCEEDED"||l.providerStatus!=="succeeded"||!l.refundId||!Number.isSafeInteger(l.amountCents)||l.amountCents<=0)||
   new Set(legs.map(l=>l.refundId)).size!==legs.length||legs.reduce((n,l)=>n+l.amountCents,0)!==refundCents)return bad();
 const receipts=await db.$queryRawUnsafe<Receipt[]>(`SELECT p."id",p."amountCents",p."accountId",p."currency",p."acceptedPaymentIntentId",p."targetReservationId",p."quote",p."checkIn",p."checkOut",a."state" AS "activationState"
 FROM "ManualReservationPaymentRequest" p LEFT JOIN "ManualReservationDateChangeActivation" a ON a."requestId"=p."id" WHERE p."organizationId"=$1 AND p."propertyId"=$2 AND p."state"='CONFIRMED' AND (p."reservationId"=$3 OR p."targetReservationId"=$3)`,organizationId,propertyId,reservationId);
 if(receipts.filter(p=>p.id===originalRequestId&&!p.targetReservationId).length!==1||receipts.some(p=>p.accountId!==accountId||p.currency!==currency||!p.acceptedPaymentIntentId||!Number.isSafeInteger(p.amountCents)||p.amountCents<=0||(p.id!==originalRequestId&&(p.targetReservationId!==reservationId||p.activationState!=="DONE")))||
  new Set(receipts.map(p=>p.acceptedPaymentIntentId)).size!==receipts.length||receipts.reduce((n,p)=>n+p.amountCents,0)!==grossCents||
  legs.some(l=>!receipts.some(p=>p.acceptedPaymentIntentId===l.paymentIntentId&&p.amountCents>=l.amountCents)))return bad();
 const after=receipts.filter(p=>p.quote?.settledReductionBasis!==undefined);
 if(after.some(p=>!p.quote?.settledReductionBasis||!Number.isSafeInteger(p.quote.settledReductionBasis.grossCents)))return bad();
 const before=receipts.filter(p=>p.quote?.settledReductionBasis===undefined);
 if(before.reduce((n,p)=>n+p.amountCents,0)!==initialGross)return bad();
 let gross=initialGross,quoted=initialQuote,ci=r.proposedCheckIn as Date,co=r.proposedCheckOut as Date;
 const cleanLegs=legs.map(({refundId,paymentIntentId,amountCents})=>({refundId,paymentIntentId,amountCents}));
 for(const receipt of after.sort((a,b)=>a.quote.settledReductionBasis.grossCents-b.quote.settledReductionBasis.grossCents)){
  const q=receipt.quote,previous:SettledReductionBasis={reductionId:r.id,grossCents:gross,quotedCents:quoted,refundCents,legs:cleanLegs};
  if(receipt.targetReservationId!==reservationId||!sameSettledBasis(previous,q.settledReductionBasis)||q.originalTotalCents!==quoted||
    q.proposedTotalCents!==quoted+receipt.amountCents||q.originalCheckIn!==iso(ci)||q.originalCheckOut!==iso(co))return bad();
  gross+=receipt.amountCents;quoted+=receipt.amountCents;ci=receipt.checkIn;co=receipt.checkOut;
 }
 if(gross!==grossCents||quoted!==quotedCents||iso(ci)!==iso(input.checkIn)||iso(co)!==iso(input.checkOut))return bad();
 return {reductionId:r.id,grossCents,quotedCents,refundCents,legs:cleanLegs};
}
export function sameSettledBasis(a:SettledReductionBasis|null,b:unknown){
 if(!a||!b||typeof b!=="object")return false;
 const x=b as SettledReductionBasis;
 return a.reductionId===x.reductionId&&a.grossCents===x.grossCents&&a.quotedCents===x.quotedCents&&a.refundCents===x.refundCents&&Array.isArray(x.legs)&&a.legs.length===x.legs.length&&a.legs.every(l=>x.legs.some(k=>k.refundId===l.refundId&&k.paymentIntentId===l.paymentIntentId&&k.amountCents===l.amountCents));
}
export function matchesSettledProviderBalance(basis:SettledReductionBasis,b:ProviderBalance|undefined,input:{reservationId:string;organizationId:string;accountId:string;currency:string;version:string}){
 return !!b&&b.reservationId===input.reservationId&&b.organizationId===input.organizationId&&b.accountId===input.accountId&&b.currency===input.currency&&b.reservationVersion===input.version&&b.collectedCents===basis.grossCents&&b.availableCents===basis.quotedCents&&b.confirmedRefunds.length===basis.legs.length&&basis.legs.every(l=>b.confirmedRefunds.some(k=>k.refundId===l.refundId&&k.paymentIntentId===l.paymentIntentId&&k.amountCents===l.amountCents));
}
export async function settledBasisForReservation(db:Reader,r:{id:string;propertyId:string;externalId:string;stripeConnectedAccountId:string;currency:string;amountCollected:unknown;totalAmount:unknown;checkIn:Date;checkOut:Date},organizationId:string){
 return readSettledReductionBasis(db,{reservationId:r.id,organizationId,propertyId:r.propertyId,originalRequestId:r.externalId,accountId:r.stripeConnectedAccountId,currency:r.currency,grossCents:cents(r.amountCollected),quotedCents:cents(r.totalAmount),checkIn:r.checkIn,checkOut:r.checkOut});
}
export async function settledBasisForTarget(db:Reader,input:{reservationId:string;organizationId:string;propertyId:string;accountId:string;originalRequestId:string;currency:string}){
 const [r]=await db.$queryRawUnsafe<any[]>(`SELECT "id","propertyId","externalId","stripeConnectedAccountId","currency","amountCollected","totalAmount","checkIn","checkOut" FROM "Reservation" WHERE "id"=$1 AND "propertyId"=$2 AND "externalId"=$3 AND "stripeConnectedAccountId"=$4 AND "currency"=$5`,input.reservationId,input.propertyId,input.originalRequestId,input.accountId,input.currency);
 return r?settledBasisForReservation(db,r,input.organizationId):null;
}
