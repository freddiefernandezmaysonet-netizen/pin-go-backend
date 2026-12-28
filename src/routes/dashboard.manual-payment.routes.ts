import {Router,type Request,type Response,type RequestHandler} from "express";
import type {PrismaClient} from "@prisma/client";
import {fromZonedTime,formatInTimeZone} from "date-fns-tz";
import {startPaymentRequest,type StoredRequest,type DB,type Ports} from "../services/manual-reservation-payment.store";
import {getPaymentLink,cancelPaymentLink,type StripePort} from "../services/manual-reservation-payment.stripe";
import {calculateDirectBookingPricing} from "../services/direct-booking-pricing.service";
import {buildCancellationPolicySnapshot} from "../services/cancellation-policy.service";
import {sendManualPaymentNotice,recipientForPaymentNotice,type SendPaymentNotice} from "../services/manual-reservation-payment.notice";
import {confirmManualHoldDistribution} from "../services/manual-reservation-payment.inventory";
import {manualPaymentTerms} from "../services/manual-reservation-payment-terms";
import {startPaidManualDateIncreaseByHost, ManualReservationDateChangeError} from "../services/manual-reservation-date-change.service";
import {reconcileReservation} from "../services/reservation.reconcile.service";
import {persistChannexAriReservationIntent} from "../pms/outbound/channex-ari-reservation-producer.service";
import {checkPropertyAvailability} from "../services/availability.service";
import {manualPaymentIssuanceEnabled} from "../services/manual-reservation-payment.runtime";
import {parseManualDiscount,applyManualReservationDiscount,readManualDiscountSnapshot,sameManualDiscount,InvalidManualDiscount} from "../services/manual-reservation-discount.policy";
import {resolveGuestLanguage} from "../services/guest-language.service";

export function manualPaymentFeatureEnabled(env:NodeJS.ProcessEnv=process.env){
 return manualPaymentIssuanceEnabled(env);
}
const adminRoles=new Set(["ADMIN","ORG_ADMIN","PLATFORM_ADMIN"]);
export function manualPaymentHostEligible(role:unknown) {return typeof role==="string"&&adminRoles.has(role);}
const validDay=(v:unknown):v is string=>typeof v==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&
  Number.isFinite(Date.parse(v+"T00:00:00Z"))&&new Date(v+"T00:00:00Z").toISOString().slice(0,10)===v;
function localDate(day:string,time:string,tz:string){
 if(!/^\d{2}:\d{2}$/.test(time))throw Error("INVALID_PROPERTY_CHECKIN_TIME");
 const result=fromZonedTime(day+"T"+time+":00",tz);
 if(formatInTimeZone(result,tz,"yyyy-MM-dd HH:mm")!==day+" "+time)throw Error("INVALID_PROPERTY_STAY_DATE");
 return result;
}
type Dependencies={prisma:PrismaClient;ports:Ports;stripe:StripePort;auth:RequestHandler;admin:RequestHandler;
 enabled:()=>boolean;enabledForProperty:(propertyId:string)=>boolean;managementEnabled?:()=>boolean;live:boolean;appOrigin:string;now:()=>Date;
 calculate:typeof calculateDirectBookingPricing;policy:typeof buildCancellationPolicySnapshot;sendNotice?:SendPaymentNotice};
const rowQuery='SELECT * FROM "ManualReservationPaymentRequest"';
const routePath="/api/dashboard/properties/:id/manual-payment-requests";
export function createManualPaymentRouter(d:Dependencies){
 const router=Router(),db=d.prisma as unknown as DB;
 const canManage=()=>d.enabled()||(d.managementEnabled?.()??false);
 const canIssue=(propertyId:string)=>d.enabled()&&d.enabledForProperty(propertyId);
 async function property(req:Request,issue=false){
   const user=(req as any).user;const id=String(req.params.id??"");
   if(!(issue?canIssue(id):canManage()))throw Error("FEATURE_DISABLED");
   if(!user?.orgId||!manualPaymentHostEligible(user.role))throw Error("PROPERTY_NOT_AUTHORIZED");
   const p=await d.prisma.property.findFirst({where:{id,organizationId:user.orgId,status:"ACTIVE"},select:{
     id:true,name:true,organizationId:true,timezone:true,checkInTime:true,checkOutTime:true,
   }});
   if(!p)throw Error("PROPERTY_NOT_AUTHORIZED");return p;
 }
 async function listed(orgId:string,propertyId:string,requestId?:string,targetReservationId?:string) {
   return requestId
     ? d.prisma.$queryRawUnsafe<StoredRequest[]>(rowQuery+' WHERE "organizationId"=$1 AND "propertyId"=$2 AND "id"=$3',orgId,propertyId,requestId)
     : targetReservationId
       ? d.prisma.$queryRawUnsafe<StoredRequest[]>(rowQuery+' WHERE "organizationId"=$1 AND "propertyId"=$2 AND "targetReservationId"=$3 ORDER BY "createdAt" DESC LIMIT 100',orgId,propertyId,targetReservationId)
       : d.prisma.$queryRawUnsafe<StoredRequest[]>(rowQuery+' WHERE "organizationId"=$1 AND "propertyId"=$2 ORDER BY "createdAt" DESC LIMIT 100',orgId,propertyId);
 }
 async function view(r:StoredRequest){
   const q=r.quote as {checkInDateKey:string;checkOutDateKey:string};
   const reservation=(r.reservationId||r.targetReservationId)?await d.prisma.reservation.findFirst({where:{id:r.reservationId??r.targetReservationId!,propertyId:r.propertyId,property:{organizationId:r.organizationId}},select:{reservationNumber:true}}):null;
   return {id:r.id,propertyId:r.propertyId,clientRequestId:r.clientRequestId,state:r.state,
     checkIn:q.checkInDateKey,checkOut:q.checkOutDateKey,amountCents:r.amountCents,currency:r.currency,
     ...(r.targetReservationId?{kind:"DATE_CHANGE",targetReservationId:r.targetReservationId}:{}),
     ...(r.reviewReason==="PAYMENT_CONFIRMED_AFTER_ARRIVAL_CUTOFF"||r.reviewReason==="PAYMENT_LINK_WINDOW_UNAVAILABLE"?{reviewReason:r.reviewReason}:{}),
     cancelRequested:!!r.cancelRequestedAt,canCancel:["HOLD_STAGED","AWAITING_PAYMENT","PROCESSING"].includes(r.state),
     canEmail:canIssue(r.propertyId)&&!!d.sendNotice&&!r.cancelRequestedAt&&r.state==="AWAITING_PAYMENT"&&!!recipientForPaymentNotice(r),
     ...(reservation?.reservationNumber?{reservationNumber:reservation.reservationNumber}:{})};
 }
 async function link(r:StoredRequest){
   if(r.distributionRequired&&r.state==="HOLD_STAGED")await confirmManualHoldDistribution(d.prisma,r.organizationId,r.propertyId,r.id);
   const result=await getPaymentLink({db,ports:d.ports,stripe:d.stripe,requestId:r.id,organizationId:r.organizationId,
      live:d.live,appOrigin:d.appOrigin,now:d.now()});
   const current=(await listed(r.organizationId,r.propertyId,r.id))[0];
   if(!current)throw Error("REQUEST_NOT_FOUND");
   return {...result,request:await view(current)};
 }
 function fail(res:Response,error:unknown){
   const code=error instanceof ManualReservationDateChangeError||error instanceof InvalidManualDiscount?error.code:error instanceof Error?error.message:"UNEXPECTED";
   const statuses:Record<string,number>={FEATURE_DISABLED:404,PROPERTY_NOT_AUTHORIZED:404,REQUEST_NOT_FOUND:404,
     INVALID_PAYMENT_REQUEST:400,INVALID_MANUAL_DISCOUNT:400,DISCOUNT_EXCEEDS_ACCOMMODATION:400,MANUAL_DISCOUNT_SNAPSHOT_INVALID:409,INVALID_PROPERTY_STAY_DATE:400,INVALID_PROPERTY_CHECKIN_TIME:400,
     PRICE_CHANGED:409,IDEMPOTENCY_CONFLICT:409,DATES_UNAVAILABLE:409,STRIPE_CONNECT_NOT_READY:409,
     PAYMENT_LINK_NOT_ELIGIBLE:409,LINK_NOT_ELIGIBLE:409,PAYMENT_CONFIGURATION_CHANGED:409,PAYMENT_LINK_WINDOW_UNAVAILABLE:409,
     PAYMENT_TERMS_TOO_LONG:409,PAYMENT_LINK_NO_LONGER_OPEN:409,PAYMENT_CANCELLATION_REQUESTED:409,
     DATE_CHANGE_SCOPE_MISMATCH:409,ORIGINAL_RESERVATION_ACTIVATION_PENDING:409,ACTIVE_RESERVATION_MODIFICATION_EXISTS:409,
     MANUAL_RESERVATION_NOT_FOUND:404,MANUAL_RESERVATION_REQUIRED:409,MANUAL_RESERVATION_NOT_ACTIVE:409,
     MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED:409,FROZEN_CANCELLATION_POLICY_REQUIRED:409,
     RESERVATION_DATE_CHANGE_CONFLICT:409,INVALID_RESERVATION_DATES:400,RESERVATION_DATE_CHANGE_REQUIRES_FUTURE_STAY:409,ORG_ADMIN_REQUIRED:403};
   // No quote PII, raw provider errors, URLs or secrets in error response.
   return res.status(statuses[code]??503).json({ok:false,error:statuses[code]?code:"PAYMENT_REQUEST_NOT_CONFIRMED"});
 }
 router.get(routePath,d.auth,d.admin,async(req,res)=>{
   try{const p=await property(req);
     const target=typeof req.query.targetReservationId==="string"?req.query.targetReservationId:undefined;
     return res.json({items:await Promise.all((await listed(p.organizationId,p.id,undefined,target)).map(view))});}
   catch(e){return fail(res,e);}
 });
 router.post(routePath,d.auth,d.admin,async(req,res)=>{
   try{
     const p=await property(req,true),x=req.body??{},name=typeof x.guestName==="string"?x.guestName.trim():"";
     const email=typeof x.guestEmail==="string"?x.guestEmail.trim()||null:null;
     const phone=typeof x.guestPhone==="string"?x.guestPhone.trim()||null:null;
     const lang=resolveGuestLanguage(x.preferredLanguage);
     const manualDiscount=parseManualDiscount(x.manualDiscount);
     if(!name||name.length>150||email&&email.length>254||phone&&phone.length>40||
       typeof x.clientRequestId!=="string"||!/^[-a-zA-Z0-9_]{8,100}$/.test(x.clientRequestId)||
       !Number.isSafeInteger(x.expectedAmountCents)||x.expectedAmountCents<=0||
       !validDay(x.checkIn)||!validDay(x.checkOut)||x.checkOut<=x.checkIn)throw Error("INVALID_PAYMENT_REQUEST");
     const [prior]=await d.prisma.$queryRawUnsafe<StoredRequest[]>(rowQuery+
       ' WHERE "organizationId"=$1 AND "clientRequestId"=$2',p.organizationId,x.clientRequestId);
     if(prior){
       const q=prior.quote as Record<string,unknown>;
       if(prior.targetReservationId||prior.propertyId!==p.id||prior.amountCents!==x.expectedAmountCents||
         q.checkInDateKey!==x.checkIn||q.checkOutDateKey!==x.checkOut||q.guestName!==name||
         (q.guestEmail??null)!==email||(q.guestPhone??null)!==phone||q.preferredLanguage!==lang||!sameManualDiscount(readManualDiscountSnapshot(q.pricingBreakdown),manualDiscount))throw Error("IDEMPOTENCY_CONFLICT");
       return res.json(await link(prior));
     }
     const tz=p.timezone??"America/Puerto_Rico",checkIn=localDate(x.checkIn,p.checkInTime??"15:00",tz),
       checkOut=localDate(x.checkOut,p.checkOutTime??"11:00",tz);
     if(checkIn.getTime()-d.now().getTime()<30*60*1000+10000)throw Error("PAYMENT_LINK_WINDOW_UNAVAILABLE");
     // Exactly the manual quote endpoint's pricing basis; use server calculation,
     // never trust the client-supplied total (which is only its approval fence).
     const pricing=applyManualReservationDiscount(await d.calculate({propertyId:p.id,checkIn:new Date(x.checkIn+"T00:00:00.000Z"),checkOut:new Date(x.checkOut+"T00:00:00.000Z")}),manualDiscount);
     const amountCents=Math.round(Number(pricing.totalAmount)*100);
     if(!Number.isSafeInteger(amountCents)||amountCents<=0||String(pricing.currency).toLowerCase()!=="usd")throw Error("INVALID_PAYMENT_REQUEST");
     if(amountCents!==x.expectedAmountCents)throw Error("PRICE_CHANGED");
     const cancellation=await d.policy(p.id);
     const quote=JSON.parse(JSON.stringify({guestName:name,guestEmail:email,guestPhone:phone,preferredLanguage:lang,
       propertyLabel:p.name,checkInDateKey:x.checkIn,checkOutDateKey:x.checkOut,
       pricingBreakdown:{...pricing,source:"MANUAL_RESERVATION",pricingSource:"PIN_GO_PRICING_ENGINE",totalAmountCents:amountCents},
       cancellationPolicyId:cancellation.policyId??null,cancellationPolicySnapshot:cancellation,
       cancellationPolicyDisclosure:manualPaymentTerms(cancellation,lang==="es"?"es":"en",checkIn)}));
     const row=await startPaymentRequest(db,d.ports,{organizationId:p.organizationId,propertyId:p.id,clientRequestId:x.clientRequestId,
       checkIn,checkOut,currency:"usd",amountCents,quote});
     return res.json(await link(row));
   }catch(e){return fail(res,e);}
 });
 // The same hold/Checkout link service already handles exact connected-account
 // settlement and applies the date change once; never create a new booking.
 router.post(routePath+"/date-increase",d.auth,d.admin,async(req,res)=>{
   try{
     const p=await property(req,true),x=req.body??{},user=(req as any).user;
     if(typeof x.reservationId!=="string"||!x.reservationId||
       !validDay(x.checkInDate)||!validDay(x.checkOutDate)||x.checkOutDate<=x.checkInDate||
       typeof x.expectedReservationUpdatedAt!=="string"||!Number.isFinite(Date.parse(x.expectedReservationUpdatedAt))||
       typeof x.expectedProposedTotalAmount!=="number"||!Number.isSafeInteger(Math.round(x.expectedProposedTotalAmount*100))||x.expectedProposedTotalAmount<=0||
       typeof x.clientRequestId!=="string"||!/^[-a-zA-Z0-9_]{8,100}$/.test(x.clientRequestId))throw Error("INVALID_PAYMENT_REQUEST");
     const row=await startPaidManualDateIncreaseByHost({organizationId:p.organizationId,requestedByRole:String(user.role),
       expectedPropertyId:p.id,reservationId:x.reservationId,checkInDate:x.checkInDate,checkOutDate:x.checkOutDate,
       expectedReservationUpdatedAt:x.expectedReservationUpdatedAt,expectedProposedTotalAmount:x.expectedProposedTotalAmount,clientRequestId:x.clientRequestId},
       d.ports,{prisma:d.prisma,calculatePricing:d.calculate,now:d.now,reconcile:reconcileReservation,persistChannexIntent:persistChannexAriReservationIntent,checkAvailability:checkPropertyAvailability},{stripe:d.stripe,live:d.live});
     return res.json(await link(row));
   }catch(e){return fail(res,e);}
 });
 router.post(routePath+"/:requestId/link",d.auth,d.admin,async(req,res)=>{
   try{const p=await property(req,true);const [row]=await listed(p.organizationId,p.id,String(req.params.requestId));
      if(!row)throw Error("REQUEST_NOT_FOUND");return res.json(await link(row));
   }catch(e){return fail(res,e);}
 });
 router.post(routePath+"/:requestId/cancel",d.auth,d.admin,async(req,res)=>{
   try{const p=await property(req);const requestId=String(req.params.requestId);
     const result=await cancelPaymentLink({db,ports:d.ports,stripe:d.stripe,requestId,organizationId:p.organizationId,propertyId:p.id,live:d.live});
     const [current]=await listed(p.organizationId,p.id,requestId);
     if(!current)throw Error("REQUEST_NOT_FOUND");
     return res.json({kind:result.kind,request:await view(current)});
   }catch(e){return fail(res,e);}
 });
 router.post(routePath+"/:requestId/email",d.auth,d.admin,async(req,res)=>{
   try{const p=await property(req,true);if(!d.sendNotice)throw Error("PAYMENT_NOTICE_UNAVAILABLE");
     const result=await sendManualPaymentNotice({prisma:d.prisma,ports:d.ports,stripe:d.stripe,send:d.sendNotice,
       organizationId:p.organizationId,propertyId:p.id,requestId:String(req.params.requestId),live:d.live,appOrigin:d.appOrigin,now:d.now()});
     return res.status(result.status==="SENT"?200:409).json(result);
   }catch(e){return fail(res,e);}
 });
 return router;
}
