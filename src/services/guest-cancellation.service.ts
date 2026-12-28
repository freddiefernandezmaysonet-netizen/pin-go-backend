import {manualPaymentManagementEnabled} from "./manual-reservation-payment.runtime";
import {isManualStripeLinkReservation,verifiedManualStripeLinkReservation} from "./manual-reservation-payment-origin";
import {prepareManualStripeCancellation,getManualStripeCancellationStatus,processManualStripeCancellationRefund,reconcileManualStripeRefundFinancialState,runManualStripeCancellationOperations} from "./manual-reservation-payment-refund";
import { capturePinAIReservationService } from "../pin-ai/reservation-service-evidence.js";
import { hasDemoMarker } from "./internal-demo-scope.js";
import {
  CancellationActor,
  PrismaClient,
  ReservationStatus,
} from "@prisma/client";
import { formatInTimeZone } from "date-fns-tz";
import { isDamageCaseAfterCheckout } from "./damage-case-checkout.policy.js";
import {
  buildCancellationPolicySnapshot,
  evaluateCancellationPolicy,
  renderCancellationPolicySnapshot,
} from "./cancellation-policy.service";
import type { CancellationPolicySnapshot } from "./cancellation-policy.service";
import { refundDirectBookingReservation } from "./direct-booking-refund.service";
import { enqueueOperationalEmail, deliverOperationalEmail } from "./durable-operational-email.service.js";
import { reconcileReservation } from "./reservation.reconcile.service";
import { resolveOperationalIssuesForReservation } from "../apms/operational-intelligence.service";
import { auditReservationCompleteFlowSafe } from "./reservation-complete-flow-audit.service";
import { resolveOrganizationGuestReplyTo } from "./organization-guest-email.service";
import { persistChannexAriReservationIntent } from "../pms/outbound/channex-ari-reservation-producer.service";

const prisma = new PrismaClient();

async function finalizeCancelledReservationOperationsSafe(input: {
  reservationId: string;
  cancelledAt?: Date | null;
}) {
  const occurredAt =
    input.cancelledAt ?? new Date();

  try {
    const cancelledConfirmations =
      await prisma.cleaningConfirmation.updateMany({
        where: {
          reservationId: input.reservationId,
          status: "PENDING",
        },
        data: {
          status: "CANCELLED",
        },
      });

    console.log(
      "[GUEST_CANCELLATION_CLEANING_CONFIRMATIONS_CLOSED]",
      {
        reservationId: input.reservationId,
        closedCount: cancelledConfirmations.count,
      }
    );
  } catch (confirmationError: any) {
    console.error(
      "[GUEST_CANCELLATION_CLEANING_CONFIRMATIONS_CLOSE_ERROR]",
      {
        reservationId: input.reservationId,
        error:
          confirmationError?.message ??
          confirmationError,
      }
    );
  }

  try {
    const operationalResolution =
      await resolveOperationalIssuesForReservation(
        prisma,
        {
          reservationId: input.reservationId,
          resolutionCode: "RESERVATION_CANCELLED",
          resolutionSummary:
            "The reservation was cancelled, so its remaining operational workflows are no longer required.",
          resolutionType: "SUPERSEDED",
          resolvedBy: "GUEST",
          sourceType: "ENGINE_EVENT",
          decisionId:
            `guest-cancellation:${input.reservationId}`,
          occurredAt,
        }
      );

    console.log(
      "[GUEST_CANCELLATION_OPERATIONAL_ISSUES_RESOLVED]",
      {
        reservationId: input.reservationId,
        resolvedCount:
          operationalResolution.resolvedCount,
      }
    );
  } catch (operationalError: any) {
    console.error(
      "[GUEST_CANCELLATION_OPERATIONAL_ISSUES_RESOLVE_ERROR]",
      {
        reservationId: input.reservationId,
        error:
          operationalError?.message ??
          operationalError,
      }
    );
  }

  try {
    const terminalAudit =
      await auditReservationCompleteFlowSafe(
        input.reservationId,
        prisma
      );

    console.log(
      "[GUEST_CANCELLATION_TERMINAL_AUDIT_RESULT]",
      {
        reservationId: input.reservationId,
        completeFlowStatus:
          terminalAudit?.completeFlowStatus ??
          null,
        failedChecks:
          terminalAudit?.failedChecks.map(
            (check) => check.rule
          ) ?? [],
        warningChecks:
          terminalAudit?.warningChecks.map(
            (check) => check.rule
          ) ?? [],
      }
    );
  } catch (auditError: any) {
    console.error(
      "[GUEST_CANCELLATION_TERMINAL_AUDIT_ERROR]",
      {
        reservationId: input.reservationId,
        error:
          auditError?.message ??
          auditError,
      }
    );
  }
}

export type GuestCancellationPreviewInput = {
  guestToken: string;
};

export type GuestCancellationConfirmInput = {
  guestToken: string;
  reason?: string | null;
};

export type GuestReservationManagementPhase =
  | "PRE_STAY"
  | "IN_STAY"
  | "POST_STAY"
  | "CANCELLED";

export class GuestCancellationError extends Error {
  statusCode: number;
  code: string;
  details?: unknown;

  constructor({
    code,
    message,
    statusCode = 400,
    details,
  }: {
    code: string;
    message: string;
    statusCode?: number;
    details?: unknown;
  }) {
    super(message);
    this.name = "GuestCancellationError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

function normalizeGuestToken(value: unknown) {
  return String(value ?? "").trim();
}

function normalizeReason(value: unknown) {
  const text = String(value ?? "").trim();

  if (!text) {
    return "Guest self-cancellation";
  }

  return text.slice(0, 500);
}

export function classifyGuestReservationManagementPhase({
  status,
  requestedAt,
  checkIn,
  checkOut,
}: {
  status: ReservationStatus;
  requestedAt: Date;
  checkIn: Date;
  checkOut: Date;
}): GuestReservationManagementPhase {
  if (status === ReservationStatus.CANCELLED) {
    return "CANCELLED";
  }

  const requestedAtTime = requestedAt.getTime();

  if (requestedAtTime < checkIn.getTime()) {
    return "PRE_STAY";
  }

  if (requestedAtTime < checkOut.getTime()) {
    return "IN_STAY";
  }

  return "POST_STAY";
}

function normalizeJsonObject(value: unknown) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }

  return {};
}

function toNumber(value: unknown) {
  if (value === null || value === undefined) return null;

  const numberValue = Number(value);

  return Number.isFinite(numberValue) ? numberValue : null;
}

function getAppUrl() {
  return String(process.env.APP_URL ?? "http://localhost:3000")
    .trim()
    .replace(/\/+$/, "");
}

function buildManageReservationUrl(guestToken: unknown) {
  const token = normalizeGuestToken(guestToken);

  if (!token) return null;

  return `${getAppUrl()}/booking/manage/${encodeURIComponent(token)}`;
}

function buildSecurePreCheckinUrl(guestToken: unknown) {
  const token = normalizeGuestToken(guestToken);

  if (!token) return null;

  const publicApiBaseUrl = String(
    process.env.PUBLIC_API_BASE_URL ??
      process.env.API_BASE_URL ??
      "http://localhost:3000"
  )
    .trim()
    .replace(/\/+$/, "");

  return `${publicApiBaseUrl}/guest/verify/${encodeURIComponent(token)}`;
}
function getRefundAmountForEmail({
  refund,
  evaluation,
  refundExecution,
}: {
  refund?: unknown;
  evaluation: ReturnType<typeof evaluateCancellationPolicy>;
  refundExecution: string;
}) {
  const refundRecord = normalizeJsonObject(refund);

  const amountDecimal = toNumber(refundRecord.amountDecimal);

  if (amountDecimal !== null) {
    return amountDecimal;
  }

  const amountCents = toNumber(refundRecord.amountCents);

  if (amountCents !== null) {
    return Number((Math.max(0, Math.round(amountCents)) / 100).toFixed(2));
  }

  if (refundExecution === "NO_REFUND_DUE") {
    return 0;
  }

  if (refundExecution === "REFUND_PENDING_PROPERTY_WORKFLOW") {
    return evaluation.refundAmount;
  }

  return evaluation.refundAmount;
}

function getNonRefundableAmountForEmail({
  reservation,
  refundAmount,
}: {
  reservation: any;
  refundAmount: number | null;
}) {
  const totalAmount = toNumber(reservation.totalAmount);

  if (totalAmount === null || refundAmount === null) {
    return null;
  }

  return Number(Math.max(0, totalAmount - refundAmount).toFixed(2));
}

function getRefundStatusForEmail(refund?: unknown) {
  const refundRecord = normalizeJsonObject(refund);
  const status = String(refundRecord.status ?? "").trim();

  return status || null;
}

function getStripeRefundIdForEmail(refund?: unknown) {
  const refundRecord = normalizeJsonObject(refund);
  const id = String(refundRecord.id ?? refundRecord.stripeRefundId ?? "").trim();

  return id || null;
}

function getRefundModeForEmail(refund?: unknown) {
  const refundRecord = normalizeJsonObject(refund);
  const refundMode = String(refundRecord.refundMode ?? "").trim();

  return refundMode || null;
}

async function sendGuestCancellationEmailSafe({
  reservation,
  snapshot,
  evaluation,
  refundExecution,
  refund,
}: {
  reservation: any;
  snapshot: CancellationPolicySnapshot;
  evaluation: ReturnType<typeof evaluateCancellationPolicy>;
  refundExecution: string;
  refund?: unknown;
}) {
  if (!reservation.guestEmail) {
    return null;
  }

  const refundAmount = getRefundAmountForEmail({
    refund,
    evaluation,
    refundExecution,
  });

  try {
    const guestReplyTo =
      await resolveOrganizationGuestReplyTo(
        prisma,
        reservation.property.organizationId
      );

      const mail = {
      to: reservation.guestEmail,
      replyTo: guestReplyTo.email,
      reservationNumber: reservation.reservationNumber,
      guestName: reservation.guestName,
      propertyName: reservation.property?.name ?? reservation.roomName ?? "Your stay",
      checkIn: reservation.checkIn,
      checkOut: reservation.checkOut,
      propertyTimeZone: reservation.property?.timezone ?? null,
      totalAmount: reservation.totalAmount ? Number(reservation.totalAmount) : null,
      currency: reservation.currency,
      cancelledAt: reservation.cancelledAt ?? new Date(),
      refundExecution,
      refundAmount,
      refundStatus: getRefundStatusForEmail(refund),
      stripeRefundId: getStripeRefundIdForEmail(refund),
      refundMode: getRefundModeForEmail(refund),
      refundBasis: snapshot.refundBasis,
      nonRefundableAmount: getNonRefundableAmountForEmail({
        reservation,
        refundAmount,
      }),
      manageReservationUrl: buildManageReservationUrl(reservation.guestToken),
      preferredLanguage: reservation.preferredLanguage,
    };
    const eventAt = new Date(reservation.cancelledAt);
    if (!reservation.cancelledAt || !Number.isFinite(eventAt.getTime())) throw new Error("CANCELLATION_NOTICE_EVENT_MISSING");
    const message = await enqueueOperationalEmail(prisma, {
      organizationId: reservation.property.organizationId, propertyId: reservation.propertyId,
      reservationId: reservation.id, purpose: "guestCancellation", eventKey: eventAt.toISOString(),
      cancelledAt: eventAt.toISOString(), eventAt, mail,
    });
    return await deliverOperationalEmail(prisma, message);
  } catch (emailError: any) {
    console.error("[GUEST_CANCELLATION_EMAIL_ERROR]", {
      reservationId: reservation.id,
      guestEmail: reservation.guestEmail,
      refundExecution,
      error: emailError?.message ?? emailError,
    });

    return null;
  }
}


type HostCancellationEmailRecipient = {
  email: string;
  fullName?: string | null;
  role?: string | null;
};

async function getHostCancellationEmailRecipients(
  organizationId?: string | null
) {
  const safeOrganizationId = String(organizationId ?? "").trim();

  if (!safeOrganizationId) {
    return [] as HostCancellationEmailRecipient[];
  }

  try {
    const activeDashboardUsers = await prisma.dashboardUser.findMany({
      where: {
        organizationId: safeOrganizationId,
        isActive: true,
      },
      select: {
        email: true,
        fullName: true,
        role: true,
      },
      orderBy: {
        createdAt: "asc",
      },
    });

    const orgAdminUsers = activeDashboardUsers.filter(
      (user) => String(user.role) === "ORG_ADMIN"
    );

    const preferredRecipients = orgAdminUsers.length
      ? orgAdminUsers
      : activeDashboardUsers;

    const seenEmails = new Set<string>();
    const recipients: HostCancellationEmailRecipient[] = [];

    for (const user of preferredRecipients) {
      const email = String(user.email ?? "").trim();
      const emailKey = email.toLowerCase();

      if (!email || seenEmails.has(emailKey)) {
        continue;
      }

      seenEmails.add(emailKey);
      recipients.push({
        email,
        fullName: user.fullName,
        role: String(user.role ?? "").trim() || null,
      });
    }

    return recipients;
  } catch (error: any) {
    console.error("[HOST_CANCELLATION_EMAIL_RECIPIENTS_ERROR]", {
      organizationId: safeOrganizationId,
      error: error?.message ?? error,
    });

    return [] as HostCancellationEmailRecipient[];
  }
}

async function sendHostCancellationEmailSafe({
  reservation,
  snapshot,
  evaluation,
  refundExecution,
  refund,
}: {
  reservation: any;
  snapshot: CancellationPolicySnapshot;
  evaluation: ReturnType<typeof evaluateCancellationPolicy>;
  refundExecution: string;
  refund?: unknown;
}) {
  const organizationId = String(
    reservation.property?.organizationId ?? reservation.organizationId ?? ""
  ).trim();

  const recipients = await getHostCancellationEmailRecipients(organizationId);

  if (!recipients.length) {
    console.warn("[HOST_CANCELLATION_EMAIL_NO_RECIPIENTS]", {
      reservationId: reservation.id,
      propertyId: reservation.propertyId,
      organizationId: organizationId || null,
      refundExecution,
    });

    return null;
  }

  const refundAmount = getRefundAmountForEmail({
    refund,
    evaluation,
    refundExecution,
  });

  const results = [];

  for (const recipient of recipients) {
    try {
       const mail = {
         to: recipient.email,
         reservationNumber: reservation.reservationNumber,
         hostName: recipient.fullName,
        propertyName:
          reservation.property?.name ?? reservation.roomName ?? "Your property",
        guestName: reservation.guestName ?? "Guest",
        guestEmail: reservation.guestEmail,
        guestPhone: reservation.guestPhone,
        checkIn: reservation.checkIn,
        checkOut: reservation.checkOut,
        propertyTimeZone: reservation.property?.timezone ?? null,
        totalAmount: toNumber(reservation.totalAmount),
        currency: reservation.currency,
        cancelledAt: reservation.cancelledAt ?? new Date(),
        refundExecution,
        refundAmount,
        refundStatus: getRefundStatusForEmail(refund),
        stripeRefundId: getStripeRefundIdForEmail(refund),
        refundMode: getRefundModeForEmail(refund),
        refundBasis: snapshot.refundBasis,
        paymentState: reservation.paymentState,
        hostPayoutStatus: reservation.hostPayoutStatus,
      };
      const eventAt = new Date(reservation.cancelledAt);
      if (!reservation.cancelledAt || !Number.isFinite(eventAt.getTime())) throw new Error("CANCELLATION_NOTICE_EVENT_MISSING");
      const message = await enqueueOperationalEmail(prisma, {
        organizationId, propertyId: reservation.propertyId, reservationId: reservation.id,
        purpose: "hostCancellation", eventKey: eventAt.toISOString(), cancelledAt: eventAt.toISOString(),
        eventAt, mail,
      });
      const result = await deliverOperationalEmail(prisma, message);

      results.push({
        email: recipient.email,
        ok: result === "SENT",
        result,
      });
    } catch (emailError: any) {
      console.error("[HOST_CANCELLATION_EMAIL_ERROR]", {
        reservationId: reservation.id,
        propertyId: reservation.propertyId,
        organizationId: organizationId || null,
        hostEmail: recipient.email,
        refundExecution,
        error: emailError?.message ?? emailError,
      });

      results.push({
        email: recipient.email,
        ok: false,
        error: emailError?.message ?? String(emailError),
      });
    }
  }

  return results;
}

function isDirectBookingReservation(reservation: {
  source: string | null;
  externalProvider: string | null;
  stripeCheckoutSessionId: string | null;
}) {
  return (
    reservation.source === "DIRECT_BOOKING" ||
    reservation.source === "INTERNAL_DEMO_DIRECT_BOOKING" ||
    reservation.externalProvider === "PIN_GO_DIRECT" ||
    Boolean(reservation.stripeCheckoutSessionId)
  );
}

async function getReservationByGuestToken(guestTokenInput: string) {
  const guestToken = normalizeGuestToken(guestTokenInput);

  if (!guestToken) {
    throw new GuestCancellationError({
      code: "MISSING_GUEST_TOKEN",
      message: "Missing guest reservation token.",
      statusCode: 400,
    });
  }

  const now = new Date();

  const reservation = await prisma.reservation.findFirst({
    where: {
      guestToken,
      OR: [
        {
          guestTokenExpiresAt: null,
        },
        {
          guestTokenExpiresAt: {
            gt: now,
          },
        },
      ],
    },
    include: {
      damageCase: {
        select: {
          id: true,
          status: true,
          requestedAmount: true,
          approvedAmount: true,
          currency: true,
          description: true,
          evidence: true,
          hostApprovedAt: true,
          guestNotifiedAt: true,
          guestResponse: true,
          guestAcknowledgedAt: true,
          guestRespondedAt: true,
          guestResponseNote: true,
          guestResponseVersion: true,
          closedAt: true,
          closedReason: true,
        },
      },
      property: {
        select: {
          id: true,
          name: true,
          timezone: true,
          organizationId: true,
          distributionStatus: true,
        },
      },
    },
  });

  if (!reservation) {
    throw new GuestCancellationError({
      code: "RESERVATION_NOT_FOUND_OR_TOKEN_EXPIRED",
      message: "Reservation not found or guest link has expired.",
      statusCode: 404,
    });
  }

  if (!(isManualStripeLinkReservation(reservation)
      ? await verifiedManualStripeLinkReservation(prisma,reservation,reservation.property.organizationId)
      : isDirectBookingReservation(reservation))) {
    throw new GuestCancellationError({
      code: "NOT_DIRECT_BOOKING_RESERVATION",
      message: "Only Pin&Go Direct Booking reservations can be managed here.",
      statusCode: 400,
    });
  }

  return reservation;
}

async function getEffectiveCancellationPolicySnapshot(reservation: {
  propertyId: string;
  cancellationPolicySnapshot: unknown;
}) {
  if (
    reservation.cancellationPolicySnapshot &&
    typeof reservation.cancellationPolicySnapshot === "object" &&
    !Array.isArray(reservation.cancellationPolicySnapshot)
  ) {
    return reservation.cancellationPolicySnapshot as CancellationPolicySnapshot;
  }

  return buildCancellationPolicySnapshot(reservation.propertyId);
}

function getGuestCancellationAction(evaluation: {
  requiresHostApproval: boolean;
  refundAmountCents: number;
}) {
  if (evaluation.requiresHostApproval) {
    return "HOST_APPROVAL_REQUIRED";
  }

  if (evaluation.refundAmountCents > 0) {
    return "CANCELLATION_ALLOWED_REFUND_PENDING";
  }

  return "CANCELLATION_ALLOWED_NO_REFUND";
}

function getRecordedRefund(externalRaw: unknown) {
  const raw = normalizeJsonObject(externalRaw);
  const refund = normalizeJsonObject(raw.refund);
  const stripeRefundId = String(refund.stripeRefundId ?? "").trim();

  if (!stripeRefundId) {
    return null;
  }

  return {
    stripeRefundId,
    status: String(refund.status ?? "").trim() || null,
    amount:
      typeof refund.amount === "number"
        ? refund.amount
        : Number(refund.amount ?? 0),
    amountCents:
      typeof refund.amountCents === "number"
        ? refund.amountCents
        : Number(refund.amountCents ?? 0),
    currency: String(refund.currency ?? "").trim() || null,
    reason: String(refund.reason ?? "").trim() || null,
    refundMode: String(refund.refundMode ?? "").trim() || null,
    refundPercent:
      typeof refund.refundPercent === "number"
        ? refund.refundPercent
        : Number(refund.refundPercent ?? 0),
    isFullRefund: Boolean(refund.isFullRefund),
    refundedAt: String(refund.refundedAt ?? "").trim() || null,
  };
}

function getRefundExecution({
  reservation,
  evaluation,
}: {
  reservation: any;
  evaluation: ReturnType<typeof evaluateCancellationPolicy>;
}) {
  const recordedRefund = getRecordedRefund(reservation.externalRaw);

  if (recordedRefund) {
    return recordedRefund.isFullRefund
      ? "FULL_REFUND_EXECUTED"
      : "PARTIAL_REFUND_EXECUTED";
  }

  if (evaluation.requiresHostApproval) {
    return "NOT_EXECUTED_HOST_APPROVAL_REQUIRED";
  }

  if (evaluation.refundAmountCents > 0) {
    return evaluation.eligibleForAutoRefund
      ? "AUTO_REFUND_READY"
      : "REFUND_PENDING_PROPERTY_WORKFLOW";
  }

  return "NO_REFUND_DUE";
}

function serializeGuestCancellationPreview({
  reservation,
  snapshot,
  evaluation,
  managementPhase = "PRE_STAY",
  refundExecution,
  refund,
}: {
  reservation: any;
  snapshot: CancellationPolicySnapshot;
  evaluation: ReturnType<typeof evaluateCancellationPolicy>;
  managementPhase?: GuestReservationManagementPhase;
  refundExecution?: string | null;
  refund?: unknown;
}) {
  const action =
    managementPhase === "IN_STAY"
      ? "EARLY_DEPARTURE_REQUIRED"
      : managementPhase === "POST_STAY"
        ? "STAY_ALREADY_COMPLETED"
        : getGuestCancellationAction(evaluation);

  const policyPresentation =
    renderCancellationPolicySnapshot({
      snapshot,
      preferredLanguage:
        reservation.preferredLanguage,
      checkIn: reservation.checkIn,
    });

  return {
    managementPhase,
    cancellationAllowed: managementPhase === "PRE_STAY",
    alreadyCancelled: managementPhase === "CANCELLED",
reservation: {
  reservationNumber: reservation.reservationNumber,
  propertyName: reservation.property?.name ?? reservation.roomName,
  guestName: reservation.guestName,
  guestEmail: reservation.guestEmail,
  checkIn: reservation.checkIn,
  checkOut: reservation.checkOut,
  status: reservation.status,
  paymentState: reservation.paymentState,
  ...(isManualStripeLinkReservation(reservation)?{manualStripePayment:true,manualStripeReduction:manualPaymentManagementEnabled()&&managementPhase==="PRE_STAY",
    amountCollected:Number(reservation.amountCollected??0),preferredLanguage:reservation.preferredLanguage??"en"}:{}),
  totalAmount: reservation.totalAmount
    ? Number(reservation.totalAmount)
    : null,
  currency: reservation.currency,
  cancelledAt: reservation.cancelledAt,
},

securePreCheckin: {
  url: buildSecurePreCheckinUrl(reservation.guestToken),
  verificationStatus: reservation.verificationStatus,
  identityVerificationRequired:
    reservation
      .identityVerificationRequiredSnapshot !== false,
  identityVerificationStatus:
    reservation.stripeIdentityVerificationStatus,
  guestAgreementSignedAt: reservation.guestAgreementSignedAt,
  accessReleaseStatus: reservation.guestAccessReleaseStatus,
  completed:
    (reservation
      .identityVerificationRequiredSnapshot === false
      ? reservation.verificationStatus ===
        "NOT_REQUIRED"
      : reservation.verificationStatus ===
        "COMPLETED") &&
    Boolean(reservation.guestAgreementSignedAt),
},
       policy: {
      name: snapshot.name,
      type: snapshot.type,
      refundBasis: snapshot.refundBasis,
      refundRules: snapshot.refundRules,
      nonRefundableScenarios:
        snapshot.nonRefundableScenarios,
      guestFacingSummary:
        snapshot.guestFacingSummary,
      cancellationTermsAcceptance:
        (snapshot as any)
          .cancellationTermsAcceptance ?? null,

      presentation: policyPresentation,
    },
    evaluation: {
      requestedAt: evaluation.requestedAt,
      checkIn: evaluation.checkIn,
      freeCancellationDeadline: evaluation.freeCancellationDeadline,
      hoursBeforeCheckIn: evaluation.hoursBeforeCheckIn,
      beforeDeadline: evaluation.beforeDeadline,
      refundPercent: evaluation.refundPercent,
      refundAmount: evaluation.refundAmount,
      refundAmountCents: evaluation.refundAmountCents,
      usesTieredRules: evaluation.usesTieredRules,
      matchedRefundRule: evaluation.matchedRefundRule,
      eligibleForGuestSelfCancellation:
        evaluation.eligibleForGuestSelfCancellation,
      eligibleForAutoRefund: evaluation.eligibleForAutoRefund,
      requiresHostApproval: evaluation.requiresHostApproval,
      reason: evaluation.reason,
      breakdown: evaluation.breakdown,
    },
    action,
    refundExecution:
      refundExecution ??
      getRefundExecution({
        reservation,
        evaluation,
      }),
    refund: refund ?? getRecordedRefund(reservation.externalRaw),
  };
}

export async function getGuestPropertyProtectionCase({
  guestToken,
}: GuestCancellationPreviewInput) {
  const reservation = await getReservationByGuestToken(guestToken);
  const damageCase = reservation.damageCase;

  const guestVisibleDamageCase =
    isDamageCaseAfterCheckout(reservation.checkOut) &&
    Boolean(damageCase) &&
    (
      [
        "GUEST_NOTIFICATION_PENDING",
        "GUEST_NOTIFIED",
        "CHARGE_BLOCKED",
      ].includes(String(damageCase?.status)) ||
      (
        damageCase?.status === "CLOSED_NO_CHARGE" &&
        Boolean(damageCase.hostApprovedAt)
      )
    );

  if (
    reservation.propertyProtectionRequiredSnapshot !== true ||
    !damageCase ||
    !guestVisibleDamageCase
  ) {
    return {
      available: false,
      reservationNumber: reservation.reservationNumber ?? null,
      propertyName: reservation.property?.name ?? reservation.roomName ?? null,
      preferredLanguage: reservation.preferredLanguage ?? null,
      propertyProtection: null,
      damageCase: null,
    };
  }

  const evidence =
    damageCase.evidence &&
    typeof damageCase.evidence === "object" &&
    !Array.isArray(damageCase.evidence)
      ? (damageCase.evidence as Record<string, unknown>)
      : null;

  return {
    available: true,
    reservationNumber: reservation.reservationNumber ?? null,
    propertyName: reservation.property?.name ?? reservation.roomName ?? null,
    preferredLanguage: reservation.preferredLanguage ?? null,
    propertyProtection: {
      mode: reservation.propertyProtectionModeSnapshot ?? "CARD_ON_FILE",
      maxDamageLiabilityAmount:
        reservation.maxDamageLiabilityAmountSnapshot === null
          ? null
          : Number(reservation.maxDamageLiabilityAmountSnapshot),
      currency: reservation.currency ?? "usd",
    },
    damageCase: {
      id: damageCase.id,
      status: damageCase.status,
      requestedAmount: Number(damageCase.requestedAmount),
      approvedAmount:
        damageCase.approvedAmount === null
          ? null
          : Number(damageCase.approvedAmount),
      currency: damageCase.currency,
      description: damageCase.description,
      evidenceNotes:
        typeof evidence?.notes === "string" ? evidence.notes : null,
      hostApprovedAt: damageCase.hostApprovedAt?.toISOString() ?? null,
      guestNotifiedAt: damageCase.guestNotifiedAt?.toISOString() ?? null,
      guestResponse: damageCase.guestResponse,
      guestAcknowledgedAt:
        damageCase.guestAcknowledgedAt?.toISOString() ?? null,
      guestRespondedAt: damageCase.guestRespondedAt?.toISOString() ?? null,
      guestResponseNote: damageCase.guestResponseNote,
      guestResponseVersion: damageCase.guestResponseVersion,
      closedAt: damageCase.closedAt?.toISOString() ?? null,
      closedReason: damageCase.closedReason,
      collectionStatus:
        damageCase.status === "CLOSED_NO_CHARGE"
          ? "CLOSED_NO_CHARGE"
          : "NO_CHARGE_MADE",
    },
  };
}

export async function getGuestCancellationPreview({
  guestToken,
}: GuestCancellationPreviewInput) {
  const reservation = await getReservationByGuestToken(guestToken);
  const requestedAt = new Date();
  const managementPhase = classifyGuestReservationManagementPhase({
    status: reservation.status,
    requestedAt,
    checkIn: reservation.checkIn,
    checkOut: reservation.checkOut,
  });

  if (hasDemoMarker(reservation)) {
    const snapshot = await getEffectiveCancellationPolicySnapshot(reservation);
    const evaluation = evaluateCancellationPolicy({ snapshot, checkIn: reservation.checkIn,
      totalAmount: reservation.totalAmount, pricingBreakdown: reservation.pricingBreakdown,
      requestedAt, actor: CancellationActor.GUEST });
    return { ...serializeGuestCancellationPreview({ reservation, snapshot, evaluation, managementPhase }),
      demo: { paymentSimulated: true, identitySimulated: (reservation.guestAgreementAcceptance as any)?.simulated === true,
        timezone: reservation.property.timezone }, cancellationAllowed: false,
      modificationAllowed: false, action: "DEMO_READ_ONLY" };
  }

  if (managementPhase === "IN_STAY") {
    return {
      managementPhase,
      cancellationAllowed: false,
      action: "EARLY_DEPARTURE_REQUIRED",
    };
  }

  if (managementPhase === "POST_STAY") {
    return {
      managementPhase,
      cancellationAllowed: false,
      action: "STAY_ALREADY_COMPLETED",
    };
  }

  const snapshot = await getEffectiveCancellationPolicySnapshot(reservation);

  const evaluation = evaluateCancellationPolicy({
    snapshot,
    checkIn: reservation.checkIn,
    totalAmount: reservation.totalAmount,
    pricingBreakdown: reservation.pricingBreakdown,
    requestedAt,
    actor: CancellationActor.GUEST,
  });

  if(isManualStripeLinkReservation(reservation)){
    const c=await getManualStripeCancellationStatus(prisma,reservation.id,reservation.property.organizationId);
    if(c)return {...serializeGuestCancellationPreview({reservation,snapshot:c.evaluation.policySnapshot,evaluation:c.evaluation,managementPhase,
      refundExecution:manualStripeRefundExecution(c,reservation.paymentState)}),manualRefundProgress:{confirmedCents:c.confirmedRefundCents,pendingCents:c.pendingRefundCents,...(c.disputedRefundCents?{disputedCents:c.disputedRefundCents}:{})}};
  }
  return serializeGuestCancellationPreview({
    reservation,
    snapshot,
    evaluation,
    managementPhase,
  });
}

function manualStripeRefundExecution(c:NonNullable<Awaited<ReturnType<typeof getManualStripeCancellationStatus>>>,paymentState:unknown){
 if(c.disposition==="APPROVAL_REQUIRED")return "NOT_EXECUTED_HOST_APPROVAL_REQUIRED";
 if(c.disposition==="NO_REFUND")return "NO_REFUND_DUE";
 if(c.disposition==="DEFERRED")return "REFUND_PENDING_PROPERTY_WORKFLOW";
 if(c.refundState==="SUCCEEDED"&&paymentState==="REFUNDED")return "FULL_REFUND_EXECUTED";
 if(c.refundState==="SUCCEEDED"&&paymentState==="PARTIALLY_REFUNDED")return "PARTIAL_REFUND_EXECUTED";
 if(c.refundState==="FAILED"||c.refundState==="REVIEW")return "REFUND_REVIEW_STRIPE";
 return "REFUND_PENDING_STRIPE";
}
async function cancelManualStripeFromGuest(reservation:Awaited<ReturnType<typeof getReservationByGuestToken>>,guestToken:string,reason:unknown,requestedAt:Date){
 const organizationId=reservation.property.organizationId,reservationId=reservation.id;
 const {default:stripe}=await import("../billing/stripe");
 const {manualStripeLiveMode}=await import("./manual-reservation-payment.runtime");
 const decision=await prepareManualStripeCancellation(prisma,{organizationId,reservationId,actor:"GUEST",now:requestedAt,commit:{reason:normalizeReason(reason)},balanceProvider:{stripe,live:manualStripeLiveMode()}});
 const initial=await getManualStripeCancellationStatus(prisma,reservationId,organizationId);
 if(!initial)throw Error("CANCELLATION_NOT_COMMITTED");
 const evaluation=initial.evaluation,snapshot=evaluation.policySnapshot;
 if(decision.kind==="APPROVAL_REQUIRED"){
   throw new GuestCancellationError({code:"CANCELLATION_REQUIRES_HOST_APPROVAL",message:"Host approval is required.",statusCode:409,
     details:serializeGuestCancellationPreview({reservation,snapshot,evaluation,refundExecution:"NOT_EXECUTED_HOST_APPROVAL_REQUIRED"})});
 }
 if(initial.disposition==="REFUND"){
   try{const {default:stripe}=await import("../billing/stripe");
      await processManualStripeCancellationRefund(prisma,stripe,initial.requestId);
      await reconcileManualStripeRefundFinancialState(prisma,initial.requestId);
   }catch{/* committed cancellation and refund evidence remain recoverable */}
 }
 const updated=await getReservationByGuestToken(guestToken);
 const state=await getManualStripeCancellationStatus(prisma,reservationId,organizationId);
 if(!state)throw Error("CANCELLATION_NOT_COMMITTED");
 const refundExecution=manualStripeRefundExecution(state,updated.paymentState);
 if(state.actor==="GUEST")await runManualStripeCancellationOperations(prisma,state.requestId,async()=>{
   await reconcileReservation(reservationId);
   await finalizeCancelledReservationOperationsSafe({reservationId,cancelledAt:updated.cancelledAt});
   await sendGuestCancellationEmailSafe({reservation:updated,snapshot,evaluation,refundExecution});
   await sendHostCancellationEmailSafe({reservation:updated,snapshot,evaluation,refundExecution});
   return {ok:true};
 });
 return {ok:true,...serializeGuestCancellationPreview({reservation:updated,snapshot,evaluation,managementPhase:"CANCELLED",refundExecution}),manualRefundProgress:{confirmedCents:state.confirmedRefundCents,pendingCents:state.pendingRefundCents,...(state.disputedRefundCents?{disputedCents:state.disputedRefundCents}:{})}};
}

export async function cancelReservationFromGuestPortal({
  guestToken,
  reason,
}: GuestCancellationConfirmInput) {
  const reservation = await getReservationByGuestToken(guestToken);
  if (hasDemoMarker(reservation)) throw new GuestCancellationError({
    code: "DEMO_COMMERCIAL_OPERATION_DISABLED", message: "Commercial cancellation is unavailable for a demonstration.", statusCode: 409,
  });

  const requestedAt = new Date();
  const managementPhase = classifyGuestReservationManagementPhase({
    status: reservation.status,
    requestedAt,
    checkIn: reservation.checkIn,
    checkOut: reservation.checkOut,
  });

   if(isManualStripeLinkReservation(reservation)&&(managementPhase==="PRE_STAY"||managementPhase==="CANCELLED"))
     return cancelManualStripeFromGuest(reservation,guestToken,reason,requestedAt);

   if (managementPhase === "CANCELLED") {
    const snapshot =
      await getEffectiveCancellationPolicySnapshot(
        reservation
      );

    const evaluation = evaluateCancellationPolicy({
      snapshot,
      checkIn: reservation.checkIn,
      totalAmount: reservation.totalAmount,
      pricingBreakdown: reservation.pricingBreakdown,
      requestedAt,
      actor: CancellationActor.GUEST,
    });

    return {
      ok: true,
      ...serializeGuestCancellationPreview({
        reservation,
        snapshot,
        evaluation,
        managementPhase,
      }),
    };
  }

  const snapshot = await getEffectiveCancellationPolicySnapshot(reservation);

  const evaluation = evaluateCancellationPolicy({
    snapshot,
    checkIn: reservation.checkIn,
    totalAmount: reservation.totalAmount,
    pricingBreakdown: reservation.pricingBreakdown,
    requestedAt,
    actor: CancellationActor.GUEST,
  });

  if (managementPhase === "IN_STAY") {
    throw new GuestCancellationError({
      code: "EARLY_DEPARTURE_REQUIRED",
      message:
        "This stay has already started and requires the early departure workflow.",
      statusCode: 409,
      details: serializeGuestCancellationPreview({
        reservation,
        snapshot,
        evaluation,
        managementPhase,
      }),
    });
  }

  if (managementPhase === "POST_STAY") {
    throw new GuestCancellationError({
      code: "STAY_ALREADY_COMPLETED",
      message:
        "This stay has already been completed and can no longer be cancelled.",
      statusCode: 409,
      details: serializeGuestCancellationPreview({
        reservation,
        snapshot,
        evaluation,
        managementPhase,
      }),
    });
  }

  const cancellationReason = normalizeReason(reason);
  const previousExternalRaw = normalizeJsonObject(reservation.externalRaw);

  if (evaluation.requiresHostApproval) {
    await prisma.reservation.update({
      where: {
        id: reservation.id,
      },
      data: {
        cancellationRequestedAt: requestedAt,
        cancellationRequestedBy: CancellationActor.GUEST,
        cancellationEvaluatedAt: requestedAt,
        cancellationEvaluation: evaluation as any,
        cancellationReason,
        cancellationRefundAmount: evaluation.refundAmount,
        cancellationRefundPercent: evaluation.refundPercent,
        externalRaw: {
          ...previousExternalRaw,
          guestCancellation: {
            requestedAt: requestedAt.toISOString(),
            requestedBy: CancellationActor.GUEST,
            reason: cancellationReason,
            action: "HOST_APPROVAL_REQUIRED",
            refundExecution: "NOT_EXECUTED_HOST_APPROVAL_REQUIRED",
            evaluation,
          },
        },
      },
    });

    throw new GuestCancellationError({
      code: "CANCELLATION_REQUIRES_HOST_APPROVAL",
      message:
        "This cancellation requires host approval and cannot be completed automatically.",
      statusCode: 409,
      details: serializeGuestCancellationPreview({
        reservation,
        snapshot,
        evaluation,
        refundExecution: "NOT_EXECUTED_HOST_APPROVAL_REQUIRED",
      }),
    });
  }

  if (
    evaluation.eligibleForAutoRefund &&
    evaluation.refundAmountCents > 0
  ) {
    const refundMode =
      evaluation.refundAmountCents >= evaluation.breakdown.totalAmountCents
        ? "FULL"
        : "PARTIAL";

    try {
      const refundResult = await refundDirectBookingReservation({
        organizationId: reservation.property.organizationId,
        reservationId: reservation.id,
        reason: cancellationReason,
        refundMode,
        refundAmountCents: evaluation.refundAmountCents,
        refundPercent: evaluation.refundPercent,
        cancellationEvaluation: evaluation,
        requestedByUserId: null,
        requestedByActor: CancellationActor.GUEST,
      });

           const updatedReservation =
        await getReservationByGuestToken(
          guestToken
        );

      if (
        updatedReservation.status ===
        ReservationStatus.CANCELLED
      ) {
        await finalizeCancelledReservationOperationsSafe({
          reservationId:
            updatedReservation.id,
          cancelledAt:
            updatedReservation.cancelledAt ??
            new Date(),
        });
      }

      const refundExecution =
        refundMode === "FULL"
          ? "FULL_REFUND_EXECUTED"
          : "PARTIAL_REFUND_EXECUTED";

      await sendGuestCancellationEmailSafe({
        reservation: updatedReservation,
        snapshot,
        evaluation,
        refundExecution,
        refund: refundResult.refund,
      });

      await sendHostCancellationEmailSafe({
        reservation: updatedReservation,
        snapshot,
        evaluation,
        refundExecution,
        refund: refundResult.refund,
      });

      return {
        ok: true,
        ...serializeGuestCancellationPreview({
          reservation: updatedReservation,
          snapshot,
          evaluation,
          refundExecution,
          refund: refundResult.refund,
        }),
        refundResult,
      };
    } catch (error: any) {
      console.error("[GUEST_CANCELLATION_AUTO_REFUND_ERROR]", {
        reservationId: reservation.id,
        propertyId: reservation.propertyId,
        refundAmountCents: evaluation.refundAmountCents,
        error: error?.message ?? error,
      });

      await prisma.reservation
        .update({
          where: {
            id: reservation.id,
          },
          data: {
            cancellationRequestedAt: requestedAt,
            cancellationRequestedBy: CancellationActor.GUEST,
            cancellationEvaluatedAt: requestedAt,
            cancellationEvaluation: evaluation as any,
            cancellationReason,
            externalRaw: {
              ...previousExternalRaw,
              guestCancellation: {
                requestedAt: requestedAt.toISOString(),
                requestedBy: CancellationActor.GUEST,
                reason: cancellationReason,
                action: getGuestCancellationAction(evaluation),
                refundExecution: "AUTO_REFUND_FAILED",
                refundError: {
                  code: error?.code ?? "AUTO_REFUND_FAILED",
                  message: error?.message ?? "Automatic refund failed.",
                  statusCode: error?.statusCode ?? 500,
                  details: error?.details ?? null,
                },
                evaluation,
              },
            },
          },
        })
        .catch(() => {});

      throw new GuestCancellationError({
        code: "GUEST_AUTO_REFUND_FAILED",
        message:
          error?.message ||
          "Pin&Go could not process the automatic refund for this cancellation.",
        statusCode: error?.statusCode || 500,
        details: serializeGuestCancellationPreview({
          reservation,
          snapshot,
          evaluation,
          refundExecution: "AUTO_REFUND_FAILED",
        }),
      });
    }
  }

  const cancelledAt = new Date();

  const refundExecution =
    evaluation.refundAmountCents > 0
      ? "REFUND_PENDING_PROPERTY_WORKFLOW"
      : "NO_REFUND_DUE";

  const cancellationResult = await prisma.$transaction(async (tx) => {
    const currentReservation = await tx.reservation.findUnique({
      where: {
        id: reservation.id,
      },
      include: {
        property: {
          select: {
            id: true,
            name: true,
            timezone: true,
            organizationId: true,
            distributionEnabled: true,
            distributionStatus: true,
          },
        },
      },
    });

    if (!currentReservation) {
      throw new GuestCancellationError({
        code: "RESERVATION_NOT_FOUND",
        message: "Reservation not found.",
        statusCode: 404,
      });
    }

    if (currentReservation.status === ReservationStatus.CANCELLED) {
      return {
        reservation: currentReservation,
        didCancel: false,
      };
    }

    const currentExternalRaw = normalizeJsonObject(
      currentReservation.externalRaw
    );

    await capturePinAIReservationService(tx, currentReservation.id, process.env, new Date(cancelledAt.getTime() - 1));

    const cancellationUpdate = await tx.reservation.updateMany({
      where: {
        id: currentReservation.id,
        status: ReservationStatus.ACTIVE,
      },
      data: {
        status: ReservationStatus.CANCELLED,
        cancelledAt,
        cancelledBy: CancellationActor.GUEST,
        cancelledByUserId: null,
        cancellationRequestedAt: requestedAt,
        cancellationRequestedBy: CancellationActor.GUEST,
        cancellationEvaluatedAt: requestedAt,
        cancellationEvaluation: evaluation as any,
        cancellationReason,
        cancellationRefundAmount: evaluation.refundAmount,
        cancellationRefundPercent: evaluation.refundPercent,
        externalRaw: {
          ...currentExternalRaw,
          guestCancellation: {
            requestedAt: requestedAt.toISOString(),
            cancelledAt: cancelledAt.toISOString(),
            requestedBy: CancellationActor.GUEST,
            cancelledBy: CancellationActor.GUEST,
            reason: cancellationReason,
            action: getGuestCancellationAction(evaluation),
            refundExecution,
            evaluation,
          },
        },
      },
    });

    const persistedReservation = await tx.reservation.findUnique({
      where: {
        id: currentReservation.id,
      },
      include: {
        property: {
          select: {
            id: true,
            name: true,
            timezone: true,
            organizationId: true,
            distributionEnabled: true,
            distributionStatus: true,
          },
        },
      },
    });

    if (!persistedReservation) {
      throw new GuestCancellationError({
        code: "RESERVATION_NOT_FOUND",
        message: "Reservation not found.",
        statusCode: 404,
      });
    }

    if (cancellationUpdate.count === 0) {
      return {
        reservation: persistedReservation,
        didCancel: false,
      };
    }

    if (
      persistedReservation.property.distributionEnabled === true &&
      persistedReservation.property.distributionStatus === "ACTIVE"
    ) {
      const propertyTimezone =
        persistedReservation.property.timezone ?? "America/Puerto_Rico";

      await persistChannexAriReservationIntent({
        db: tx,
        organizationId: persistedReservation.property.organizationId,
        propertyId: persistedReservation.propertyId,
        reservationId: persistedReservation.id,
        previous: {
          checkIn: currentReservation.checkIn,
          checkOut: currentReservation.checkOut,
          status: "ACTIVE",
        },
        current: {
          checkIn: persistedReservation.checkIn,
          checkOut: persistedReservation.checkOut,
          status: "CANCELLED",
        },
        propertyTimezone,
        todayDateKey: formatInTimeZone(
          cancelledAt,
          propertyTimezone,
          "yyyy-MM-dd"
        ),
        now: cancelledAt,
      });
    }

    return {
      reservation: persistedReservation,
      didCancel: true,
    };
  });

  const updatedReservation = cancellationResult.reservation;

  if (!cancellationResult.didCancel) {
    await finalizeCancelledReservationOperationsSafe({
      reservationId: updatedReservation.id,
      cancelledAt: updatedReservation.cancelledAt ?? cancelledAt,
    });

    return {
      ok: true,
      ...serializeGuestCancellationPreview({
        reservation: updatedReservation,
        snapshot,
        evaluation,
        refundExecution,
      }),
    };
  }

  await reconcileReservation(
    updatedReservation.id
  );

  await finalizeCancelledReservationOperationsSafe({
    reservationId: updatedReservation.id,
    cancelledAt:
      updatedReservation.cancelledAt ??
      cancelledAt,
  });

  await sendGuestCancellationEmailSafe({
    reservation: updatedReservation,
    snapshot,
    evaluation,
    refundExecution,
  });

  await sendHostCancellationEmailSafe({
    reservation: updatedReservation,
    snapshot,
    evaluation,
    refundExecution,
  });

  return {
    ok: true,
    ...serializeGuestCancellationPreview({
      reservation: updatedReservation,
      snapshot,
      evaluation,
      refundExecution,
    }),
    distributionSyncResult: null,
  };
}

/** Recover only a committed guest cancellation with an unclaimed durable
 * operation record; no guest browser or token replay required. */
export async function finalizeManualStripeGuestCancellationOperations(reservationId:string,organizationId:string){
 const b=await prisma.reservation.findFirst({where:{id:reservationId,status:"CANCELLED",property:{organizationId}},
  include:{property:{select:{id:true,name:true,timezone:true,organizationId:true,distributionStatus:true}}}});
 if(!b||!await verifiedManualStripeLinkReservation(prisma,b,organizationId))return {ok:false};
 const state=await getManualStripeCancellationStatus(prisma,reservationId,organizationId);
 if(!state||state.actor!=="GUEST"||state.disposition==="APPROVAL_REQUIRED")return {ok:false};
 const evaluation=state.evaluation,snapshot=evaluation.policySnapshot,refundExecution=manualStripeRefundExecution(state,b.paymentState);
 await reconcileReservation(reservationId);
 await finalizeCancelledReservationOperationsSafe({reservationId,cancelledAt:b.cancelledAt});
 await sendGuestCancellationEmailSafe({reservation:b,snapshot,evaluation,refundExecution});
 await sendHostCancellationEmailSafe({reservation:b,snapshot,evaluation,refundExecution});
 return {ok:true};
}
