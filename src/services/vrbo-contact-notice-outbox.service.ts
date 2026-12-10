import { createHash } from "node:crypto";
import type { MessageLog, PrismaClient } from "@prisma/client";
import { buildGuestContactRecoveryHostNotice, sendGuestContactRecoveryPayload } from "../lib/mailer";
import { vrboContactNoticeMode } from "./vrbo-contact-notice-rollout";
import { resolveVrboNoticeRecipients } from "./vrbo-contact-notice-settings.service";

const TYPE = "CHANNEX_GUEST_CONTACT_RECOVERY_REQUIRED";
const ACTIVE = ["VRBO_OUTBOX_PENDING", "VRBO_OUTBOX_SENDING", "VRBO_OUTBOX_RETRY"];
const MAX_ATTEMPTS = 4;
const REPLAY_WINDOW_MS = 23 * 60 * 60_000;
const LEASE_MS = 90_000;
const TIMEOUT_MS = 20_000;
const clean = (value: unknown) => String(value ?? "").trim().toLowerCase();
type Scope = { reservationId: string; propertyId: string; organizationId: string };
type Payload = ReturnType<typeof buildGuestContactRecoveryHostNotice>;
type Intent = {
  kind: "PIN_GO_EMAIL_DELIVERY"; type: typeof TYPE; subject: string;
  version: "VRBO_PILOT_V1"; recipientId: string; payload: Payload; nextAttemptAt: number;
};

function intentId(scope: Scope, to: string) {
  const fields = [scope.organizationId, scope.propertyId, scope.reservationId, to];
  return "vrbo-contact-notice-" + createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export async function enqueueVrboPilotContactNotice(prisma: PrismaClient, scope: Scope,
  recipientId: string, payload: Payload) {
  const { to, from, subject } = payload;
  // Before this outbox, the provider may have accepted an email even for a FAILED row.
  // Without the original payload, don't replay or create a replacement.
  const previous = await prisma.messageLog.findFirst({ where: {
    ...scope, communicationType: TYPE, channel: "email", to,
  }, select: { id: true } });
  if (previous) return false;
  const id = intentId(scope, to);
  const intent: Intent = { kind: "PIN_GO_EMAIL_DELIVERY", type: TYPE, subject,
    version: "VRBO_PILOT_V1", recipientId, payload, nextAttemptAt: 0 };
  let row: MessageLog;
  try {
    row = await prisma.messageLog.create({ data: { ...scope, id, to, from,
      channel: "email", provider: "resend", communicationType: TYPE,
      body: JSON.stringify(intent), status: "VRBO_OUTBOX_PENDING" } });
  } catch (error) {
    if ((error as { code?: string })?.code === "P2002") return false;
    throw error;
  }
  return (await deliverVrboPilotContactNotice(prisma, row)) === "SENT";
}

async function eligible(prisma: PrismaClient, scope: Scope, intent: Intent) {
  const reservation = await prisma.reservation.findFirst({ where: {
    id: scope.reservationId, propertyId: scope.propertyId, externalProvider: "CHANNEX",
    property: { organizationId: scope.organizationId },
  }, select: { source: true, externalId: true, createdAt: true, propertyId: true,
    status: true, checkOut: true, guestEmail: true, guestPhone: true } });
  if (!reservation || reservation.status === "CANCELLED" || reservation.checkOut <= new Date() ||
      vrboContactNoticeMode(reservation) !== "PILOT" ||
      (clean(reservation.guestEmail) && clean(reservation.guestPhone))) return false;
  const issue = await prisma.operationalIssue.findUnique({
    where: { operationalKey: `GUEST_CONTACT_RECOVERY:${scope.reservationId}` },
    select: { workflowState: true },
  });
  if (issue?.workflowState !== "ACTION_REQUIRED") return false;
  const recipients = await resolveVrboNoticeRecipients(prisma, scope.organizationId);
  return recipients.some(user => user.id === intent.recipientId && clean(user.email) === intent.payload.to);
}

export async function deliverVrboPilotContactNotice(prisma: PrismaClient, row: MessageLog) {
  const now = Date.now();
  if (!ACTIVE.includes(row.status ?? "")) return "NOT_PENDING";
  const where = { id: row.id, status: row.status, retryCount: row.retryCount };
  const unresolved = (reason: string) => prisma.messageLog.updateMany({ where,
    data: { status: "VRBO_OUTBOX_UNCONFIRMED", error: reason } });
  const { reservationId, propertyId, organizationId } = row;
  const scope = { reservationId, propertyId, organizationId };
  let intent: Intent;
  try {
    intent = JSON.parse(row.body) as Intent;
    if (!reservationId || !propertyId || !organizationId ||
        row.id !== intentId({ reservationId, propertyId, organizationId }, row.to) ||
        row.channel !== "email" || row.provider !== "resend" || row.communicationType !== TYPE ||
        intent.version !== "VRBO_PILOT_V1" || intent.kind !== "PIN_GO_EMAIL_DELIVERY" ||
        intent.type !== TYPE || !intent.recipientId || !Number.isFinite(intent.nextAttemptAt) ||
        intent.payload?.to !== row.to || intent.payload?.from !== row.from ||
        intent.payload?.subject !== intent.subject || typeof intent.payload?.html !== "string") throw Error();
  } catch {
    await unresolved("VRBO_NOTICE_PAYLOAD_INVALID");
    return "UNCONFIRMED";
  }
  if (intent.nextAttemptAt > now) return "NOT_DUE";
  const deadline = row.createdAt.getTime() + REPLAY_WINDOW_MS;
  if (row.retryCount >= MAX_ATTEMPTS || now + TIMEOUT_MS >= deadline) {
    await unresolved("VRBO_NOTICE_RETRY_WINDOW_OR_BUDGET_EXHAUSTED");
    return "UNCONFIRMED";
  }
  const body = JSON.stringify({ ...intent, nextAttemptAt: now + LEASE_MS });
  const claimed = await prisma.messageLog.updateMany({ where,
    data: { status: "VRBO_OUTBOX_SENDING", body, retryCount: { increment: 1 } } });
  if (!claimed.count) return "CLAIM_LOST";
  const owned = { id: row.id, status: "VRBO_OUTBOX_SENDING", retryCount: row.retryCount + 1 };
  const update = (data: Parameters<PrismaClient["messageLog"]["updateMany"]>[0]["data"]) =>
    prisma.messageLog.updateMany({ where: owned, data });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let providerMessageId: string;
  try {
    // Recheck the pilot, tenant, current issue and same named recipient after claiming.
    if (!await eligible(prisma, scope as Scope, intent) ||
        Date.now() + TIMEOUT_MS >= deadline || Date.now() >= now + LEASE_MS - TIMEOUT_MS) {
      await update({ status: "VRBO_OUTBOX_UNCONFIRMED", error: "VRBO_NOTICE_NO_LONGER_ELIGIBLE_OR_EXPIRED" });
      return "UNCONFIRMED";
    }
    const provider = await Promise.race([
      sendGuestContactRecoveryPayload(intent.payload, row.id),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error("VRBO_NOTICE_TIMEOUT")), TIMEOUT_MS); }),
    ]);
    providerMessageId = provider.id;
  } catch (error) {
    const { statusCode, providerCode } = (error ?? {}) as { statusCode?: number; providerCode?: string };
    const retryable = providerCode !== "invalid_idempotent_request" &&
      (!statusCode || statusCode >= 500 || statusCode === 408 || statusCode === 429 ||
      (statusCode === 409 && providerCode === "concurrent_idempotent_requests"));
    const retry = retryable && row.retryCount + 1 < MAX_ATTEMPTS;
    await update({ status: retry ? "VRBO_OUTBOX_RETRY" : "VRBO_OUTBOX_UNCONFIRMED",
      error: retry ? "VRBO_NOTICE_AWAITING_PROVIDER_ACK" : "VRBO_NOTICE_PROVIDER_ACK_UNCONFIRMED",
      body: JSON.stringify({ ...intent, nextAttemptAt: Date.now() + [60_000, 300_000, 900_000][Math.min(row.retryCount, 2)]! }),
    });
    return retry ? "RETRY" : "UNCONFIRMED";
  } finally { if (timer) clearTimeout(timer); }
  // If persistence fails, the next worker retries the exact payload after the lease.
  const saved = await update({ status: "SENT", providerMessageId, error: null });
  return saved.count ? "SENT" : "CLAIM_LOST";
}

let cursor: string | undefined;
export async function retryVrboPilotContactNotices(prisma: PrismaClient, batchSize: number) {
  const rows = await prisma.messageLog.findMany({ where: {
    channel: "email", provider: "resend", communicationType: TYPE, status: { in: ACTIVE },
    ...(cursor ? { id: { gt: cursor } } : {}),
  }, orderBy: { id: "asc" }, take: batchSize });
  cursor = rows.length === batchSize ? rows.at(-1)?.id : undefined;
  for (const row of rows) {
    try { await deliverVrboPilotContactNotice(prisma, row); }
    catch { console.error("[VRBO_CONTACT_NOTICE] durable notice retained", { messageId: row.id }); }
  }
}
