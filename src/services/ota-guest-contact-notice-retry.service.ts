import type { PrismaClient } from "@prisma/client";
import { sendGuestContactRecoveryHostNotice } from "../lib/mailer";
import { otherOtaGuestContactNoticeRecipientWhere } from "./ota-guest-contact-notice-recipients";
import { isVrboContactSource, resolveVrboNoticeRecipients, vrboRecipientPolicyEnabled } from "./vrbo-contact-notice-settings.service";
import { vrboContactNoticeMode } from "./vrbo-contact-notice-rollout";
import { retryVrboPilotContactNotices } from "./vrbo-contact-notice-outbox.service";

const TYPE = "CHANNEX_GUEST_CONTACT_RECOVERY_REQUIRED";
const clean = (value: unknown) => String(value ?? "").trim();

/** Retry the original host notice, using current tenant/contact data and the
 * same provider idempotency key as ingestion. Never send a guest message. */
export async function retryGuestContactHostNotices(
  prisma: PrismaClient,
  options: { maxRetries: number; batchSize: number },
  send: typeof sendGuestContactRecoveryHostNotice = sendGuestContactRecoveryHostNotice,
) {
  // Keep the existing worker entry point and its frozen transport code intact.
  // Separate queries and failure paths prevent either lane from starving the other.
  const pilot = retryVrboPilotContactNotices(prisma, Math.min(options.batchSize, 2)).catch(() => {
    console.error("[VRBO_CONTACT_NOTICE] pilot outbox tick failed");
  });
  try {
    return await retryLegacyGuestContactHostNotices(prisma, options, send);
  } finally {
    await pilot;
  }
}

async function retryLegacyGuestContactHostNotices(
  prisma: PrismaClient,
  options: { maxRetries: number; batchSize: number },
  send: typeof sendGuestContactRecoveryHostNotice,
) {
  const messages = await prisma.messageLog.findMany({
    where: {
      channel: "email", provider: "resend", status: "FAILED",
      communicationType: TYPE, retryCount: { lt: options.maxRetries },
    },
    orderBy: { createdAt: "asc" }, take: options.batchSize,
  });
  const result = { sent: 0, failed: 0, skipped: 0 };
  for (const message of messages) {
    const skip = async (reason: string) => {
      await prisma.messageLog.update({
        where: { id: message.id }, data: { status: "SKIPPED", error: reason },
      });
      result.skipped += 1;
    };
    try {
      if (!message.reservationId || !message.propertyId || !message.organizationId) {
        await skip("CONTACT_NOTICE_TENANT_SCOPE_MISSING");
        continue;
      }
      const reservation = await prisma.reservation.findFirst({
        where: {
          id: message.reservationId, propertyId: message.propertyId,
          externalProvider: "CHANNEX",
          property: { organizationId: message.organizationId },
        },
        select: {
          id: true, reservationNumber: true, source: true, status: true, checkOut: true,
          guestEmail: true, guestPhone: true, createdAt: true, propertyId: true, externalId: true,
          property: { select: { name: true } },
        },
      });
      if (!reservation || reservation.status === "CANCELLED" || reservation.checkOut <= new Date()) {
        await skip("CONTACT_NOTICE_RESERVATION_NO_LONGER_ELIGIBLE");
        continue;
      }
      const missingFields = [
        ...(!clean(reservation.guestEmail) ? ["EMAIL"] : []),
        ...(!clean(reservation.guestPhone) ? ["PHONE"] : []),
      ];
      const issue = await prisma.operationalIssue.findUnique({
        where: { operationalKey: `GUEST_CONTACT_RECOVERY:${reservation.id}` },
        select: { workflowState: true },
      });
      if (!missingFields.length || issue?.workflowState !== "ACTION_REQUIRED") {
        await skip("CONTACT_NOTICE_NO_LONGER_REQUIRED");
        continue;
      }
      // Only active organization administrators may receive this notice.
      const mode = vrboContactNoticeMode(reservation);
      if (mode === "PANEL_ONLY") {
        await skip("VRBO_PILOT_PANEL_ONLY");
        continue;
      }
      if (mode === "HISTORICAL_PILOT") {
        await skip("VRBO_PILOT_BEFORE_ACTIVATION");
        continue;
      }
      if (mode === "PILOT") {
        await skip("VRBO_NOTICE_ORIGINAL_PAYLOAD_UNAVAILABLE");
        continue;
      }
      const recipients = vrboRecipientPolicyEnabled() && isVrboContactSource(reservation.source)
        ? await resolveVrboNoticeRecipients(prisma, message.organizationId) : await prisma.dashboardUser.findMany({
        where: otherOtaGuestContactNoticeRecipientWhere(message.organizationId),
        select: { email: true, fullName: true },
      });
      const to = clean(message.to).toLowerCase();
      const recipient = recipients.find((user) => clean(user.email).toLowerCase() === to);
      if (!recipient) {
        await skip("CONTACT_NOTICE_RECIPIENT_NO_LONGER_ELIGIBLE");
        continue;
      }
      const alreadySent = await prisma.messageLog.findFirst({
        where: {
          reservationId: reservation.id, organizationId: message.organizationId,
          communicationType: TYPE, channel: "email", to, status: "SENT",
        },
        select: { id: true },
      });
      if (alreadySent) {
        await skip("CONTACT_NOTICE_ALREADY_SENT");
        continue;
      }
      const base = clean(process.env.APP_URL || "http://localhost:3000").replace(/\/+$/, "");
      const sent = await send({
        to, hostName: recipient.fullName,
        reservationNumber: reservation.reservationNumber ?? reservation.id,
        propertyName: reservation.property.name,
        sourceName: clean(reservation.source) || "OTA", missingFields,
        reservationDetailUrl: `${base}/reservations/${encodeURIComponent(reservation.id)}`,
        idempotencyKey: `guest-contact-recovery:${reservation.id}:${to}`,
      });
      const providerMessageId = (sent as any)?.data?.id;
      if (!providerMessageId) throw new Error("CONTACT_NOTICE_PROVIDER_ACCEPTANCE_MISSING");
      await prisma.messageLog.update({
        where: { id: message.id },
        data: {
          status: "SENT", providerMessageId, error: null,
          retryCount: { increment: 1 }, providerDeliveryStatus: null,
          providerStatusUpdatedAt: null, providerErrorCode: null,
          providerErrorMessage: null, deliveredAt: null,
        },
      });
      result.sent += 1;
    } catch (error) {
      await prisma.messageLog.update({
        where: { id: message.id },
        data: {
          status: "FAILED", retryCount: { increment: 1 },
          error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        },
      });
      result.failed += 1;
    }
  }
  return result;
}
