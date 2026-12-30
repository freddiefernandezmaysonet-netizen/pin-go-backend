import { GUEST_ARRIVAL_LEAD_MS } from "./guest-arrival-window.js";
import { resolvePrecheckinDirectBookingUrl } from "./precheckin-direct-booking-link.service.js";
import { formatPropertyArrivalLocation } from "./property-arrival-location.js";
import { isChannexGuestRegistrationExempt } from "./guest-registration-channel.policy";
import { deliverOtaOperationalCommunication } from "../channex-messaging/ota-operational-guest.service.js";
import { isOtaGuestExternalDeliveryBlocked } from "./ota-guest-external-messaging.policy.js";
import { isGuestOperationalSmsEligible } from "./guest-journey-access-communications-bridge.policy.js";
import { PrismaClient } from "@prisma/client";
import { sendSms } from "../integrations/twilio/twilio.client";
import {
  getGuestIntlLocale,
  resolveGuestLanguage,
  type GuestLanguage,
} from "./guest-language.service";
import { sendLoggedEmail } from "./email-delivery.service";
import { resolveOrganizationGuestReplyTo } from "./organization-guest-email.service";
import {
  getGuestPreCheckinEmailSubject,
  sendGuestPreCheckinEmail,
} from "../lib/mailer";

function getPublicApiUrl() {
  return String(
    process.env.PUBLIC_API_BASE_URL ??
      process.env.API_BASE_URL ??
      "http://localhost:3000"
  )
    .trim()
    .replace(/\/+$/, "");
}

export function buildGuestVerificationUrl(token: string) {
  return (
    `${getPublicApiUrl()}/guest/verify/` +
    encodeURIComponent(token)
  );
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;

  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function hasValidCoordinates(
  latitude: unknown,
  longitude: unknown
): boolean {
  const lat = toNumber(latitude);
  const lng = toNumber(longitude);

  if (lat === null || lng === null) return false;
  if (lat < -90 || lat > 90) return false;
  if (lng < -180 || lng > 180) return false;

  return true;
}

export function buildGoogleMapsLink(input: {
  latitude?: unknown;
  longitude?: unknown;
  address1?: string | null;
  city?: string | null;
  region?: string | null;
  country?: string | null;
}): { address: string | null; mapsLink: string | null } {
  const isPuertoRico =
    String(input.region ?? "").toLowerCase().includes("puerto rico") ||
    String(input.country ?? "").toLowerCase() === "puerto rico";

  const formattedAddress = String(input.address1 ?? "").trim();

  const fallbackAddressParts = [
    input.city,
    input.region,
    isPuertoRico ? null : input.country,
  ]
    .filter(Boolean)
    .map((part) => String(part).trim())
    .filter(Boolean);

  const address =
    formattedAddress ||
    (fallbackAddressParts.length > 0
      ? fallbackAddressParts.join(", ")
      : null);

  const lat =
    input.latitude === null ||
    input.latitude === undefined ||
    input.latitude === ""
      ? null
      : Number(input.latitude);

  const lng =
    input.longitude === null ||
    input.longitude === undefined ||
    input.longitude === ""
      ? null
      : Number(input.longitude);

  if (hasValidCoordinates(lat, lng)) {
    return {
      address,
      mapsLink: `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`,
    };
  }

  if (address) {
    return {
      address,
      mapsLink: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
        address
      )}`,
    };
  }

  return {
    address: null,
    mapsLink: null,
  };
}

export function shouldIncludePreCheckinVerification(input: {
  externalProvider?: string | null;
  externalId?: string | null;
  guestToken?: string | null;
  verificationStatus?: string | null;
  guestAgreementSnapshot?: unknown;
}): boolean {
  if (isChannexGuestRegistrationExempt(input)) return false;
  const guestAgreementSnapshot =
    input.guestAgreementSnapshot &&
    typeof input.guestAgreementSnapshot === "object" &&
    !Array.isArray(input.guestAgreementSnapshot)
      ? (input.guestAgreementSnapshot as Record<string, unknown>)
      : null;

  const identityVerificationRequired =
    guestAgreementSnapshot?.requiresIdentityVerification !== false;

  const verificationStatus = String(input.verificationStatus ?? "")
    .trim()
    .toUpperCase();

  const guestToken = String(input.guestToken ?? "").trim();

  return (
    Boolean(guestToken) &&
    identityVerificationRequired &&
    verificationStatus !== "COMPLETED" &&
    verificationStatus !== "NOT_REQUIRED"
  );
}

function toGsmSafeText(value: unknown, maxLength: number) {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[–—]/g, "-")
    .replace(/`/g, "'")
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

export function buildPreCheckinMessage(input: {
  guestName?: string | null;
  propertyName: string;
  checkInTime: string;
  arrivalLocation?: string | null;
  address: string | null;
  mapsLink: string | null;
  verifyLink: string | null;
  language: GuestLanguage;
  arrivalStarted?: boolean;
}) {
  const isSpanish = input.language === "es";
  const propertyName =
    toGsmSafeText(input.propertyName, 32) ||
    (isSpanish ? "la propiedad" : "the property");
  const checkInTime = toGsmSafeText(input.checkInTime, 40);
  const location = input.mapsLink
    ? String(input.mapsLink).trim()
    : toGsmSafeText(input.address, 80);
  const verifyLink = input.verifyLink
    ? String(input.verifyLink).trim()
    : null;

  const parts: string[] = [
    input.arrivalStarted
      ? (isSpanish ? `Pin&Go: Informacion de llegada a ${propertyName}.` : `Pin&Go: Arrival details for ${propertyName}.`)
      : isSpanish
      ? `Pin&Go: Check-in ${checkInTime} en ${propertyName}.`
      : `Pin&Go: Check-in ${checkInTime} at ${propertyName}.`,
  ];

  if (input.arrivalLocation) parts.push(input.arrivalLocation);

  if (location) {
    parts.push(
      isSpanish
        ? `Ubicacion: ${location}`
        : `Location: ${location}`
    );
  }

  if (verifyLink) {
    parts.push(
      isSpanish
        ? `Verificacion requerida: ${verifyLink}`
        : `Verification required: ${verifyLink}`
    );
  } else {
    parts.push(isSpanish ? "Te esperamos." : "See you soon.");
  }

  return parts.join(" ");
}

export async function sendPreCheckinEmail(
  prisma: PrismaClient,
  reservationId: string
) {
  const routed = await deliverOtaOperationalCommunication(prisma, reservationId, "PRECHECKIN");
  if (routed) return routed;
  if (process.env.GUEST_JOURNEY_CANARY_EXECUTE === "1" &&
      process.env.GUEST_JOURNEY_CANARY_RESERVATION_ID === reservationId) {
    return { ok: true, skipped: true, status: "E7_OWNED" as const };
  }
  const existing = await prisma.messageDispatchLog.findFirst({
    where: {
      reservationId,
      type: "PRECHECKIN",
      channel: "email",
      status: { in: ["SENT", "E7_OWNED", "LEGACY_IN_FLIGHT"] },
    },
  });

  if (existing) {
    return { ok: true, skipped: true, status: existing.status };
  }

  const r = await prisma.reservation.findUnique({
    where: { id: reservationId },
    select: {
      id: true,
      reservationNumber: true,
      guestName: true,
      guestEmail: true,
      preferredLanguage: true,
      guestToken: true,
      guestAgreementSnapshot: true,
      source: true,
      externalProvider: true,
      externalId: true,
      verificationStatus: true,
      checkIn: true,
      property: {
        select: {
          id: true,
          organizationId: true,
          name: true,
          timezone: true,
          complexName: true,
          unitNumber: true,
          address1: true,
          city: true,
          region: true,
          country: true,
          latitude: true,
          longitude: true,
        },
      },
    },
  });

  if (r && isOtaGuestExternalDeliveryBlocked(r, "email")) {
    return { ok: true, skipped: true, status: "SKIPPED" as const, reason: "OTA_GUEST_EXTERNAL_MESSAGING_BLOCKED" };
  }

  if (!r || !r.guestEmail) {
    return {
      ok: false,
      skipped: true,
      status: "SKIPPED" as const,
      error: "Missing guestEmail",
    };
  }

  const reservationNumber =
    r.reservationNumber ?? "Pending";
  const propertyName =
    r.property?.name ?? "your property";
  const language =
    resolveGuestLanguage(r.preferredLanguage);

  const verificationNeeded =
    shouldIncludePreCheckinVerification({
      guestToken: r.guestToken,
      verificationStatus: r.verificationStatus,
      externalProvider: r.externalProvider,
      externalId: r.externalId,
      guestAgreementSnapshot:
        r.guestAgreementSnapshot,
    });

  const verificationUrl =
    verificationNeeded && r.guestToken
      ? buildGuestVerificationUrl(r.guestToken)
      : null;

  const { address, mapsLink } =
    buildGoogleMapsLink({
      latitude: r.property?.latitude,
      longitude: r.property?.longitude,
      address1: r.property?.address1,
      city: r.property?.city,
      region: r.property?.region,
      country: r.property?.country,
    });

  const subject =
    getGuestPreCheckinEmailSubject({
      reservationNumber,
      preferredLanguage:
        r.preferredLanguage,
    });

  const legacyFence = process.env.GUEST_JOURNEY_DIRECT_PRECHECKIN_RECEIPTS_ENABLED === "1"
    ? await (await import("./guest-journey-direct-precheckin-legacy-fence.service.js")).claimLegacyDirectPrecheckin(prisma,reservationId,"email")
    : {allowed:true,fenced:false};
  if (!legacyFence.allowed) return {ok:true,skipped:true,status:"E7_OWNED" as const};
  return sendLoggedEmail({
    legacyPrecheckinFence: legacyFence.fenced,
    prisma,
    type: "PRECHECKIN",
    to: r.guestEmail,
    subject,
    reservationId: r.id,
    propertyId: r.property?.id ?? null,
    organizationId:
      r.property?.organizationId ?? null,
    retryPayload: {
      reservationNumber,
      guestName: r.guestName,
      propertyName,
      checkIn: r.checkIn.toISOString(),
      propertyTimeZone:
        r.property?.timezone ?? null,
      arrivalLocation: formatPropertyArrivalLocation(r.property, language),
      address,
      mapsLink,
      verificationUrl,
      preferredLanguage: language,
    },
    send: async () => {
      const replyTo =
        r.property?.organizationId
          ? await resolveOrganizationGuestReplyTo(
              prisma,
              r.property.organizationId
            )
          : null;

      return sendGuestPreCheckinEmail({
        directBookingUrl: await resolvePrecheckinDirectBookingUrl(prisma, r.id),
        to: r.guestEmail!,
        replyTo: replyTo?.email ?? null,
        reservationNumber,
        guestName: r.guestName,
        propertyName,
        checkIn: r.checkIn,
        propertyTimeZone:
          r.property?.timezone ?? null,
        arrivalLocation: formatPropertyArrivalLocation(r.property, language),
        address,
        mapsLink,
        verificationUrl,
        preferredLanguage:
          r.preferredLanguage,
      });
    },
  });
}

export async function sendPreCheckinSms(
  prisma: PrismaClient,
  reservationId: string,
  now: Date = new Date()
) {
  const routed = await deliverOtaOperationalCommunication(prisma, reservationId, "PRECHECKIN");
  if (routed) return routed;
  if (process.env.GUEST_JOURNEY_CANARY_EXECUTE === "1" &&
      process.env.GUEST_JOURNEY_CANARY_RESERVATION_ID === reservationId) {
    return { ok: true, skipped: true, status: "E7_OWNED" as const };
  }
  let retryBody: string | null = null;
  let legacyFenced = false;
  let legacyClaimPending = false;
  try {
    const existing = await prisma.messageDispatchLog.findFirst({
      where: {
        reservationId,
        type: "PRECHECKIN",
        channel: "sms",
        status: { in: ["SENT", "E7_OWNED", "LEGACY_IN_FLIGHT"] },
      },
    });

    if (existing) {
      return { ok: true, skipped: true };
    }

    const r = await prisma.reservation.findUnique({
      where: { id: reservationId },
      select: {
        id: true,
        guestName: true,
        guestPhone: true,
        preferredLanguage: true,
        guestToken: true,
        guestAgreementSnapshot: true,
        source: true,
        externalProvider: true,
        externalId: true,
        verificationStatus: true,
        checkIn: true,
        checkOut: true,
        status: true,
        paymentState: true,
        cancelledAt: true,
        externalRaw: true,
        property: {
          select: {
            id: true,
            organizationId: true,
            name: true,
            timezone: true,
            complexName: true,
            unitNumber: true,
            address1: true,
            city: true,
            region: true,
            country: true,
            latitude: true,
            longitude: true,
          },
        },
      },
    });

    if (r && isOtaGuestExternalDeliveryBlocked(r, "sms")) {
      return { ok: true, skipped: true, reason: "OTA_GUEST_EXTERNAL_MESSAGING_BLOCKED" };
    }

    if (!r || !r.guestPhone) {
      return { ok: false, skipped: true, error: "Missing guestPhone" };
    }
    if (r.status !== "ACTIVE" || r.cancelledAt || r.paymentState !== "PAID" || now >= r.checkOut || r.checkIn.getTime() - now.getTime() > GUEST_ARRIVAL_LEAD_MS) {
      return { ok: true, skipped: true, reason: "PRECHECKIN_SMS_NOT_DUE" };
    }
    if (!isGuestOperationalSmsEligible(r)) {
      return { ok: true, skipped: true, reason: "SMS_CONSENT_NOT_GRANTED" };
    }

    const propertyName = r.property?.name ?? "your property";

    const verificationNeeded = shouldIncludePreCheckinVerification({
      guestToken: r.guestToken,
      verificationStatus: r.verificationStatus,
      externalProvider: r.externalProvider,
      externalId: r.externalId,
      guestAgreementSnapshot: r.guestAgreementSnapshot,
    });

    const verifyLink = verificationNeeded && r.guestToken
      ? buildGuestVerificationUrl(r.guestToken)
      : null;

    const { address, mapsLink } = buildGoogleMapsLink({
      latitude: r.property?.latitude,
      longitude: r.property?.longitude,
      address1: r.property?.address1,
      city: r.property?.city,
      region: r.property?.region,
      country: r.property?.country,
    });

    const language = resolveGuestLanguage(r.preferredLanguage);

    const checkInTime = new Intl.DateTimeFormat(
      getGuestIntlLocale(language),
      {
        timeZone: r.property?.timezone ?? "UTC",
        day: "numeric", month: "short",
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
      }
    ).format(new Date(r.checkIn));

    const body = buildPreCheckinMessage({
      guestName: r.guestName,
      propertyName,
      checkInTime,
      arrivalLocation: formatPropertyArrivalLocation(r.property, language),
      address,
      mapsLink,
      verifyLink,
      language,
      arrivalStarted: now >= r.checkIn,
    });
    retryBody = body;

    if (process.env.GUEST_JOURNEY_DIRECT_PRECHECKIN_RECEIPTS_ENABLED === "1") {
      legacyClaimPending = true;
      const claim = await (await import("./guest-journey-direct-precheckin-legacy-fence.service.js")).claimLegacyDirectPrecheckin(prisma,reservationId,"sms");
      legacyClaimPending = false;
      if (!claim.allowed) return {ok:true,skipped:true};
      legacyFenced = claim.fenced;
    }
    const sent = await sendSms(r.guestPhone, body);

    await prisma.messageLog.create({
      data: {
        channel: "sms",
        to: r.guestPhone,
        from: process.env.TWILIO_FROM_NUMBER ?? null,
        body,
        provider: "twilio",
        providerMessageId: (sent as any)?.sid ?? null,
        status: "SENT",
        reservationId: r.id,
        propertyId: r.property?.id ?? null,
        organizationId: r.property?.organizationId ?? null,
        communicationType: "PRECHECKIN",
      },
    });

    await prisma.messageDispatchLog.create({
      data: {
        reservationId: r.id,
        type: "PRECHECKIN",
        channel: "sms",
        status: "SENT",
      },
    });

    return { ok: true };
  } catch (e: any) {
    console.error("[preCheckinSms] failed", e);
    // A claim error happened before transport. Do not create a retry row that
    // could bypass a committed but unacknowledged fence.
    if (legacyClaimPending) return {ok:false,skipped:true,error:"LEGACY_PRECHECKIN_CLAIM_UNCONFIRMED"};

    try {
      const r = await prisma.reservation.findUnique({
        where: { id: reservationId },
        select: {
          id: true,
          guestPhone: true,
          property: {
            select: {
              id: true,
              organizationId: true,
            },
          },
        },
      });

      if (r?.guestPhone) {
        await prisma.messageLog.create({
          data: {
            channel: "sms",
            to: r.guestPhone,
            from: process.env.TWILIO_FROM_NUMBER ?? null,
            body:
              retryBody ??
              "[PRECHECKIN SMS FAILED BEFORE LOG BODY COULD BE PERSISTED]",
            provider: "twilio",
            providerMessageId: null,
            status: legacyFenced ? "LEGACY_DELIVERY_UNKNOWN" : "FAILED",
            error: e?.message ?? "unknown_error",
            reservationId: r.id,
            propertyId: r.property?.id ?? null,
            organizationId: r.property?.organizationId ?? null,
            communicationType: "PRECHECKIN",
          },
        });
      }
    } catch {
      // no bloquear flujo principal
    }

    await prisma.messageDispatchLog.create({
      data: {
        reservationId,
        type: "PRECHECKIN",
        channel: "sms",
        status: legacyFenced ? "LEGACY_DELIVERY_UNKNOWN" : "FAILED",
      },
    });

    return { ok: false, error: e?.message ?? "unknown_error" };
  }
}
