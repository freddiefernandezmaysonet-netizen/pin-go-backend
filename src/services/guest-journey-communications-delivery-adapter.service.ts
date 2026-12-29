import { DIRECT_PRECHECKIN_REASON, configuredDirectPrecheckinScope } from "./guest-journey-direct-precheckin-scope";
import { resolveCanaryResendTestMode } from "./guest-journey-canary-resend-test-mode.js";
import { deliveryAccountBindingEnabled, readDeliveryAccountKey } from "./message-delivery-account-binding.service";
import { resolvePrecheckinDirectBookingUrl } from "./precheckin-direct-booking-link.service.js";
import { formatPropertyArrivalLocation } from "./property-arrival-location.js";
import { guestAppActivationUrl } from "../channex-messaging/airbnb-access.policy.js";
import { isChannexGuestRegistrationExempt } from "./guest-registration-channel.policy";
import { retireAirbnbLegacyRetry } from "../channex-messaging/airbnb-access.service.js";
import { isOtaGuestExternalDeliveryBlocked } from "./ota-guest-external-messaging.policy.js";
import { createHash } from "node:crypto";
import { firstPrecheckinBlockReason } from "./guest-journey-communications-precheckin.policy";

import { PrismaClient, ReservationStatus } from "@prisma/client";

import { sendSms } from "../integrations/twilio/twilio.client";
import { configuredCanaryScope, type CanaryReceiptScope } from "./guest-journey-canary-receipt-scope";
import {
  getResendDeliveryAccountKey,
  sendDirectBookingGuestCancellationEmail,
  sendDirectBookingGuestConfirmation,
  sendDirectBookingHostCancellationNotification,
  sendDirectBookingHostNotification,
  sendGuestAccessPasscodeEmail,
  sendGuestPreCheckinEmail,
  sendGuestVerificationReminderEmail,
  sendManualReservationGuestCancellationEmail,
  sendManualReservationGuestConfirmation,
} from "../lib/mailer";
import { decryptAccessCode } from "./access-code-crypto.service";
import { buildGuestLink } from "./guestToken";
import { resolveGuestLanguage } from "./guest-language.service";
import { buildVerificationReminderSms } from "./guest-verification-reminder.service";
import { buildGuestPasscodeSmsBody } from "./messaging.service";
import { resolveOrganizationGuestReplyTo } from "./organization-guest-email.service";
import type {
  ClaimedCommunicationIntent,
  CommunicationCompletion,
} from "./guest-journey-communications-owner-runtime.service";

type DeliveryDependencies = {
  sendSms: typeof sendSms;
  sendEmail: (input: {
    prisma: PrismaClient;
    type: string;
    to: string;
    retryPayload: Record<string, unknown>;
    reservationId: string;
    organizationId: string;
    propertyId: string;
    canaryScope?: CanaryReceiptScope;
    directScope?: CanaryReceiptScope;
  }) => Promise<unknown>;
};

const GUEST_DESTINATION_TYPES = new Set([
  "DIRECT_BOOKING_GUEST_CONFIRMATION",
  "MANUAL_RESERVATION_GUEST_CONFIRMATION",
  "MANUAL_RESERVATION_GUEST_CANCELLATION",
  "DIRECT_BOOKING_GUEST_CANCELLATION",
  "GUEST_ACCESS_PASSCODE",
  "GUEST_VERIFICATION_REMINDER",
  "PRECHECKIN",
  "CHECKOUT",
]);

function clean(value: unknown): string {
  return String(value ?? "").trim();
}

function providerIdentifier(result: any): string | null {
  return [result?.sid, result?.data?.id, result?.providerMessageId, result?.id]
    .find((value): value is string => typeof value === "string" && value.trim().length > 0)?.trim() ?? null;
}

function parseEmailEnvelope(body: string): {
  type: string;
  retryPayload: Record<string, unknown>;
} | null {
  try {
    const parsed = JSON.parse(body);
    if (parsed?.kind !== "PIN_GO_EMAIL_DELIVERY") return null;
    const type = clean(parsed.type);
    if (!type) return null;
    const retryPayload = parsed.retryPayload &&
      typeof parsed.retryPayload === "object" &&
      !Array.isArray(parsed.retryPayload)
      ? parsed.retryPayload as Record<string, unknown>
      : {};
    return { type, retryPayload };
  } catch {
    return null;
  }
}

function hashEvidence(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value))
    .digest("hex");
}

function datesMatch(value: unknown, current: Date): boolean {
  if (value === null || value === undefined || value === "") return true;
  const parsed = new Date(String(value));
  return !Number.isNaN(parsed.getTime()) && parsed.getTime() === current.getTime();
}

async function sendEmailWithoutAccountEnvelope(input: {
  prisma: PrismaClient;
  type: string;
  to: string;
  retryPayload: Record<string, unknown>;
  reservationId: string;
  organizationId: string;
  propertyId: string;
  canaryScope?: CanaryReceiptScope;
    directScope?: CanaryReceiptScope;
}): Promise<unknown> {
  const payload = { ...input.retryPayload, to: input.to } as any;

  switch (input.type) {
    case "DIRECT_BOOKING_GUEST_CONFIRMATION":
      return sendDirectBookingGuestConfirmation(payload);
    case "DIRECT_BOOKING_HOST_NOTIFICATION":
      return sendDirectBookingHostNotification(payload);
    case "MANUAL_RESERVATION_GUEST_CONFIRMATION":
      return sendManualReservationGuestConfirmation(payload);
    case "MANUAL_RESERVATION_GUEST_CANCELLATION":
      return sendManualReservationGuestCancellationEmail(payload);
    case "DIRECT_BOOKING_GUEST_CANCELLATION":
      return sendDirectBookingGuestCancellationEmail(payload);
    case "DIRECT_BOOKING_HOST_CANCELLATION":
      return sendDirectBookingHostCancellationNotification(payload);
    case "PRECHECKIN": {
      const reservationNumber =
        clean(payload.reservationNumber);
      const propertyName =
        clean(payload.propertyName);
      const checkIn =
        new Date(String(payload.checkIn ?? ""));

      if (!reservationNumber) {
        throw new Error(
          "COMMUNICATION_PRECHECKIN_RESERVATION_NUMBER_MISSING"
        );
      }
      if (!propertyName) {
        throw new Error(
          "COMMUNICATION_PRECHECKIN_PROPERTY_NAME_MISSING"
        );
      }
      if (Number.isNaN(checkIn.getTime())) {
        throw new Error(
          "COMMUNICATION_PRECHECKIN_CHECKIN_INVALID"
        );
      }

      const replyTo =
        await resolveOrganizationGuestReplyTo(
          input.prisma,
          input.organizationId
        );

      const arrivalProperty = await input.prisma.property.findFirst({
        where: { id: input.propertyId, organizationId: input.organizationId },
        select: { complexName: true, unitNumber: true },
      });
      return sendGuestPreCheckinEmail({
        ...(configuredCanaryScope(process.env, "email", input.canaryScope, input.to)
          ? { canaryMessageLogId: input.canaryScope!.messageLogId } : {}),
        ...(configuredDirectPrecheckinScope(process.env,input.directScope) ? {directPrecheckinMessageLogId:input.directScope!.messageLogId} : {}),
        directBookingUrl: await resolvePrecheckinDirectBookingUrl(input.prisma, input.reservationId),
        arrivalLocation: formatPropertyArrivalLocation(arrivalProperty ?? {}, clean(payload.preferredLanguage)),
        to: input.to,
        replyTo: replyTo.email,
        reservationNumber,
        guestName:
          clean(payload.guestName) || null,
        propertyName,
        checkIn,
        propertyTimeZone:
          clean(payload.propertyTimeZone) ||
          null,
        address:
          clean(payload.address) || null,
        mapsLink:
          clean(payload.mapsLink) || null,
        verificationUrl:
          clean(payload.verificationUrl) ||
          null,
        preferredLanguage:
          clean(payload.preferredLanguage) ||
          null,
      });
    }
    case "GUEST_VERIFICATION_REMINDER": {
      const reservation = await input.prisma.reservation.findFirst({
        where: {
          id: input.reservationId,
          propertyId: input.propertyId,
          property: { organizationId: input.organizationId },
        },
        select: { guestToken: true },
      });
      if (!reservation?.guestToken) {
        throw new Error("COMMUNICATION_VERIFICATION_TOKEN_MISSING");
      }
      const verifyUrl = buildGuestLink(reservation.guestToken)
        .replace("/guest/access/", "/guest/verify/");
      return sendGuestVerificationReminderEmail({
        ...payload,
        verifyUrl,
      });
    }
    case "GUEST_ACCESS_PASSCODE": {
      const accessGrantId = clean(input.retryPayload.accessGrantId);
      if (!accessGrantId) {
        throw new Error("COMMUNICATION_ACCESS_GRANT_ID_MISSING");
      }
      const grant = await input.prisma.accessGrant.findFirst({
        where: {
          id: accessGrantId,
          reservationId: input.reservationId,
          reservation: {
            propertyId: input.propertyId,
            property: { organizationId: input.organizationId },
          },
        },
        include: {
          secureAccessCode: true,
          reservation: {
            include: { property: true },
          },
        },
      });
      if (!grant?.secureAccessCode?.accessCodeEnc || !grant.reservation) {
        throw new Error("COMMUNICATION_ACCESS_EVIDENCE_MISSING");
      }
      const replyTo = await resolveOrganizationGuestReplyTo(
        input.prisma,
        input.organizationId
      );
      return sendGuestAccessPasscodeEmail({
        guestAppUrl: guestAppActivationUrl(grant.reservation, new Date(), process.env),
        arrivalLocation: formatPropertyArrivalLocation(grant.reservation.property, grant.reservation.preferredLanguage),
        to: input.to,
        replyTo: replyTo.email,
        reservationNumber: grant.reservation.reservationNumber ?? "Pending",
        guestName: grant.reservation.guestName,
        propertyName: grant.reservation.property.name,
        passcode: decryptAccessCode(grant.secureAccessCode.accessCodeEnc),
        unlockKey: grant.unlockKey ?? "#",
        validFrom: grant.startsAt,
        validUntil: grant.endsAt,
        propertyTimeZone: grant.reservation.property.timezone,
        preferredLanguage: grant.reservation.preferredLanguage,
      });
    }
    default:
      throw new Error(`COMMUNICATION_EMAIL_TYPE_UNSUPPORTED:${input.type}`);
  }
}

async function defaultSendEmail(input: Parameters<typeof sendEmailWithoutAccountEnvelope>[0]): Promise<unknown> {
  let accountKey: string | null;
  if (input.directScope && (!configuredDirectPrecheckinScope(process.env,input.directScope) || !getResendDeliveryAccountKey())) throw Error("DIRECT_PRECHECKIN_RESEND_ACCOUNT_REQUIRED");
  if (input.canaryScope && process.env.GUEST_JOURNEY_CANARY_RESEND_TEST_MODE === "1") {
    if (input.type !== "PRECHECKIN" || !configuredCanaryScope(process.env, "email", input.canaryScope, input.to))
      throw Error("APMS_RESEND_QA_SCOPE_REQUIRED");
    const qa = resolveCanaryResendTestMode(process.env, input.canaryScope.messageLogId, input.to);
    if (!qa) throw Error("APMS_RESEND_QA_TEST_CONFIGURATION_INVALID");
    accountKey = qa.accountKey;
  } else {
    accountKey = deliveryAccountBindingEnabled() ? getResendDeliveryAccountKey() : null;
  }
  const result = await sendEmailWithoutAccountEnvelope(input);
  return accountKey && result && typeof result === "object"
    ? { ...result, deliveryAccountKey: accountKey } : result;
}

const DEFAULT_DEPENDENCIES: DeliveryDependencies = {
  sendSms,
  sendEmail: defaultSendEmail,
};

export type CommunicationDeliveryAdapterResult = {
  providerCalls: 0 | 1;
  completion: CommunicationCompletion;
};

export async function executeGuestJourneyCommunicationDeliveryAdapter(
  prisma: PrismaClient,
  claim: ClaimedCommunicationIntent,
  options: {
    now?: Date;
    providerTimeoutMs?: number;
    // Isolated first-send certification opts into delivery evidence and legacy
    // pre-check-in eligibility. Production composition does not enable this yet.
    firstSendContract?: "PRECHECKIN_DELIVERY_V1" | "PRECHECKIN_DIRECT_DELIVERY_V1";
  } = {},
  dependencies: DeliveryDependencies = DEFAULT_DEPENDENCIES
): Promise<CommunicationDeliveryAdapterResult> {
  if (
    claim.targetEngine !== "COMMUNICATIONS" ||
    !["REQUEST_COMMUNICATION", "REQUEST_COMMUNICATION_RETRY"].includes(claim.intentType)
  ) {
    throw new Error("GUEST_JOURNEY_COMMUNICATIONS_ADAPTER_CONTRACT_MISMATCH");
  }

  const bindAccount = deliveryAccountBindingEnabled();
  const now = new Date(options.now ?? new Date());
  const directFirst = options.firstSendContract === "PRECHECKIN_DIRECT_DELIVERY_V1";
  const firstSend = directFirst || options.firstSendContract === "PRECHECKIN_DELIVERY_V1";
  if (Number.isNaN(now.getTime())) {
    throw new Error("GUEST_JOURNEY_COMMUNICATIONS_ADAPTER_NOW_INVALID");
  }
  const providerTimeoutMs = options.providerTimeoutMs ?? 15_000;
  if (!Number.isSafeInteger(providerTimeoutMs) || providerTimeoutMs < 1) {
    throw new Error("GUEST_JOURNEY_COMMUNICATIONS_PROVIDER_TIMEOUT_INVALID");
  }

  const messageLogId = clean(claim.payload.messageLogId);
  const requestedType = clean(claim.payload.communicationType);
  const requestedChannel = clean(claim.payload.channel).toLowerCase();
  const deliveryProvider = requestedChannel === "sms" ? "twilio" : "resend";
  if (!messageLogId || !requestedType || !["email", "sms"].includes(requestedChannel)) {
    return {
      providerCalls: 0,
      completion: {
        kind: "WAITING_FOR_EVIDENCE",
        outcomeEvidenceFingerprint: claim.inputEvidenceFingerprint,
        errorCode: "COMMUNICATION_CORRELATION_EVIDENCE_MISSING",
        errorDetail: "A retry requires an exact messageLogId, communicationType and supported channel.",
        messageLogId: messageLogId || null,
        communicationType: requestedType || null,
        channel: requestedChannel || null,
      },
    };
  }

  const [reservation, message] = await Promise.all([
    prisma.reservation.findFirst({
      where: {
        id: claim.reservationId,
        propertyId: claim.propertyId,
        property: { organizationId: claim.organizationId },
      },
      select: {
        status: true,
        paymentState: true,
        createdAt: true,
        propertyId: true,
        externalRaw: true,
        source: true,
        externalProvider: true,
        externalId: true,
        guestEmail: true,
        guestPhone: true,
        checkIn: true,
        checkOut: true,
        cancelledAt: true,
        guestName: true,
        reservationNumber: true,
        preferredLanguage: true,
        guestToken: true,
        property: {
          select: {
            name: true,
            status: true,
            timezone: true,
          },
        },
      },
    }),
    prisma.messageLog.findFirst({
      where: {
        id: messageLogId,
        reservationId: claim.reservationId,
        propertyId: claim.propertyId,
        organizationId: claim.organizationId,
        communicationType: requestedType,
        channel: requestedChannel,
      },
    }),
  ]);

  if (!reservation || !message) {
    throw new Error("COMMUNICATION_SCOPE_OR_MESSAGE_MISMATCH");
  }

  if (firstSend && (requestedType !== "PRECHECKIN" || claim.intentType !== "REQUEST_COMMUNICATION")) {
    throw new Error("COMMUNICATION_FIRST_SEND_CONTRACT_MISMATCH");
  }
  const pendingReceipt = (providerCalls: 0 | 1, reason: string): CommunicationDeliveryAdapterResult => ({
    providerCalls,
    completion: {
      kind: "WAITING_FOR_EVIDENCE", messageLogId, communicationType: requestedType, channel: requestedChannel,
      outcomeEvidenceFingerprint: hashEvidence({ messageLogId, reason }),
      errorCode: reason, errorDetail: "First-send completion requires current eligibility and a correlated delivery receipt; no blind replay.",
    },
  });
  const directScope = directFirst ? {messageLogId, organizationId:claim.organizationId, propertyId:claim.propertyId, reservationId:claim.reservationId} : undefined;
  if (directFirst && (!configuredDirectPrecheckinScope(process.env, directScope) || !bindAccount)) {
    return pendingReceipt(0,"COMMUNICATION_DIRECT_FIRST_SEND_OUTSIDE_SCOPE");
  }
  if (directFirst) {
    const intent = await prisma.guestJourneyCoordinationIntent.findFirst({where:{id:claim.intentId,reservationId:claim.reservationId,
      reasonCode:DIRECT_PRECHECKIN_REASON,status:"CLAIMED",leaseToken:claim.leaseToken},select:{id:true}});
    const owned = await prisma.messageDispatchLog.findFirst({where:{reservationId:claim.reservationId,type:"PRECHECKIN",channel:requestedChannel,status:"E7_OWNED"},select:{id:true}});
    if (!intent || !owned) return pendingReceipt(0,"COMMUNICATION_DIRECT_FIRST_SEND_OWNERSHIP_MISSING");
    if (hashEvidence({id:message.id,body:message.body,checkIn:reservation.checkIn,checkOut:reservation.checkOut}) !== claim.inputEvidenceFingerprint)
      return pendingReceipt(0,"COMMUNICATION_DIRECT_FIRST_SEND_DATES_CHANGED");
  }
  if (firstSend && !directFirst && dependencies === DEFAULT_DEPENDENCIES) {
    const approvedRecipient = requestedChannel === "sms"
      ? process.env.GUEST_JOURNEY_CANARY_SMS
      : process.env.GUEST_JOURNEY_CANARY_EMAIL;
    if (!approvedRecipient || approvedRecipient !== message.to ||
        claim.organizationId !== process.env.GUEST_JOURNEY_CANARY_ORGANIZATION_ID ||
        claim.propertyId !== process.env.GUEST_JOURNEY_CANARY_PROPERTY_ID ||
        claim.reservationId !== process.env.GUEST_JOURNEY_CANARY_RESERVATION_ID) {
      return pendingReceipt(0, "COMMUNICATION_FIRST_SEND_OUTSIDE_CANARY");
    }
  }
  if (firstSend) {
    const blocked = firstPrecheckinBlockReason(reservation, requestedChannel as "email" | "sms", now, !directFirst && dependencies === DEFAULT_DEPENDENCIES);
    if (blocked) return pendingReceipt(0, `COMMUNICATION_FIRST_SEND_${blocked}`);
  }

  // A guest OTA's operational email/SMS belongs to Channex. This fence also
  // retires pre-existing E7 queues; never send them through Twilio/Resend.
  const otaOperationalType = ["PRECHECKIN", "CHECKOUT", "GUEST_ACCESS_PASSCODE"].includes(requestedType);
  if (otaOperationalType &&
      isOtaGuestExternalDeliveryBlocked(reservation, requestedChannel as "sms" | "email") &&
      ["APMS_PENDING", "FAILED", "FAILED_FINAL"].includes(message.status ?? "")) {
    await prisma.messageLog.updateMany({
      where: { id: message.id, status: message.status },
      data: { status: "OBSOLETE", error: "OTA_GUEST_EXTERNAL_MESSAGING_BLOCKED" },
    });
    return { providerCalls: 0, completion: {
      kind: "SUCCEEDED",
      outcomeEvidenceFingerprint: hashEvidence({ messageLogId, status: "OBSOLETE", owner: "CHANNEX" }),
      messageLogId, communicationType: requestedType, channel: requestedChannel,
      deliveryStatus: "OBSOLETE",
    } };
  }

  if (["APMS_PENDING", "FAILED", "FAILED_FINAL"].includes(message.status ?? "") &&
      await retireAirbnbLegacyRetry(prisma, message)) {
    return { providerCalls: 0, completion: {
      kind: "SUCCEEDED", outcomeEvidenceFingerprint: hashEvidence({ messageLogId, status: "OBSOLETE", owner: "AIRBNB" }),
      messageLogId, communicationType: requestedType, channel: requestedChannel, deliveryStatus: "OBSOLETE",
    } };
  }

  if (message.status === "SENT") {
    if (firstSend) return pendingReceipt(0, "COMMUNICATION_DELIVERY_RECEIPT_REQUIRED");
    return {
      providerCalls: 0,
      completion: {
        kind: "SUCCEEDED",
        outcomeEvidenceFingerprint: hashEvidence({
          messageLogId,
          status: "SENT",
          providerMessageId: message.providerMessageId ?? null,
        }),
        messageLogId,
        communicationType: requestedType,
        channel: requestedChannel,
        deliveryStatus: "SENT",
      },
    };
  }

  if (message.status === "E7_SENDING") {
    return {
      providerCalls: 0,
      completion: {
        kind: "WAITING_FOR_EVIDENCE",
        outcomeEvidenceFingerprint: hashEvidence({ messageLogId, status: message.status }),
        errorCode: "COMMUNICATION_PROVIDER_OUTCOME_UNKNOWN",
        errorDetail: "A previous fenced attempt reached the provider boundary; automatic replay is blocked to prevent duplicates.",
        messageLogId,
        communicationType: requestedType,
        channel: requestedChannel,
      },
    };
  }

  if (clean(message.status).toUpperCase() === "FAILED_FINAL") {
    return {
      providerCalls: 0,
      completion: {
        kind: "RETRYABLE",
        outcomeEvidenceFingerprint: hashEvidence({ messageLogId, status: message.status }),
        errorCode: "COMMUNICATION_LEGACY_FINAL_FAILURE",
        errorDetail: "The legacy retry worker marked this delivery final; E7 will escalate without replaying it.",
        messageLogId,
        communicationType: requestedType,
        channel: requestedChannel,
      },
    };
  }

  const normalizedMessageStatus = clean(message.status).toUpperCase();
  const expectedOwnedStatus =
    claim.intentType === "REQUEST_COMMUNICATION"
      ? "APMS_PENDING"
      : "FAILED";

  if (normalizedMessageStatus !== expectedOwnedStatus) {
    return {
      providerCalls: 0,
      completion: {
        kind: "WAITING_FOR_EVIDENCE",
        outcomeEvidenceFingerprint: hashEvidence({ messageLogId, status: message.status }),
        errorCode:
          claim.intentType === "REQUEST_COMMUNICATION"
            ? "COMMUNICATION_NOT_PENDING"
            : "COMMUNICATION_NOT_RETRYABLE",
        errorDetail:
          `The correlated message has status ${message.status ?? "UNKNOWN"}; ${claim.intentType} requires ${expectedOwnedStatus}.`,
        messageLogId,
        communicationType: requestedType,
        channel: requestedChannel,
      },
    };
  }

  const envelope = requestedChannel === "email" ? parseEmailEnvelope(message.body) : null;
  if (requestedChannel === "email" && (!envelope || envelope.type !== requestedType)) {
    throw new Error("COMMUNICATION_EMAIL_ENVELOPE_MISMATCH");
  }
  const retryPayload = envelope?.retryPayload ?? {};

  const cancellationMessage = requestedType.includes("CANCELLATION");
  const reservationCancelled = reservation.status === ReservationStatus.CANCELLED || Boolean(reservation.cancelledAt);
  const obsolete =
    (requestedType === "GUEST_VERIFICATION_REMINDER" && isChannexGuestRegistrationExempt(reservation)) ||
    (reservationCancelled && !cancellationMessage) ||
    (!reservationCancelled && cancellationMessage) ||
    !datesMatch(retryPayload.checkIn, reservation.checkIn) ||
    !datesMatch(retryPayload.checkOut, reservation.checkOut) ||
    (requestedType === "PRECHECKIN" && now >= reservation.checkIn && !firstSend) ||
    (requestedType === "CHECKOUT" && now < reservation.checkOut);

  if (obsolete) {
    await prisma.messageLog.updateMany({
      where: { id: message.id, status: message.status },
      data: {
        status: "OBSOLETE",
        error: "Superseded by current reservation evidence",
      },
    });
    return {
      providerCalls: 0,
      completion: {
        kind: "SUCCEEDED",
        outcomeEvidenceFingerprint: hashEvidence({ messageLogId, status: "OBSOLETE" }),
        messageLogId,
        communicationType: requestedType,
        channel: requestedChannel,
        deliveryStatus: "OBSOLETE",
      },
    };
  }

  if (GUEST_DESTINATION_TYPES.has(requestedType)) {
    const expectedDestination = requestedChannel === "email"
      ? clean(reservation.guestEmail).toLowerCase()
      : clean(reservation.guestPhone);
    const actualDestination = requestedChannel === "email"
      ? clean(message.to).toLowerCase()
      : clean(message.to);
    if (!expectedDestination || expectedDestination !== actualDestination) {
      throw new Error("COMMUNICATION_RECIPIENT_CHANGED_OR_INVALID");
    }
  }

  const fenced = await prisma.messageLog.updateMany({
    where: {
      id: message.id,
      status: message.status,
      retryCount: message.retryCount,
    },
    data: { status: "E7_SENDING" },
  });
  if (fenced.count !== 1) {
    throw new Error("COMMUNICATION_DELIVERY_FENCE_LOST");
  }

  const currentReservation = await prisma.reservation.findFirst({
    where: {
      id: claim.reservationId,
      propertyId: claim.propertyId,
      property: { organizationId: claim.organizationId },
    },
    select: {
      status: true,
      paymentState: true,
      createdAt: true,
      propertyId: true,
      property: {select: {status: true}},
      externalRaw: true,
      source: true,
      externalProvider: true,
      externalId: true,
      cancelledAt: true,
      guestEmail: true,
      guestPhone: true,
      checkIn: true,
      checkOut: true,
    },
  });
  if (!currentReservation) {
    await prisma.messageLog.updateMany({
      where: { id: message.id, status: "E7_SENDING" },
      data: { status: "FAILED", error: "Tenant canary changed before provider call" },
    });
    throw new Error("COMMUNICATION_CANARY_CHANGED_BEFORE_SEND");
  }
  if (firstSend) {
    const blocked = firstPrecheckinBlockReason(currentReservation, requestedChannel as "email" | "sms", now, !directFirst && dependencies === DEFAULT_DEPENDENCIES);
    if (blocked) {
      const restored = await prisma.messageLog.updateMany({ where: { id: message.id, status: "E7_SENDING" },
        data: { status: "APMS_PENDING", error: `COMMUNICATION_FIRST_SEND_${blocked}` } });
      if (restored.count !== 1) throw new Error("COMMUNICATION_FIRST_SEND_FENCE_LOST");
      return pendingReceipt(0, `COMMUNICATION_FIRST_SEND_${blocked}`);
    }
  }
  const currentCancelled =
    currentReservation.status === ReservationStatus.CANCELLED ||
    Boolean(currentReservation.cancelledAt);
  const currentDestination = requestedChannel === "email"
    ? clean(currentReservation.guestEmail).toLowerCase()
    : clean(currentReservation.guestPhone);
  const originalDestination = requestedChannel === "email"
    ? clean(message.to).toLowerCase()
    : clean(message.to);
  const changedBeforeSend =
    (requestedType === "GUEST_VERIFICATION_REMINDER" && isChannexGuestRegistrationExempt(currentReservation)) ||
    (otaOperationalType && isOtaGuestExternalDeliveryBlocked(currentReservation, requestedChannel as "sms" | "email")) ||
    currentReservation.checkIn.getTime() !== reservation.checkIn.getTime() ||
    currentReservation.checkOut.getTime() !== reservation.checkOut.getTime() ||
    currentCancelled !== reservationCancelled ||
    (GUEST_DESTINATION_TYPES.has(requestedType) &&
      currentDestination !== originalDestination);
  if (changedBeforeSend) {
    await prisma.messageLog.updateMany({
      where: { id: message.id, status: "E7_SENDING" },
      data: {
        status: "OBSOLETE",
        error: "Reservation or recipient changed before provider call",
      },
    });
    return {
      providerCalls: 0,
      completion: {
        kind: "SUCCEEDED",
        outcomeEvidenceFingerprint: hashEvidence({ messageLogId, status: "OBSOLETE" }),
        messageLogId,
        communicationType: requestedType,
        channel: requestedChannel,
        deliveryStatus: "OBSOLETE",
      },
    };
  }

  let smsBody = message.body;
  if (requestedChannel === "sms" && requestedType === "GUEST_ACCESS_PASSCODE") {
    const accessGrantId = clean(message.accessGrantId);
    const grant = accessGrantId
      ? await prisma.accessGrant.findFirst({
          where: {
            id: accessGrantId,
            reservationId: claim.reservationId,
            reservation: {
              propertyId: claim.propertyId,
              property: { organizationId: claim.organizationId },
            },
          },
          include: {
            secureAccessCode: true,
            reservation: {
              include: { property: true },
            },
          },
        })
      : null;
    if (!grant?.secureAccessCode?.accessCodeEnc || !grant.reservation) {
      throw new Error("COMMUNICATION_ACCESS_EVIDENCE_MISSING");
    }
    smsBody = buildGuestPasscodeSmsBody({
      arrivalLocation: formatPropertyArrivalLocation(grant.reservation.property, grant.reservation.preferredLanguage),
      guestName: grant.reservation.guestName,
      code: decryptAccessCode(grant.secureAccessCode.accessCodeEnc),
      validFrom: grant.startsAt,
      validUntil: grant.endsAt,
      ...(grant.reservation.property.timezone
        ? { timezone: grant.reservation.property.timezone }
        : {}),
      language: resolveGuestLanguage(grant.reservation.preferredLanguage),
    });
  } else if (
    requestedChannel === "sms" &&
    requestedType === "GUEST_VERIFICATION_REMINDER"
  ) {
    if (!reservation.guestToken) {
      throw new Error("COMMUNICATION_VERIFICATION_TOKEN_MISSING");
    }
    smsBody = buildVerificationReminderSms({
      guestName: reservation.guestName,
      propertyName: reservation.property.name,
      reservationNumber: reservation.reservationNumber ?? "Pending",
      verificationUrl: buildGuestLink(reservation.guestToken)
        .replace("/guest/access/", "/guest/verify/"),
      language: resolveGuestLanguage(reservation.preferredLanguage),
    });
  } else if (
    requestedChannel === "sms" &&
    /FAILED BEFORE LOG BODY|\*{4}/i.test(smsBody)
  ) {
    throw new Error("COMMUNICATION_SMS_BODY_NOT_REPLAYABLE");
  }

  let providerResult: any;
  const dispatchRetryCount = message.retryCount;
  let timedOut = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const canaryScope = firstSend && !directFirst ? {messageLogId: message.id, organizationId: claim.organizationId,
      propertyId: claim.propertyId, reservationId: claim.reservationId} : undefined;
    const providerPromise = requestedChannel === "sms"
      ? dependencies.sendSms(message.to, smsBody, canaryScope, directScope)
      : dependencies.sendEmail({
          prisma,
          type: requestedType,
          to: message.to,
          retryPayload,
          reservationId: claim.reservationId,
          organizationId: claim.organizationId,
          propertyId: claim.propertyId,
          ...(canaryScope ? {canaryScope} : {}),
          ...(directScope ? {directScope} : {}),
        });
    // A late acknowledgement is acceptance evidence, never proof of delivery.
    // Keep the send fence until receipt reconciliation can establish the result.
    void providerPromise.then(async result => {
      if (!timedOut) return;
      const id = providerIdentifier(result);
      if (!id) return;
      const persisted = await prisma.messageLog.updateMany({
        where: {
          id: message.id, organizationId: claim.organizationId, propertyId: claim.propertyId,
          reservationId: claim.reservationId, status: "E7_SENDING", providerMessageId: null,
          retryCount: { in: [dispatchRetryCount, dispatchRetryCount + 1] },
        },
        data: { providerMessageId: id, provider: deliveryProvider, providerAccountKey: bindAccount ? readDeliveryAccountKey(deliveryProvider, result) : null },
      });
      if (persisted.count !== 1) {
        console.warn("COMMUNICATION_LATE_ACK_FENCE_LOST", { messageLogId, intentId: claim.intentId });
      }
    }, () => {}).catch(() => {
      console.error("COMMUNICATION_LATE_ACK_PERSISTENCE_FAILED", { messageLogId, intentId: claim.intentId });
    });
    providerResult = await Promise.race([
      providerPromise,
      new Promise((_, reject) => {
        deadline = setTimeout(() => {
          timedOut = true;
          reject(new Error("COMMUNICATION_PROVIDER_TIMEOUT"));
        }, providerTimeoutMs);
      }),
    ]);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    await prisma.messageLog.updateMany({
      where: { id: message.id, status: "E7_SENDING" },
      data: {
        status: directFirst || detail === "COMMUNICATION_PROVIDER_TIMEOUT" ? "E7_SENDING" : "FAILED",
        retryCount: { increment: 1 },
        error: detail,
      },
    });
    if (directFirst || detail === "COMMUNICATION_PROVIDER_TIMEOUT") {
      return {
        providerCalls: 1,
        completion: {
          kind: "WAITING_FOR_EVIDENCE",
          outcomeEvidenceFingerprint: hashEvidence({ messageLogId, status: "E7_SENDING" }),
          errorCode: "COMMUNICATION_PROVIDER_OUTCOME_UNKNOWN",
          errorDetail: "The provider timed out after accepting the request boundary; replay is blocked to prevent duplicates.",
          messageLogId,
          communicationType: requestedType,
          channel: requestedChannel,
        },
      };
    }
    throw error;
  } finally {
    clearTimeout(deadline);
  }

  const providerMessageId = providerIdentifier(providerResult);
  if (!providerMessageId) {
    const uncertain = await prisma.messageLog.updateMany({
      where: { id: message.id, status: "E7_SENDING" },
      data: {
        retryCount: { increment: 1 },
        error: "COMMUNICATION_PROVIDER_ACK_MISSING",
      },
    });
    if (uncertain.count !== 1) {
      throw new Error("COMMUNICATION_DELIVERY_RESULT_PERSISTENCE_LOST");
    }
    return {
      providerCalls: 1,
      completion: {
        kind: "WAITING_FOR_EVIDENCE",
        outcomeEvidenceFingerprint: hashEvidence({ messageLogId, status: "E7_SENDING", reason: "ACK_MISSING" }),
        errorCode: "COMMUNICATION_PROVIDER_ACK_MISSING",
        errorDetail: "The provider returned no valid message identifier; acceptance is uncertain and automatic replay is blocked.",
        messageLogId,
        communicationType: requestedType,
        channel: requestedChannel,
      },
    };
  }
  const persisted = await prisma.messageLog.updateMany({
    where: { id: message.id, status: "E7_SENDING" },
    data: {
      status: firstSend || (bindAccount && !readDeliveryAccountKey(deliveryProvider, providerResult)) ? "E7_SENDING" : "SENT",
      providerMessageId,
      provider: deliveryProvider,
      providerAccountKey: bindAccount ? readDeliveryAccountKey(deliveryProvider, providerResult) : null,
      retryCount: { increment: 1 },
      error: null,
    },
  });
  if (persisted.count !== 1) {
    throw new Error("COMMUNICATION_DELIVERY_RESULT_PERSISTENCE_LOST");
  }

  if (bindAccount && !readDeliveryAccountKey(deliveryProvider, providerResult)) {
    return pendingReceipt(1, "COMMUNICATION_PROVIDER_ACCOUNT_UNCONFIRMED");
  }
  if (firstSend) return pendingReceipt(1, "COMMUNICATION_DELIVERY_RECEIPT_REQUIRED");

  return {
    providerCalls: 1,
    completion: {
      kind: "SUCCEEDED",
      outcomeEvidenceFingerprint: hashEvidence({
        messageLogId,
        status: "SENT",
        providerMessageId: providerMessageId ?? null,
      }),
      messageLogId,
      communicationType: requestedType,
      channel: requestedChannel,
      deliveryStatus: "SENT",
    },
  };
}
