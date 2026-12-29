import { Prisma, type PrismaClient } from "@prisma/client";
import { persistAuditEntry } from "../apms/audit-persistence.service.js";
import { isScopedCanaryReceiptAllowed } from "./guest-journey-canary-receipt-scope.js";
import { recordMessageDeliveryOutcome } from "./guest-journey-communications-delivery-outcome.service.js";

/** GET only, and only after the persisted, scoped message and intent have been
 * verified. Provider observations are not fabricated webhook receipts. */
type ObservedMessage = {
  sid: string; accountSid: string; to: string; from: string;
  status: string; errorCode?: number | null; dateUpdated: Date | null;
};
type Lookup = (accountSid: string, sid: string, env: NodeJS.ProcessEnv) => Promise<ObservedMessage>;
type Scope = {organizationId: string; propertyId: string; reservationId: string};
type LookupResult = { action: string; providerReads: number; providerSends: 0 };

const clean = (v?: string) => (v ?? "").trim();
const graceMs = 120_000;
const intervalMs = 300_000;
const maxReads = 3;

export async function fetchTwilioMessage(accountSid: string, sid: string, env: NodeJS.ProcessEnv,
  fetcher: typeof fetch = globalThis.fetch): Promise<ObservedMessage> {
  const key=clean(env.TWILIO_API_KEY), secret=clean(env.TWILIO_API_SECRET);
  if (!/^AC[0-9a-f]{32}$/i.test(accountSid) || !/^SM[0-9a-f]{32}$/i.test(sid) ||
      accountSid !== clean(env.TWILIO_ACCOUNT_SID) || !key || !secret) throw Error("SMS_LOOKUP_IDENTITY_INVALID");
  const response = await fetcher(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages/${sid}.json`, {
    method: "GET", redirect: "error", signal: AbortSignal.timeout(5000),
    headers: {Authorization: "Basic "+Buffer.from(key+":"+secret).toString("base64"), Accept: "application/json"},
  });
  if (!response.ok) throw Error("SMS_LOOKUP_PROVIDER_HTTP_ERROR");
  const raw = await response.json() as Record<string,unknown>;
  if (!raw || !["sid","account_sid","to","from","status"].every(k => typeof raw[k] === "string") ||
      !(raw.error_code === null || typeof raw.error_code === "number")) throw Error("SMS_LOOKUP_PROVIDER_RESPONSE_INVALID");
  return {sid:raw.sid as string,accountSid:raw.account_sid as string,to:raw.to as string,from:raw.from as string,
    status:raw.status as string,errorCode:raw.error_code as number|null,
    dateUpdated:typeof raw.date_updated === "string" ? new Date(raw.date_updated) : null};
}

function result(action: string, providerReads = 0): LookupResult {
  return {action, providerReads, providerSends: 0};
}

export function makeScopedTwilioReceiptLookup(lookup: Lookup = fetchTwilioMessage) {
  // A single explicitly scoped test reservation, bounded to three GETs per
  // worker lifetime and no faster than once every five minutes. No send port.
  let throttle: {messageLogId: string; reads: number; lastReadAt: number} | null = null;
  return async function recoverScopedTwilioReceipt(db: PrismaClient, env: NodeJS.ProcessEnv, now: Date): Promise<LookupResult> {
    if (env.GUEST_JOURNEY_CANARY_SMS_LOOKUP_ENABLED !== "1" ||
        env.GUEST_JOURNEY_CANARY_EXECUTE !== "1" ||
        env.GUEST_JOURNEY_CANARY_SMS_CALLBACK_ENABLED !== "1" ||
        env.MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED !== "1") return result("OFF");
    const scope: Scope = {organizationId: clean(env.GUEST_JOURNEY_CANARY_ORGANIZATION_ID),
      propertyId: clean(env.GUEST_JOURNEY_CANARY_PROPERTY_ID), reservationId: clean(env.GUEST_JOURNEY_CANARY_RESERVATION_ID)};
    const recipient = clean(env.GUEST_JOURNEY_CANARY_SMS), accountKey = clean(env.TWILIO_ACCOUNT_SID),
      sender = clean(env.TWILIO_FROM_NUMBER);
    if (!Object.values(scope).every(Boolean) || !/^\+[1-9]\d{7,14}$/.test(recipient) ||
        !/^AC[0-9a-f]{32}$/i.test(accountKey) || !sender || !clean(env.TWILIO_API_KEY) ||
        !clean(env.TWILIO_API_SECRET) || !Number.isFinite(now.getTime())) return result("CONFIG_INVALID");
    const intents = await db.guestJourneyCoordinationIntent.findMany({where: {
      reservationId: scope.reservationId, targetEngine: "COMMUNICATIONS",
      intentType: "REQUEST_COMMUNICATION", reasonCode: "PRECHECKIN_CANARY_FIRST_SEND",
      expectedOutcomeCode: "COMMUNICATION_DELIVERY_FINAL", status: "WAITING_FOR_EVIDENCE",
      leaseToken: null, leaseExpiresAt: null, claimedAt: null,
      AND: [{payload: {path: ["communicationType"], equals: "PRECHECKIN"}},
        {payload: {path: ["channel"], equals: "SMS"}}],
      reservation: {propertyId: scope.propertyId, status: "ACTIVE", cancelledAt: null, guestPhone: recipient,
        property: {organizationId: scope.organizationId, isTestProperty: true}},
    }, take: 2, select: {id: true, payload: true, claimCount: true}});
    if (intents.length !== 1) return result("NO_UNIQUE_WAITING_INTENT");
    const intent = intents[0], payload = intent.payload as {messageLogId?: unknown}|null;
    const messageLogId = typeof payload?.messageLogId === "string" ? payload.messageLogId : "";
    const m = await db.messageLog.findFirst({where: {id: messageLogId, ...scope, channel: "sms",
      provider: "twilio", providerAccountKey: accountKey, to: recipient, communicationType: "PRECHECKIN",
      status: {in: ["E7_SENDING", "SENT"]}}, select: {
      id: true, providerMessageId: true, providerDeliveryStatus: true, createdAt: true,
    }});
    if (!m?.providerMessageId || !/^SM[0-9a-f]{32}$/i.test(m.providerMessageId) ||
        ["DELIVERED", "READ"].includes(m.providerDeliveryStatus ?? "")) return result("NO_LOOKUP_REQUIRED");
    const attempt = await db.guestJourneyCoordinationIntentAttempt.findUnique({where: {
      intentId_attemptNumber: {intentId: intent.id, attemptNumber: intent.claimCount}},
      select: {outcome: true, completedAt: true, startedAt: true, targetEngine: true, intentType: true}});
    if (!attempt || attempt.outcome !== "WAITING_FOR_EVIDENCE" || !attempt.completedAt ||
        attempt.targetEngine !== "COMMUNICATIONS" || attempt.intentType !== "REQUEST_COMMUNICATION" ||
        now.getTime() - attempt.completedAt.getTime() < graceMs) return result("GRACE_OR_ATTEMPT");
    const count = await db.messageLog.count({where: {provider: "twilio", providerMessageId: m.providerMessageId}});
    if (count !== 1) return result("CORRELATION_AMBIGUOUS");
    if (throttle?.messageLogId === m.id && (throttle.reads >= maxReads ||
        now.getTime() - throttle.lastReadAt < intervalMs)) return result("LOOKUP_LIMIT");
    throttle = {messageLogId: m.id, reads: throttle?.messageLogId === m.id ? throttle.reads + 1 : 1,
      lastReadAt: now.getTime()};
    let observed: ObservedMessage;
    try { observed = await lookup(accountKey, m.providerMessageId, env); }
    catch { return result("PROVIDER_LOOKUP_UNAVAILABLE", 1); }
    if (observed.sid !== m.providerMessageId || observed.accountSid !== accountKey ||
        observed.to !== recipient || observed.from !== sender) return result("PROVIDER_CORRELATION_MISMATCH", 1);
    // Only terminal success closes this intent. Other outcomes do not authorize
    // a retry, and the canonical MessageLog/dispatch remains unchanged.
    if (observed.status !== "delivered" || observed.errorCode != null) return result("NOT_DELIVERED", 1);
    const observedAt = new Date();
    if (!(observed.dateUpdated instanceof Date) || !Number.isFinite(observed.dateUpdated.getTime()) ||
        observed.dateUpdated.getTime() < Math.max(attempt.startedAt.getTime(),m.createdAt.getTime()) - 1000 ||
        observed.dateUpdated.getTime() > observedAt.getTime() + 30_000) return result("PROVIDER_TIME_INVALID", 1);
    const outcome = {provider:"twilio" as const, providerMessageId:m.providerMessageId,
      status:"DELIVERED" as const, eventAt: observedAt, deliveredAt: observedAt};
    // The timestamp in MessageLog is the time delivery was confirmed by
    // authenticated observation, not a claim of exact physical handset receipt.
    // Preserve the provider's own last-update time in the immutable audit.
    return db.$transaction(async tx => {
      const client = tx as unknown as PrismaClient;
      const stillWaiting = await tx.guestJourneyCoordinationIntent.findFirst({where: {
        id:intent.id, reservationId:scope.reservationId, status:"WAITING_FOR_EVIDENCE",
        claimCount:intent.claimCount, leaseToken:null, leaseExpiresAt:null, claimedAt:null},select:{id:true}});
      if (!stillWaiting || !await isScopedCanaryReceiptAllowed(client, env, "sms", m.id, recipient, outcome))
        return result("SCOPE_CHANGED", 1);
      const current = await tx.messageLog.findFirst({where: {id:m.id, ...scope, provider:"twilio",
        providerMessageId:m.providerMessageId, providerAccountKey:accountKey,to:recipient,channel:"sms",
        communicationType:"PRECHECKIN"},select:{providerDeliveryStatus:true}});
      if (!current || ["DELIVERED","READ"].includes(current.providerDeliveryStatus ?? "")) return result("ALREADY_CONFIRMED", 1);
      if (await tx.messageLog.count({where:{provider:"twilio",providerMessageId:m.providerMessageId}}) !== 1)
        return result("CORRELATION_AMBIGUOUS", 1);
      const apply = await recordMessageDeliveryOutcome(client, outcome, {
        messageLogId:m.id, accountKey, organizationId:scope.organizationId,propertyId:scope.propertyId});
      if (!apply.matched || apply.messageLogId !== m.id) throw Error("SMS_CANARY_LOOKUP_SCOPE_LOST");
      if (!apply.applied) return result("ALREADY_CONFIRMED", 1);
      await persistAuditEntry(tx,{
        engine:"COMMUNICATIONS", entityType:"RESERVATION",entityId:scope.reservationId,
        decisionId:`guest-journey:communications:${intent.id}:${intent.claimCount}:twilio-status-observed`,
        eventType:"ACTION_COMPLETED",status:"SUCCESS",severity:"INFO",
        summary:"Twilio delivery confirmed by authenticated Message resource GET; no resend and no webhook receipt fabricated.",
        reason:"COMMUNICATION_DELIVERY_PROVIDER_LOOKUP_CONFIRMED",
        startedAt:now,completedAt:observedAt,durationMs:Math.max(0,observedAt.getTime()-now.getTime()),
        metadata:{...scope, messageLogId:m.id,intentId:intent.id,provider:"twilio",
          source:"TWILIO_MESSAGE_RESOURCE_GET",providerStatus:"DELIVERED",
          providerLastUpdatedAt:observed.dateUpdated!.toISOString(),observedAt:observedAt.toISOString(),
          timestampBasis:"PROVIDER_STATUS_OBSERVED_AT",providerReads:1,providerSends:0},
      });
      return result("DELIVERY_RECORDED",1);
    },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
  };
}
export const recoverScopedTwilioReceipt = makeScopedTwilioReceiptLookup();
