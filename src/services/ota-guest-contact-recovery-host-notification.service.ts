import { PrismaClient } from "@prisma/client";
import { sendGuestContactRecoveryHostNotice } from "../lib/mailer";
import { sendLoggedEmail } from "./email-delivery.service";
import { otherOtaGuestContactNoticeRecipientWhere } from "./ota-guest-contact-notice-recipients";
import { vrboContactNoticeRecipients } from "./vrbo-contact-notice-settings.service";
import { vrboContactNoticeMode } from "./vrbo-contact-notice-rollout";

const TYPE = "CHANNEX_GUEST_CONTACT_RECOVERY_REQUIRED" as const;

function clean(value: unknown) {
  return String(value ?? "").trim();
}

function appUrl() {
  return clean(process.env.APP_URL || "http://localhost:3000").replace(/\/+$/, "");
}

export async function notifyHostGuestContactRecoveryRequired(
  prisma: PrismaClient,
  input: { reservationId: string; missingFields: string[] },
  dispatch: typeof sendLoggedEmail = sendLoggedEmail
) {
  const reservation = await prisma.reservation.findUnique({
    where: { id: input.reservationId },
    select: {
      id: true,
      reservationNumber: true,
      source: true,
      externalProvider: true,
      guestEmail: true,
      guestPhone: true,
      propertyId: true,
      createdAt: true,
      externalId: true,
      property: { select: { name: true, organizationId: true } },
    },
  });

  if (!reservation || String(reservation.externalProvider ?? "").toUpperCase() !== "CHANNEX") {
    return { sent: 0, skipped: true, reason: "NOT_CHANNEX" } as const;
  }
  const issue = await prisma.operationalIssue.findUnique({
    where: { operationalKey: `GUEST_CONTACT_RECOVERY:${input.reservationId}` },
    select: { workflowState: true },
  });
  if (issue?.workflowState !== "ACTION_REQUIRED") {
    return { sent: 0, skipped: true, reason: "NOT_ACTION_REQUIRED" } as const;
  }

  const organizationId = reservation.property.organizationId;
  const mode = vrboContactNoticeMode(reservation);
  if (mode === "PANEL_ONLY") {
    return { sent: 0, skipped: true, reason: "VRBO_PILOT_PANEL_ONLY" } as const;
  }
  if (mode === "HISTORICAL_PILOT") {
    return { sent: 0, skipped: true, reason: "VRBO_PILOT_BEFORE_ACTIVATION" } as const;
  }
  const recipients = mode === "PILOT"
    ? await vrboContactNoticeRecipients(prisma, organizationId).catch(() => null)
    : await prisma.dashboardUser.findMany({
        where: otherOtaGuestContactNoticeRecipientWhere(organizationId),
        select: { email: true, fullName: true },
        orderBy: { createdAt: "asc" },
      });
  if (!recipients || recipients.length === 0) {
    if (mode === "PILOT") {
      const reason = recipients ? "VRBO_NOTICE_RECIPIENTS_REQUIRED" : "VRBO_NOTICE_SETTINGS_UNAVAILABLE";
      console.warn("[VRBO_CONTACT_NOTICE_NOT_SENT]", { reservationId: reservation.id, reason });
      return { sent: 0, skipped: true, reason } as const;
    }
    return { sent: 0, skipped: true, reason: "NO_ACTIVE_ORG_ADMIN" } as const;
  }

  let sent = 0;
  for (const recipient of recipients) {
    const to = clean(recipient.email).toLowerCase();
    if (!to) continue;
    const alreadySent = await prisma.messageLog.findFirst({
      where: {
        reservationId: reservation.id,
        organizationId,
        communicationType: TYPE,
        channel: "email",
        to,
        status: "SENT",
      },
      select: { id: true },
    });
    if (alreadySent) continue;

    const reservationNumber = reservation.reservationNumber ?? reservation.id;
    const subject = `Guest contact information required — Reservation #${reservationNumber}`;
    const result = await dispatch({
      prisma,
      type: TYPE,
      to,
      subject,
      reservationId: reservation.id,
      propertyId: reservation.propertyId,
      organizationId,
      retryPayload: {
        reservationNumber,
        missingFields: input.missingFields,
      },
      send: () => sendGuestContactRecoveryHostNotice({
        to,
        hostName: recipient.fullName,
        reservationNumber,
        propertyName: reservation.property.name,
        sourceName: clean(reservation.source) || "OTA",
        missingFields: input.missingFields,
        reservationDetailUrl: `${appUrl()}/reservations/${encodeURIComponent(reservation.id)}`,
        idempotencyKey: `guest-contact-recovery:${reservation.id}:${to}`,
      }),
    });
    if (result.ok) sent += 1;
  }

  return { sent, skipped: false } as const;
}
