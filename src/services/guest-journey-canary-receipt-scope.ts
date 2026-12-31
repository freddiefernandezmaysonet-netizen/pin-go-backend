import type { PrismaClient } from "@prisma/client";
import type { ProviderDeliveryOutcome } from "./guest-journey-communications-delivery-outcome.service.js";
export const CANARY_EMAIL_TAG = "pingo_canary_message_id";
export type CanaryReceiptScope = {organizationId: string; propertyId: string; reservationId: string; messageLogId: string};
export const isCanaryMessageId = (value: unknown): value is string =>
  typeof value === "string" && /^gjfirst_[a-f0-9]{64}$/.test(value);
export function configuredCanaryScope(env: NodeJS.ProcessEnv, channel: "email"|"sms", scope?: CanaryReceiptScope, to?: string) {
  const flag = channel === "sms" ? env.GUEST_JOURNEY_CANARY_SMS_CALLBACK_ENABLED : env.GUEST_JOURNEY_CANARY_EMAIL_CALLBACK_ENABLED;
  const recipient = channel === "sms" ? env.GUEST_JOURNEY_CANARY_SMS : env.GUEST_JOURNEY_CANARY_EMAIL;
  return flag === "1" && env.GUEST_JOURNEY_CANARY_EXECUTE === "1" &&
    !!scope?.organizationId && scope.organizationId === env.GUEST_JOURNEY_CANARY_ORGANIZATION_ID &&
    !!scope.propertyId && scope.propertyId === env.GUEST_JOURNEY_CANARY_PROPERTY_ID &&
    !!scope.reservationId && scope.reservationId === env.GUEST_JOURNEY_CANARY_RESERVATION_ID &&
    isCanaryMessageId(scope.messageLogId) && !!to && to === recipient;
}
export function extractResendCanaryTag(event: unknown): {messageId: string|null; recipient: string|null; tagged: boolean} {
  const data = (event as {data?: unknown})?.data as {tags?: unknown;to?: unknown}|undefined;
  const tags = data?.tags;
  const tagged = !!tags && typeof tags === "object" && !Array.isArray(tags) &&
    Object.prototype.hasOwnProperty.call(tags, CANARY_EMAIL_TAG);
  const id = tagged ? (tags as Record<string,unknown>)[CANARY_EMAIL_TAG] : null;
  const to = data?.to;
  return {tagged,messageId:isCanaryMessageId(id)?id:null,recipient:Array.isArray(to)&&to.length===1&&typeof to[0]==="string"?to[0]:null};
}
// Only after signature verification on the dedicated or explicitly enabled shared route. Does not retain raw event data.
export async function isScopedCanaryReceiptAllowed(db: PrismaClient, env: NodeJS.ProcessEnv,
  channel: "email"|"sms", messageLogId: string, recipient: string, outcome: ProviderDeliveryOutcome) {
  const scope={organizationId:env.GUEST_JOURNEY_CANARY_ORGANIZATION_ID??"",propertyId:env.GUEST_JOURNEY_CANARY_PROPERTY_ID??"",
    reservationId:env.GUEST_JOURNEY_CANARY_RESERVATION_ID??"",messageLogId};
  if(!configuredCanaryScope(env,channel,scope,recipient)) return false;
  const provider=channel==="sms"?"twilio":"resend";
  const accountKey=channel==="sms"?env.TWILIO_ACCOUNT_SID:env.MESSAGE_DELIVERY_RESEND_ACCOUNT_KEY;
  if(outcome.provider!==provider||!accountKey?.trim()||!outcome.providerMessageId.trim())return false;
  const reservation=await db.reservation.findFirst({where:{id:scope.reservationId,propertyId:scope.propertyId,
    property:{organizationId:scope.organizationId,isTestProperty:true},
    ...(channel==="sms"?{guestPhone:recipient}:{guestEmail:recipient})},select:{id:true}});
  if(!reservation)return false;
  const message=await db.messageLog.findFirst({where:{id:messageLogId,organizationId:scope.organizationId,propertyId:scope.propertyId,
    reservationId:scope.reservationId,to:recipient,channel,provider,communicationType:"PRECHECKIN",status:{in:["E7_SENDING","SENT"]},
    AND:[{OR:[{providerMessageId:null},{providerMessageId:outcome.providerMessageId}]},
      {OR:[{providerAccountKey:null},{providerAccountKey:accountKey}]}]},select:{id:true}});
  if(!message)return false;
  const intent=await db.guestJourneyCoordinationIntent.findFirst({where:{reservationId:scope.reservationId,
    targetEngine:"COMMUNICATIONS",intentType:"REQUEST_COMMUNICATION",reasonCode:"PRECHECKIN_CANARY_FIRST_SEND",
    expectedOutcomeCode:"COMMUNICATION_DELIVERY_FINAL",status:{in:["CLAIMED","WAITING_FOR_EVIDENCE","SUCCEEDED"]},
    AND:[{payload:{path:["messageLogId"],equals:messageLogId}},{payload:{path:["communicationType"],equals:"PRECHECKIN"}},
      {payload:{path:["channel"],equals:channel.toUpperCase()}}]},select:{id:true}});
  return !!intent;
}
