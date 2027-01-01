import { Prisma, type PrismaClient } from "@prisma/client";
import { fetchTwilioMessage } from "./guest-journey-canary-twilio-receipt-lookup.service";
import { DIRECT_PRECHECKIN_REASON, directPrecheckinScope, isScopedDirectPrecheckinReceiptAllowed } from "./guest-journey-direct-precheckin-scope";
import { recordMessageDeliveryOutcome } from "./guest-journey-communications-delivery-outcome.service";
import { persistAuditEntry } from "../apms/audit-persistence.service";

type Lookup = typeof fetchTwilioMessage;
const result=(action:string, providerReads=0)=>({action,providerReads,providerSends:0 as const});
const guardReason="COMMUNICATION_DIRECT_SMS_LOOKUP_CLAIM";
const clean=(v?:string)=>(v??"").trim();

// At most three authenticated GETs per original message, five minutes apart.
// The claim is persisted before the GET, so restarts and concurrent ticks
// cannot reset the read budget. This path has no message-dispatch dependency.
export async function recoverDirectPrecheckinSms(db:PrismaClient,intentId:string,now:Date,
  env:NodeJS.ProcessEnv=process.env,lookup:Lookup=fetchTwilioMessage){
  const scope=directPrecheckinScope(env,false);
  if (!scope || env.GUEST_JOURNEY_DIRECT_PRECHECKIN_SMS_LOOKUP_ENABLED!=="1")return result("OFF");
  const account=clean(env.TWILIO_ACCOUNT_SID),sender=clean(env.TWILIO_FROM_NUMBER);
  if(!/^AC[a-f0-9]{32}$/i.test(account)||!sender||!clean(env.TWILIO_API_KEY)||!clean(env.TWILIO_API_SECRET))return result("CONFIG_INVALID");
  const approved=await db.$transaction(async tx=>{
    const intent=await tx.guestJourneyCoordinationIntent.findFirst({where:{id:intentId,targetEngine:"COMMUNICATIONS",intentType:"REQUEST_COMMUNICATION",
      reasonCode:DIRECT_PRECHECKIN_REASON,status:"WAITING_FOR_EVIDENCE",leaseToken:null,leaseExpiresAt:null,claimedAt:null,
      reservation:{propertyId:scope.propertyId,property:{organizationId:scope.organizationId},source:"DIRECT_BOOKING",
      OR:[{externalProvider:"PIN_GO_DIRECT"},{externalProvider:null,externalId:null}]},
      AND:[{payload:{path:["communicationType"],equals:"PRECHECKIN"}},{payload:{path:["channel"],equals:"SMS"}}]},select:{id:true,reservationId:true,payload:true,claimCount:true}});
    if(!intent)return null;
    const payload=intent.payload as {messageLogId?:unknown}|null,id=typeof payload?.messageLogId==="string"?payload.messageLogId:"";
    if(!/^gjfirst_[a-f0-9]{64}$/.test(id))return null;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"DIRECT_SMS_LOOKUP:"+id},0))`;
    const m=await tx.messageLog.findFirst({where:{id,...scope,reservationId:intent.reservationId,communicationType:"PRECHECKIN",channel:"sms",
      provider:"twilio",providerAccountKey:account,status:{in:["E7_SENDING","SENT"]}},select:{id:true,to:true,providerMessageId:true,providerDeliveryStatus:true,createdAt:true}});
    if(!m?.providerMessageId||!/^SM[a-f0-9]{32}$/i.test(m.providerMessageId)||!/^\+[1-9]\d{7,14}$/.test(m.to)||
       ["DELIVERED","READ"].includes(m.providerDeliveryStatus??""))return null;
    const attempt=await tx.guestJourneyCoordinationIntentAttempt.findUnique({where:{intentId_attemptNumber:{intentId:intent.id,attemptNumber:intent.claimCount}},select:{outcome:true,completedAt:true,startedAt:true}});
    if(!attempt?.completedAt||attempt.outcome!=="WAITING_FOR_EVIDENCE"||+now-+attempt.completedAt<120000)return null;
    if(await tx.messageLog.count({where:{provider:"twilio",providerMessageId:m.providerMessageId}})!==1)return null;
    const evidence={provider:"twilio" as const,providerMessageId:m.providerMessageId,status:"DELIVERED" as const,eventAt:now,deliveredAt:now};
    if(!await isScopedDirectPrecheckinReceiptAllowed(tx as unknown as PrismaClient,env,"sms",m.id,m.to,evidence))return null;
    const prior=await tx.apmsAuditEntry.findMany({where:{...scope,reservationId:intent.reservationId,reason:guardReason,entityType:"RESERVATION",entityId:intent.reservationId,metadata:{path:["messageLogId"],equals:m.id}},
      orderBy:{createdAt:"desc"},take:3,select:{startedAt:true}});
    if(prior.length>=3||(prior[0]?.startedAt&&+now-+prior[0].startedAt<300000))return null;
    await persistAuditEntry(tx,{engine:"COMMUNICATIONS",entityType:"RESERVATION",entityId:intent.reservationId,
      decisionId:`direct-sms-lookup:${m.id}:${prior.length+1}`,eventType:"DECISION_APPLIED",status:"SUCCESS",severity:"INFO",
      reason:guardReason,summary:"Bounded provider GET reserved; no dispatch.",startedAt:now,completedAt:now,durationMs:0,
      metadata:{...scope,reservationId:intent.reservationId,messageLogId:m.id,intentId:intent.id,providerSends:0}});
    return {intent,m,attempt,providerMessageId:m.providerMessageId};
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
  if(!approved)return result("NOT_REQUIRED_OR_THROTTLED");
  const {intent,m,attempt,providerMessageId}=approved;
  let observed;
  try {observed=await lookup(account,providerMessageId,env)} catch {return result("PROVIDER_LOOKUP_UNAVAILABLE",1)}
  if(observed.sid!==providerMessageId||observed.accountSid!==account||observed.to!==m.to||observed.from!==sender||
      observed.status!=="delivered"||observed.errorCode!=null)return result("NOT_CONFIRMED",1);
  const seen=new Date();
  if(!(observed.dateUpdated instanceof Date)||!Number.isFinite(+observed.dateUpdated)||+observed.dateUpdated<Math.max(+attempt.startedAt,+m.createdAt)-1000||+observed.dateUpdated>+seen+30000)return result("PROVIDER_TIME_INVALID",1);
  const outcome={provider:"twilio" as const,providerMessageId,status:"DELIVERED" as const,eventAt:seen,deliveredAt:seen};
  return db.$transaction(async tx=>{
    const current=await tx.guestJourneyCoordinationIntent.findFirst({where:{id:intent.id,status:"WAITING_FOR_EVIDENCE",claimCount:intent.claimCount},select:{id:true}});
    if(!current||!await isScopedDirectPrecheckinReceiptAllowed(tx as unknown as PrismaClient,env,"sms",m.id,m.to,outcome)||
      await tx.messageLog.count({where:{provider:"twilio",providerMessageId}})!==1)return result("SCOPE_CHANGED",1);
    const applied=await recordMessageDeliveryOutcome(tx as unknown as PrismaClient,outcome,{messageLogId:m.id,accountKey:account,...scope});
    if(!applied.matched||applied.messageLogId!==m.id)throw Error("DIRECT_SMS_LOOKUP_SCOPE_LOST");
    if(!applied.applied)return result("ALREADY_CURRENT",1);
    await persistAuditEntry(tx,{engine:"COMMUNICATIONS",entityType:"RESERVATION",entityId:intent.reservationId,
      decisionId:`direct-sms-delivery:${m.id}:${intent.claimCount}`,eventType:"ACTION_COMPLETED",status:"SUCCESS",severity:"INFO",
      reason:"COMMUNICATION_DELIVERY_PROVIDER_LOOKUP_CONFIRMED",summary:"Twilio authenticated GET confirmed delivery; no resend or forged receipt.",
      startedAt:now,completedAt:seen,durationMs:Math.max(0,+seen-+now),
      metadata:{...scope,reservationId:intent.reservationId,messageLogId:m.id,intentId:intent.id,provider:"twilio",
        source:"TWILIO_MESSAGE_RESOURCE_GET",providerLastUpdatedAt:observed.dateUpdated!.toISOString(),observedAt:seen.toISOString(),providerReads:1,providerSends:0}});
    return result("DELIVERY_RECORDED",1);
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
}
