/** This exact marker is written only by the new, confirmed manual Stripe
 * request. Scope narrower than an arbitrary Stripe ID or MANUAL reservation. */
export function isManualStripeLinkReservation(r:{source:unknown;externalProvider?:unknown;externalRaw?:unknown}){
 const raw=r.externalRaw;
 return r.source==="MANUAL"&&r.externalProvider==="PIN_GO_MANUAL"&&!!raw&&typeof raw==="object"&&
   !Array.isArray(raw)&&(raw as Record<string,unknown>).createdFrom==="MANUAL_STRIPE_LINK";
}

type PaymentBoundReservation={id:string;propertyId:string;source:unknown;externalProvider?:unknown;externalRaw?:unknown;
 externalId?:string|null;stripeCheckoutSessionId?:string|null;stripePaymentIntentId?:string|null;stripeConnectedAccountId?:string|null};
type Reader={$queryRawUnsafe<T=unknown>(query:string,...params:unknown[]):Promise<T>};
/** Existing Direct Booking callers can use their existing predicate; only the
 * new manual mode must prove its own persisted, immutable payment receipt. */
export async function verifiedManualStripeLinkReservation(db:Reader,r:PaymentBoundReservation,organizationId:string){
 if(!isManualStripeLinkReservation(r)||!organizationId||!r.externalId||!r.stripeCheckoutSessionId||!r.stripePaymentIntentId||!r.stripeConnectedAccountId)return false;
 const rows=await db.$queryRawUnsafe<{id:string}[]>(`SELECT "id" FROM "ManualReservationPaymentRequest"
 WHERE "id"=$1 AND "organizationId"=$2 AND "propertyId"=$3 AND "reservationId"=$4
 AND "state"='CONFIRMED' AND "sessionId"=$5 AND "acceptedPaymentIntentId"=$6 AND "accountId"=$7`,
 r.externalId,organizationId,r.propertyId,r.id,r.stripeCheckoutSessionId,r.stripePaymentIntentId,r.stripeConnectedAccountId);
 return rows.length===1;
}
