import type { PrismaClient } from "@prisma/client";
import type { ProviderDeliveryOutcome } from "./guest-journey-communications-delivery-outcome.service.js";
import { isCanaryMessageId, type CanaryReceiptScope } from "./guest-journey-canary-receipt-scope.js";

export const DIRECT_PRECHECKIN_REASON = "PRECHECKIN_DIRECT_FIRST_SEND";
export const DIRECT_PRECHECKIN_EMAIL_TAG = "pingo_direct_precheckin_message_id";
export type DirectPrecheckinScope = { organizationId: string; propertyId: string };

export function directPrecheckinScope(env: NodeJS.ProcessEnv, requireExecution = true): DirectPrecheckinScope | null {
  if (env.GUEST_JOURNEY_DIRECT_PRECHECKIN_RECEIPTS_ENABLED !== "1" ||
      (requireExecution && env.GUEST_JOURNEY_DIRECT_PRECHECKIN_EXECUTE !== "1") ||
      env.GUEST_JOURNEY_CANARY_EXECUTE === "1" ||
      !["", "off"].includes((env.GUEST_JOURNEY_APMS_ACTIVATION_PROFILE??"").trim().toLowerCase()) ||
      env.GUEST_JOURNEY_CANARY_RESEND_TEST_MODE === "1" ||
      env.MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED !== "1") return null;
  const organizationId = env.GUEST_JOURNEY_DIRECT_PRECHECKIN_ORGANIZATION_ID?.trim();
  const propertyId = env.GUEST_JOURNEY_DIRECT_PRECHECKIN_PROPERTY_ID?.trim();
  return organizationId && propertyId ? { organizationId, propertyId } : null;
}

export function isNativeDirectPrecheckin(r: {source?: string | null; externalProvider?: string | null; externalId?: string | null}) {
  return r.source === "DIRECT_BOOKING" && (r.externalProvider ? r.externalProvider === "PIN_GO_DIRECT" : !r.externalId);
}

export function directPrecheckinOwnsReservation(scope: DirectPrecheckinScope | null,
  r: {propertyId?: string; property?: {organizationId?: string} | null; source?: string | null; externalProvider?: string | null; externalId?: string | null}) {
  return !!scope && r.propertyId === scope.propertyId && r.property?.organizationId === scope.organizationId && isNativeDirectPrecheckin(r);
}

export function configuredDirectPrecheckinScope(env: NodeJS.ProcessEnv, scope?: CanaryReceiptScope) {
  const configured = directPrecheckinScope(env);
  return !!configured && !!scope && scope.organizationId === configured.organizationId &&
    scope.propertyId === configured.propertyId && !!scope.reservationId && isCanaryMessageId(scope.messageLogId);
}

export function extractDirectPrecheckinTag(event: unknown) {
  const data = (event as {data?: unknown})?.data as {tags?: unknown; to?: unknown} | undefined;
  const tags = data?.tags;
  const tagged = !!tags && typeof tags === "object" && !Array.isArray(tags) && Object.prototype.hasOwnProperty.call(tags, DIRECT_PRECHECKIN_EMAIL_TAG);
  const id = tagged ? (tags as Record<string, unknown>)[DIRECT_PRECHECKIN_EMAIL_TAG] : null;
  return {tagged, messageId: isCanaryMessageId(id) ? id : null,
    recipient: Array.isArray(data?.to) && data.to.length === 1 && typeof data.to[0] === "string" ? data.to[0] : null};
}

// Call only after verifying the provider signature. The identity is the persisted
// outbox and exact owner intent, not the guest's current mutable contact.
export async function isScopedDirectPrecheckinReceiptAllowed(db: PrismaClient, env: NodeJS.ProcessEnv,
  channel: "email" | "sms", messageLogId: string, recipient: string, outcome: ProviderDeliveryOutcome) {
  const scope = directPrecheckinScope(env, false);
  const provider = channel === "email" ? "resend" : "twilio";
  const key = channel === "email" ? env.MESSAGE_DELIVERY_RESEND_ACCOUNT_KEY : env.TWILIO_ACCOUNT_SID;
  if (!scope || !isCanaryMessageId(messageLogId) || !recipient || !key?.trim() ||
      outcome.provider !== provider || !outcome.providerMessageId.trim()) return false;
  const m = await db.messageLog.findFirst({where: {id: messageLogId, ...scope, channel, provider,
    communicationType:"PRECHECKIN", to:recipient, status:{in:["E7_SENDING","SENT"]},
    AND:[{OR:[{providerMessageId:null},{providerMessageId:outcome.providerMessageId}]},
      {OR:[{providerAccountKey:null},{providerAccountKey:key}]}]},select:{reservationId:true}});
  if (!m?.reservationId) return false;
  const reservation = await db.reservation.findFirst({where:{id:m.reservationId,propertyId:scope.propertyId,
    property:{organizationId:scope.organizationId},source:"DIRECT_BOOKING",
    OR:[{externalProvider:"PIN_GO_DIRECT"},{externalProvider:null,externalId:null}],
    messageDispatchLogs:{some:{type:"PRECHECKIN",channel,status:"E7_OWNED"}}},select:{id:true}});
  if (!reservation) return false;
  return !!await db.guestJourneyCoordinationIntent.findFirst({where:{
    reservationId:m.reservationId,targetEngine:"COMMUNICATIONS",intentType:"REQUEST_COMMUNICATION",
    reasonCode:DIRECT_PRECHECKIN_REASON,expectedOutcomeCode:"COMMUNICATION_DELIVERY_FINAL",
    status:{in:["CLAIMED","WAITING_FOR_EVIDENCE","SUCCEEDED"]},
    AND:[{payload:{path:["messageLogId"],equals:messageLogId}},
      {payload:{path:["communicationType"],equals:"PRECHECKIN"}},
      {payload:{path:["channel"],equals:channel.toUpperCase()}}]},select:{id:true}});
}
