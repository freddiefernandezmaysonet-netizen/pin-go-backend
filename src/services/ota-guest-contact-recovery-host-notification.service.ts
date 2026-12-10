import { PrismaClient } from "@prisma/client";
import { buildGuestContactRecoveryHostNotice, sendGuestContactRecoveryHostNotice } from "../lib/mailer";
import { sendLoggedEmail } from "./email-delivery.service";
import { otherOtaGuestContactNoticeRecipientWhere } from "./ota-guest-contact-notice-recipients";
import { isVrboContactSource, resolveVrboNoticeRecipients, vrboRecipientPolicyEnabled } from "./vrbo-contact-notice-settings.service";
import { vrboContactNoticeMode } from "./vrbo-contact-notice-rollout";

import { enqueueVrboPilotContactNotice } from "./vrbo-contact-notice-outbox.service";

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
  dispatch: typeof sendLoggedEmail = sendLoggedEmail,
  enqueuePilot: typeof enqueueVrboPilotContactNotice = enqueueVrboPilotContactNotice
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
  const pilotRecipients = mode === "PILOT"
    ? await resolveVrboNoticeRecipients(prisma, organizationId).catch(() => null) : null;
  const noticeInput = (to: string, fullName: string | null) => ({
    to, hostName: fullName,
    reservationNumber: reservation.reservationNumber ?? reservation.id,
    propertyName: reservation.property.name,
    sourceName: clean(reservation.source) || "OTA",
    missingFields: input.missingFields,
    reservationDetailUrl: `${appUrl()}/reservations/${encodeURIComponent(reservation.id)}`,
    idempotencyKey: `guest-contact-recovery:${reservation.id}:${to}`,
  });
  if (mode === "PILOT") {
    if (!pilotRecipients?.length) {
      const reason = pilotRecipients ? "VRBO_NOTICE_RECIPIENTS_REQUIRED" : "VRBO_NOTICE_SETTINGS_UNAVAILABLE";
      console.warn("[VRBO_CONTACT_NOTICE_NOT_SENT]", { reservationId: reservation.id, reason });
      return { sent: 0, skipped: true, reason } as const;
    }
    const baseUrl = clean(process.env.APP_URL);
    let dashboard: URL;
    try {
      dashboard = new URL(baseUrl);
      if (dashboard.protocol !== "https:" || dashboard.username || dashboard.password ||
          dashboard.pathname !== "/" || dashboard.search || dashboard.hash) throw Error();
    } catch {
      const reason = "VRBO_NOTICE_DASHBOARD_ORIGIN_INVALID";
      console.warn("[VRBO_CONTACT_NOTICE_NOT_SENT]", { reservationId: reservation.id, reason });
      return { sent: 0, skipped: true, reason } as const;
    }
    let sent = 0;
    for (const recipient of pilotRecipients) {
      const to = clean(recipient.email).toLowerCase();
      if (!to) continue;
      const payload = buildGuestContactRecoveryHostNotice({ ...noticeInput(to, recipient.fullName),
        reservationDetailUrl: `${dashboard.origin}/reservations/${encodeURIComponent(reservation.id)}` });
      if (await enqueuePilot(prisma, { reservationId: reservation.id, propertyId: reservation.propertyId,
        organizationId }, recipient.id, payload)) sent += 1;
    }
    return { sent, skipped: false } as const;
  }
  const usePolicy = vrboRecipientPolicyEnabled() && isVrboContactSource(reservation.source);
  const recipients = usePolicy ? await resolveVrboNoticeRecipients(prisma, organizationId) : await prisma.dashboardUser.findMany({
    where: otherOtaGuestContactNoticeRecipientWhere(organizationId),
    select: { email: true, fullName: true },
    orderBy: { createdAt: "asc" },
  });
  if (!recipients.length) return { sent: 0, skipped: true, reason: usePolicy ? "VRBO_NOTICE_RECIPIENTS_REQUIRED" : "NO_ACTIVE_ORG_ADMIN" } as const;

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
      send: () => sendGuestContactRecoveryHostNotice(noticeInput(to, recipient.fullName)),
    });
    if (result.ok) sent += 1;
  }

  return { sent, skipped: false } as const;
}
