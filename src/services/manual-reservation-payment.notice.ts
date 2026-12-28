import {randomUUID} from "node:crypto";
import type {PrismaClient} from "@prisma/client";
import type {StoredRequest,DB,Ports} from "./manual-reservation-payment.store.ts";
import {getPaymentLink,type StripePort} from "./manual-reservation-payment.stripe.ts";
import {getEmailSender} from "../lib/email-senders.js";
import {resolveOrganizationGuestReplyTo} from "./organization-guest-email.service";
import type {Resend} from "resend";

type Notice={state:"SENDING"|"SENT"|"REVIEW";sessionId:string;providerMessageId:string|null};
type Message={to:string;subject:string;html:string;text:string;replyTo?:string};
export type SendPaymentNotice=(msg:Message,key:string)=>Promise<string>;
function escape(v:string){return v.replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]!));}
export function recipientForPaymentNotice(r:StoredRequest){
 const q=r.quote as {guestEmail?:unknown};const email=typeof q?.guestEmail==="string"?q.guestEmail.trim():"";
 return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)&&email.length<=254?email:null;
}
export function buildManualPaymentNotice(row:StoredRequest,link:string,expiresAt:number,replyTo:string|null):Message{
 const q=row.quote as {guestName:string;propertyLabel:string;preferredLanguage:string;checkInDateKey:string;checkOutDateKey:string};
 const es=q.preferredLanguage==="es",email=recipientForPaymentNotice(row);
 if(!email)throw Error("PAYMENT_NOTICE_RECIPIENT_REQUIRED");
 const u=new URL(link);
 if(u.origin!=="https://checkout.stripe.com"||u.username||u.password)throw Error("PAYMENT_NOTICE_LINK_INVALID");
 const amount=new Intl.NumberFormat(es?"es-PR":"en-US",{style:"currency",currency:"USD"}).format(row.amountCents/100);
 const expiry=new Date(expiresAt*1000).toLocaleString(es?"es-PR":"en-US",{timeZone:"America/Puerto_Rico"});
 const subject=row.targetReservationId?(es?"Pin&Go | Pago adicional por cambio de fechas":"Pin&Go | Additional payment for date change"):es?"Pin&Go | Solicitud de pago de su reservación":"Pin&Go | Reservation payment request";
 const message=row.targetReservationId?(es?"Las fechas originales siguen vigentes hasta confirmar el pago adicional y la disponibilidad. Si ya pagó esta diferencia, no realice otro pago.":"Your original dates remain valid until the additional payment and availability are confirmed. If you already paid this difference, do not pay again."):es?"Sus fechas están retenidas temporalmente. La reservación se confirmará únicamente cuando Stripe confirme el pago. Si ya pagó, no realice otro pago.":"Your dates are temporarily held. Your reservation will be confirmed only once Stripe confirms payment. If you have already paid, do not pay again.";
 const heading=row.targetReservationId?(es?"Pagar diferencia":"Pay difference"):es?"Pagar reservación":"Pay reservation";
 const body=[q.propertyLabel,q.checkInDateKey+" → "+q.checkOutDateKey,amount,message,
   (es?"El vencimiento del enlace no garantiza la confirmación a tiempo. No intente acceder a la propiedad sin instrucciones de entrada confirmadas.":"The link expiration does not guarantee confirmation in time. Do not attempt to enter the property without confirmed entry instructions."),
   (es?"Enlace válido hasta ":"Link valid through ")+expiry+" (PR)"];
 return {to:email,subject,...(replyTo?{replyTo}:{}),text:[subject,...body,u.href].join("\n"),
   html:`<main style="font-family:Arial,sans-serif;color:#14243e;max-width:560px;margin:auto"><h1 style="color:#183d76">Pin&amp;Go</h1>
   <h2>${escape(subject)}</h2>${body.map(x=>`<p>${escape(x)}</p>`).join("")}
   <a href="${escape(u.href)}" style="display:inline-block;background:#183d76;color:#fff;padding:13px 18px;border-radius:8px;text-decoration:none">${heading}</a><p>${escape(u.href)}</p></main>`};
}
export function createResendPaymentNoticeSender(resend:Resend):SendPaymentNotice{
 return async(message,key)=>{
   const result=await resend.emails.send({from:getEmailSender("reservations"),...message},{idempotencyKey:key});
   if(result.error||!result.data?.id)throw Error("PAYMENT_NOTICE_PROVIDER_UNCONFIRMED");
   return result.data.id;
 };
}
/** Explicit host send; a durable claim prevents double send. Replayed SENT
 * returns existing receipt. Ambiguous network delivery is REVIEW, not resend. */
export async function sendManualPaymentNotice(input:{
 prisma:PrismaClient;ports:Ports;stripe:StripePort;send:SendPaymentNotice;
 organizationId:string;propertyId:string;requestId:string;live:boolean;appOrigin:string;now:Date;
}){
 const {prisma,ports,stripe,send,organizationId,propertyId,requestId,live,appOrigin,now}=input;
 const [row]=await prisma.$queryRawUnsafe<StoredRequest[]>('SELECT * FROM "ManualReservationPaymentRequest" WHERE "id"=$1 AND "organizationId"=$2 AND "propertyId"=$3',requestId,organizationId,propertyId);
 if(!row||row.state!=="AWAITING_PAYMENT"||!row.sessionId||!recipientForPaymentNotice(row))throw Error("PAYMENT_NOTICE_NOT_ELIGIBLE");
 const existing=(await prisma.$queryRawUnsafe<Notice[]>('SELECT "state","sessionId","providerMessageId" FROM "ManualReservationPaymentNotice" WHERE "requestId"=$1',row.id))[0];
 if(existing){
   if(existing.state==="SENT"&&existing.sessionId===row.sessionId&&existing.providerMessageId)return {status:"SENT" as const,providerMessageId:existing.providerMessageId};
   return {status:"REVIEW" as const};
 }
 const urlResult=await getPaymentLink({db:prisma as unknown as DB,ports,stripe,requestId,organizationId,live,appOrigin,now});
 if(urlResult.kind!=="LINK"||urlResult.sessionId!==row.sessionId)throw Error("PAYMENT_NOTICE_NOT_ELIGIBLE");
 const reply=await resolveOrganizationGuestReplyTo(prisma,organizationId);
 const message=buildManualPaymentNotice(row,urlResult.url,urlResult.expiresAt,reply.email);
 const token=randomUUID();
 const claimed=await prisma.$executeRawUnsafe(`INSERT INTO "ManualReservationPaymentNotice" ("requestId","state","sessionId","claimToken")
    SELECT "id",'SENDING',"sessionId",$4 FROM "ManualReservationPaymentRequest"
    WHERE "id"=$1 AND "organizationId"=$2 AND "propertyId"=$3 AND "state"='AWAITING_PAYMENT' AND "sessionId"=$5
    ON CONFLICT("requestId") DO NOTHING`,row.id,organizationId,propertyId,token,row.sessionId);
 if(claimed!==1)return {status:"REVIEW" as const};
 try{
   // Re-read authoritative provider session immediately before sending.
   const current=await getPaymentLink({db:prisma as unknown as DB,ports,stripe,requestId,organizationId,live,appOrigin,now:new Date()});
   if(current.kind!=="LINK"||current.sessionId!==row.sessionId||current.url!==urlResult.url)throw Error("PAYMENT_NOTICE_SESSION_CHANGED");
   const receipt=await send(message,"pingo-manual-pay-notice-v1:"+row.id);
   if(!receipt)throw Error("PAYMENT_NOTICE_PROVIDER_UNCONFIRMED");
   const n=await prisma.$executeRawUnsafe(`UPDATE "ManualReservationPaymentNotice" SET "state"='SENT',"providerMessageId"=$3,"updatedAt"=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
    WHERE "requestId"=$1 AND "claimToken"=$2 AND "state"='SENDING'`,row.id,token,receipt);
   if(n!==1)throw Error("PAYMENT_NOTICE_CLAIM_LOST");
   return {status:"SENT" as const,providerMessageId:receipt};
 }catch{
   await prisma.$executeRawUnsafe(`UPDATE "ManualReservationPaymentNotice" SET "state"='REVIEW',"updatedAt"=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
    WHERE "requestId"=$1 AND "claimToken"=$2 AND "state"='SENDING'`,row.id,token);
   return {status:"REVIEW" as const};
 }
}
