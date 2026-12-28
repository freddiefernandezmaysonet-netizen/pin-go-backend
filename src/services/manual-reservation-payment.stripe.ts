import type {PrismaClient} from "@prisma/client";
import {readVerifiedManualPaymentBalance,type BalanceStripe} from "./manual-reservation-payment-balance";
import {matchesSettledProviderBalance,type SettledReductionBasis} from "./manual-reservation-adjusted-balance";
import type Stripe from "stripe";
import {inspectCheckout,bindSession,readBoundSession,applyPaymentEvidence,requestPaymentCancellation,manualCheckoutExpiresAt,expireUnissuedManualPaymentHold} from "./manual-reservation-payment.store.ts";
import type {DB,Ports,StoredRequest,Tx} from "./manual-reservation-payment.store.ts";
import type {PaymentSnapshot} from "./manual-reservation-payment.policy.ts";

const FLOW="manual_reservation_payment";
export type StripePort={
  refunds?:BalanceStripe["refunds"];
  checkout:{sessions:{
    create(params:Stripe.Checkout.SessionCreateParams,options:Stripe.RequestOptions):Promise<Stripe.Checkout.Session>;
    retrieve(id:string,params:Stripe.Checkout.SessionRetrieveParams,options:Stripe.RequestOptions):Promise<Stripe.Checkout.Session>;
    expire?(id:string,params:Stripe.Checkout.SessionExpireParams,options:Stripe.RequestOptions):Promise<Stripe.Checkout.Session>;
  }};
  paymentIntents:{retrieve(id:string,params:Stripe.PaymentIntentRetrieveParams,options:Stripe.RequestOptions):Promise<Stripe.PaymentIntent>};
};
const scope=(r:StoredRequest)=>({flow:FLOW,requestId:r.id,organizationId:r.organizationId,propertyId:r.propertyId});
function metadataMatches(r:StoredRequest,metadata:Stripe.Metadata|null){
  return Object.entries(scope(r)).every(([k,v])=>metadata?.[k]===v);
}
function opts(r:StoredRequest):Stripe.RequestOptions{
  // Same direct-charge context as Pin&Go Direct Booking; never platform fallback.
  if(!/^acct_[A-Za-z0-9_]+$/.test(r.accountId))throw Error("CONNECTED_ACCOUNT_REQUIRED");
  return {stripeAccount:r.accountId};
}
function validateSession(r:StoredRequest,s:Stripe.Checkout.Session,live:boolean){
  if(!s.id||!s.id.startsWith("cs_")||s.livemode!==live||s.mode!=="payment"||
    !metadataMatches(r,s.metadata)||s.client_reference_id!==r.id||
    s.currency!==r.currency||s.amount_total!==r.amountCents||
    (r.sessionId&&s.id!==r.sessionId))throw Error("STRIPE_SESSION_SCOPE_MISMATCH");
}
function safeHttps(url:string|null,origin:string){
  if(!url)throw Error("CHECKOUT_LINK_UNAVAILABLE");
  const candidate=new URL(url);
  // Hosted Stripe Checkout default domain only. A custom domain would require
  // explicit separately verified configuration; never send arbitrary URLs.
  if(candidate.protocol!=="https:"||candidate.origin!==origin||
    candidate.username||candidate.password)throw Error("CHECKOUT_LINK_INVALID");
  return candidate.href;
}
function originForReturn(base:string){
  const u=new URL(base);
  if(u.protocol!=="https:"||u.hostname!=="app.pin-ngo.com"||u.username||u.password||
      u.port||u.pathname!=="/"||u.search||u.hash)throw Error("INVALID_RETURN_ORIGIN");
  return u.origin;
}
function buildQuote(r:StoredRequest){
  const q=r.quote as {propertyLabel?:unknown;guestEmail?:unknown;preferredLanguage?:unknown;cancellationPolicyDisclosure?:unknown;additionalPaymentDisclosure?:unknown};
  if(!q||typeof q.propertyLabel!=="string"||!q.propertyLabel.trim()||q.propertyLabel.length>150)throw Error("INVALID_QUOTE");
  const email=typeof q.guestEmail==="string"&&q.guestEmail.includes("@")?q.guestEmail.trim():undefined;
  const disclosure=q.cancellationPolicyDisclosure;
  if(typeof disclosure!=="string"||!disclosure.trim()||disclosure.length>1200)throw Error("PAYMENT_TERMS_MISSING_OR_INVALID");
  const dateNotice=q.additionalPaymentDisclosure;
  if(dateNotice!==undefined&&(!r.targetReservationId||typeof dateNotice!=="string"||!dateNotice.trim()||dateNotice.length>1200))throw Error("PAYMENT_TERMS_MISSING_OR_INVALID");
  return {label:q.propertyLabel.trim(),email,disclosure,dateNotice:typeof dateNotice==="string"?dateNotice:undefined,locale:q.preferredLanguage==="es"?"es" as const:"en" as const};
}
/** Host API adapter. orgId comes only from authenticated administrator session.
 * Return the URL only after binding it durably to the same request. */
export async function getPaymentLink(input:{
  db:DB;ports:Ports;stripe:StripePort;requestId:string;organizationId:string;
  live:boolean;appOrigin:string;now:Date;
}):Promise<{kind:"LINK";url:string;sessionId:string;expiresAt:number}|{kind:"WAITING_FOR_INVENTORY"}>{
  const {db,ports,stripe,requestId,organizationId,live,now}=input;
  const started=Date.now();
  const clock=()=>new Date(now.getTime()+Math.max(0,Date.now()-started));
  // Read any prior refund before staging a provider attempt. No Stripe under a DB lock.
  const [candidate]=await db.$transaction(tx=>tx.$queryRawUnsafe<StoredRequest[]>('SELECT * FROM "ManualReservationPaymentRequest" WHERE "id"=$1 AND "organizationId"=$2',requestId,organizationId),{isolationLevel:"Serializable"});
  if(!candidate)throw Error("REQUEST_NOT_FOUND");
  await previousBalance(db,candidate,stripe,live);
  const {row,decision}=await inspectCheckout(db,ports,requestId,organizationId,clock);
  if(decision.action==="REJECT"&&decision.reason==="PAYMENT_LINK_WINDOW_UNAVAILABLE")throw Error(decision.reason);
  if(decision.action==="WAIT")return {kind:"WAITING_FOR_INVENTORY"};
  if(decision.action!=="CREATE_LINK"&&decision.action!=="REUSE_LINK")throw Error("PAYMENT_LINK_NOT_ELIGIBLE");
  const requestOptions=opts(row);
  let session:Stripe.Checkout.Session;
  if(decision.action==="CREATE_LINK"){
    // Stable expiration and parameters for retry after lost response. Never create
    // a second Checkout after the original 24h idempotency/checkout window.
    const expiresAt=manualCheckoutExpiresAt(row);
    const nowSec=Math.floor(clock().getTime()/1000);
    if(!Number.isFinite(expiresAt)||expiresAt-nowSec<30*60+5 || expiresAt-nowSec>24*60*60)
      throw Error("PAYMENT_LINK_WINDOW_UNAVAILABLE");
    const site=originForReturn(input.appOrigin),q=buildQuote(row);
    session=await stripe.checkout.sessions.create({
      mode:"payment",locale:q.locale,client_reference_id:row.id,
      ...(q.email?{customer_email:q.email}:{}),
      // The chosen price is the frozen server-calculated, tax-inclusive total,
      // with no new application fee. Verify actual currency and amount at fulfillment.
      line_items:[{price_data:{currency:row.currency,product_data:{name:q.label},unit_amount:row.amountCents},quantity:1}],
      allow_promotion_codes:false,expires_at:expiresAt,
      custom_text:{submit:{message:q.disclosure},...(q.dateNotice?{after_submit:{message:q.dateNotice}}:{})},
      payment_intent_data:{metadata:scope(row)},metadata:scope(row),
      success_url:site+"/booking/manual-payment/status?lang="+q.locale+"&return=checkout",
      cancel_url:site+"/booking/manual-payment/status?lang="+q.locale+"&return=back",
    },{...requestOptions,idempotencyKey:"pingo-manual-payment-v1:"+row.id});
    validateSession(row,session,live);
    if(session.expires_at!==expiresAt)throw Error("STRIPE_EXPIRY_MISMATCH");
  }else{
    session=await stripe.checkout.sessions.retrieve(row.sessionId!,{},requestOptions);
    validateSession(row,session,live);
  }
  const q=buildQuote(row);
  if(session.custom_text?.submit?.message!==q.disclosure||(session.custom_text?.after_submit?.message??undefined)!==q.dateNotice)throw Error("PAYMENT_TERMS_PROVIDER_MISMATCH");
  if(session.status!=="open"||session.payment_status!=="unpaid"||
    session.expires_at<=Math.floor(clock().getTime()/1000))throw Error("PAYMENT_LINK_NO_LONGER_OPEN");
  const url=safeHttps(session.url,"https://checkout.stripe.com");
  // Idempotent and rechecks scope, hold and configuration; never expose an unbound URL.
  const bound=await bindSession(db,ports,row.id,session.id);
  if(bound.cancelRequestedAt)throw Error("PAYMENT_CANCELLATION_REQUESTED");
  return {kind:"LINK",url,sessionId:session.id,expiresAt:session.expires_at};
}
/** Call only after the existing Stripe Connect webhook signature verification.
 * We use the event only to locate a persisted request and then retrieve the
 * current Checkout Session and PaymentIntent from its exact connected account.
 */
export async function handleVerifiedManualPaymentEvent(input:{
  db:DB;ports:Ports;stripe:StripePort;event:Stripe.Event;live:boolean;
}){
  const {db,ports,stripe,event,live}=input;
  const supported=["checkout.session.completed","checkout.session.async_payment_succeeded","checkout.session.async_payment_failed","checkout.session.expired"];
  if(!supported.includes(event.type))return {kind:"IGNORED" as const};
  const object=event.data.object as Stripe.Checkout.Session;
  if(object.metadata?.flow!==FLOW)return {kind:"IGNORED" as const};
  if(event.livemode!==live||object.livemode!==live||!event.account||!object.id||!object.metadata.requestId)
    throw Error("WEBHOOK_SCOPE_MISMATCH");
  const row=await readBoundSession(db,object.metadata.requestId,event.account,object.id);
  if(!row)throw Error("UNBOUND_MANUAL_PAYMENT_EVENT");
  if(!metadataMatches(row,object.metadata))throw Error("WEBHOOK_SCOPE_MISMATCH");
  const {snapshot}=await readCurrentPayment(row,stripe,live,event.type==="checkout.session.async_payment_failed");
  const decision=await applyCurrentEvidence(db,ports,row,stripe,live,snapshot);
  return {kind:"HANDLED" as const,decision};
}

async function previousBalance(db:DB,row:StoredRequest,stripe:StripePort,live:boolean){
 const q=row.quote as {settledReductionBasis?:SettledReductionBasis;baseUpdatedAt:string};
 if(!row.targetReservationId||!q.settledReductionBasis)return undefined;
 const b=await readVerifiedManualPaymentBalance(db as unknown as PrismaClient,stripe,{organizationId:row.organizationId,reservationId:row.targetReservationId,live});
 if(!matchesSettledProviderBalance(q.settledReductionBasis,b,{reservationId:row.targetReservationId,organizationId:row.organizationId,accountId:row.accountId,currency:row.currency,version:q.baseUpdatedAt}))throw Error("MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED");
 return b;
}
async function applyCurrentEvidence(db:DB,ports:Ports,row:StoredRequest,stripe:StripePort,live:boolean,snapshot:PaymentSnapshot,now=new Date()){
 let balance;
 if(row.state!=="CONFIRMED"&&snapshot.paymentStatus==="paid"&&snapshot.paymentIntentStatus==="succeeded"){
  try{balance=await previousBalance(db,row,stripe,live);}catch{/* A confirmed new charge with uncertain former refund needs durable review, never an automatic date change. */}
 }
 return applyPaymentEvidence(db,ports,row.id,snapshot,now,balance);
}
async function readCurrentPayment(row:StoredRequest,stripe:StripePort,live:boolean,terminalFailure=false){
  const requestOptions=opts(row);
  const session=await stripe.checkout.sessions.retrieve(row.sessionId!,{},requestOptions);
  validateSession(row,session,live);
  if(!session.status)throw Error("STRIPE_SESSION_STATUS_UNKNOWN");
  const piId=typeof session.payment_intent==="string"?session.payment_intent:session.payment_intent?.id??null;
  let pi:Stripe.PaymentIntent|null=null;
  if(piId){
    pi=await stripe.paymentIntents.retrieve(piId,{},requestOptions);
    if(pi.id!==piId||pi.livemode!==live||pi.amount!==row.amountCents||pi.currency!==row.currency||
      !metadataMatches(row,pi.metadata))throw Error("STRIPE_PAYMENT_INTENT_SCOPE_MISMATCH");
  }
  return {session,snapshot:{
    ...scope(row),accountId:row.accountId,sessionId:session.id,
    status:session.status,paymentStatus:session.payment_status,
    amountTotal:session.amount_total!,currency:session.currency!,
    paymentIntentId:piId,paymentIntentStatus:pi?.status??null,amountReceived:pi?.amount_received??null,
    // A stale failure event cannot override a subsequently paid/processing intent.
    verifiedTerminalAsyncFailure:terminalFailure,
  } satisfies PaymentSnapshot};

}
/** Only verified unpaid, open Checkout can be expired; retrieve again after
 * expiration. A concurrent payment or unknown provider result never releases. */
export async function cancelPaymentLink(input:{db:DB;ports:Ports;stripe:StripePort;requestId:string;organizationId:string;propertyId:string;live:boolean}){
  const {db,ports,stripe,requestId,organizationId,propertyId,live}=input;
  const fence=await requestPaymentCancellation(db,ports,requestId,organizationId,propertyId);
  if(fence.kind!=="BOUND")return {kind:fence.kind};
  const row=fence.row;
  let evidence=await readCurrentPayment(row,stripe,live);
  const p=evidence.snapshot;
  const safeOpen=p.status==="open"&&p.paymentStatus==="unpaid"&&
    ((!p.paymentIntentId&&p.amountReceived===null)||
      (p.paymentIntentStatus==="requires_payment_method"&&p.amountReceived===0));
  if(safeOpen){
    if(!stripe.checkout.sessions.expire)return {kind:"PENDING_VERIFICATION" as const};
    try{await stripe.checkout.sessions.expire(row.sessionId!,{}, {...opts(row),idempotencyKey:"pingo-manual-cancel-v1:"+row.id});}
    catch{/* Expiration may have applied, or payment may have won the race. Verify. */}
    evidence=await readCurrentPayment(row,stripe,live);
  }
  const decision=await applyCurrentEvidence(db,ports,row,stripe,live,evidence.snapshot);
  return {kind:decision.action==="RELEASE_ATOMICALLY"?"CLOSED" as const:decision.action==="FINALIZE_ATOMICALLY"?"PAID" as const:"PENDING_VERIFICATION" as const,decision};
}

/** Lost/delayed webhook recovery. Claim only a bounded batch of due bound
 * requests; never infer payment from elapsed time or a client redirect. */
export async function reconcilePendingManualPayments(input:{db:DB;ports:Ports;stripe:StripePort;live:boolean;now:Date;limit?:number}){
 const {db,ports,stripe,live,now}=input;
 const limit=Math.max(1,Math.min(20,Math.trunc(input.limit??10)||10));
 const due=new Date(now.getTime()-5*60_000);
 const rows=await db.$transaction(async (tx:Tx)=>tx.$queryRawUnsafe<StoredRequest[]>(`
  WITH due AS (
   SELECT "id" FROM "ManualReservationPaymentRequest"
   WHERE "state" IN ('AWAITING_PAYMENT','PROCESSING') AND "sessionId" IS NOT NULL
    AND ("lastPaymentCheckedAt" IS NULL OR "lastPaymentCheckedAt"<($2::timestamptz AT TIME ZONE 'UTC'))
   ORDER BY "lastPaymentCheckedAt" NULLS FIRST,"createdAt","id"
   LIMIT $1 FOR UPDATE SKIP LOCKED
  )
  UPDATE "ManualReservationPaymentRequest" r SET "lastPaymentCheckedAt"=($3::timestamptz AT TIME ZONE 'UTC')
  FROM due WHERE r."id"=due."id" RETURNING r.*`,limit,due,now),{isolationLevel:"Serializable"});
 const result={checked:rows.length,confirmed:0,closed:0,waiting:0,reviews:0,failed:0,unissuedClosed:0};
 // Expire unused staged holds even if the host never opens the request again.
 const unissued=await db.$transaction(async tx=>tx.$queryRawUnsafe<{id:string}[]>(`SELECT "id" FROM "ManualReservationPaymentRequest"
  WHERE "state"='HOLD_STAGED' AND "sessionId" IS NULL AND "checkoutStartedAt" IS NULL
  AND LEAST("checkIn","createdAt"+INTERVAL '24 hours',
    CASE WHEN "targetReservationId" IS NOT NULL THEN ("quote"->>'paymentDeadline')::timestamptz AT TIME ZONE 'UTC' ELSE "checkIn" END)
    < ($1::timestamptz AT TIME ZONE 'UTC')+INTERVAL '30 minutes 5 seconds'
  ORDER BY "createdAt","id" LIMIT $2`,now,limit),{isolationLevel:"Serializable"});
 for(const row of unissued)try{if(await expireUnissuedManualPaymentHold(db,ports,row.id,now))result.unissuedClosed++;}catch{result.failed++;}

 for(const row of rows){
  try{
   if(row.cancelRequestedAt){
    const r=await cancelPaymentLink({db,ports,stripe,requestId:row.id,organizationId:row.organizationId,propertyId:row.propertyId,live});
    if(r.kind==="CLOSED")result.closed++;
    else if(r.kind==="PAID")result.confirmed++;
    else result.waiting++;
    continue;
   }
   const {snapshot}=await readCurrentPayment(row,stripe,live);
   const d=await applyCurrentEvidence(db,ports,row,stripe,live,snapshot,now);
   if(d.action==="FINALIZE_ATOMICALLY")result.confirmed++;
   else if(d.action==="RELEASE_ATOMICALLY")result.closed++;
   else if(d.action==="REVIEW")result.reviews++;
   else result.waiting++;
  }catch{result.failed++;}
 }
 return result;
}
