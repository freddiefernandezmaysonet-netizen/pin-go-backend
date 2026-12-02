import { consumeParadorHold } from "./parador-checkout-hold.service.js";
import { isParadorLab } from "./direct-booking-parador-lab.js";
import { confirmedRoomStays } from "./direct-booking-room-stays.js";
import { paidBookingAttribution } from "./direct-booking-attribution.js";
import { validatePaidPricingSnapshot } from "./direct-booking-pricing-snapshot.policy";
import { captureDirectPinAIFee } from "../pin-ai/hybrid-fee-evidence.service.js";
import Stripe from "stripe";
import { randomBytes } from "crypto";
import {
  DashboardUserRole,
  Prisma,
  PrismaClient,
} from "@prisma/client";
import stripe from "../billing/stripe";
import { checkPropertyAvailability } from "./availability.service";
import { ingestReservation } from "./ingest.service";
import { calculateDirectBookingPricing } from "./direct-booking-pricing.service";
import { auditReservationCompleteFlowSafe } from "./reservation-complete-flow-audit.service";
import { sendLoggedEmail } from "./email-delivery.service";
import {
  sendDirectBookingGuestConfirmation,
  sendDirectBookingHostNotification,
} from "../lib/mailer";
import {
  deserializeCancellationPolicySnapshotFromStripeMetadata,
  renderCancellationPolicySnapshot,
} from "./cancellation-policy.service";
import { dispatchPendingCleaningConfirmationForReservation } from "./cleaning-confirmation-dispatch.service";
import {
  resolveOrganizationGuestReplyTo,
} from "./organization-guest-email.service";
import { resolveDirectBookingHostRecipient } from "./direct-booking-host-recipient.service";

const prisma = new PrismaClient();

function getPublicApiUrl() {
  return String(
    process.env.PUBLIC_API_BASE_URL ??
      process.env.API_BASE_URL ??
      "http://localhost:3000"
  )
    .trim()
    .replace(/\/+$/, "");
}

function buildGuestVerificationUrl(
  guestToken: string
) {
  return `${getPublicApiUrl()}/guest/verify/${encodeURIComponent(
    guestToken
  )}`;
}

function requiredMetadata(session: Stripe.Checkout.Session, key: string) {
  const value = String(session.metadata?.[key] ?? "").trim();

  if (!value) {
    throw new Error(`Missing direct booking metadata: ${key}`);
  }

  return value;
}

function parseDateMetadata(session: Stripe.Checkout.Session, key: string) {
  const value = requiredMetadata(session, key);
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid direct booking date metadata: ${key}`);
  }

  return date;
}

function parseSelectedAmenityIds(session: Stripe.Checkout.Session) {
  const raw = String(session.metadata?.selectedAmenityIds ?? "").trim();

  if (!raw) return [];

  try {
    const parsed = JSON.parse(raw);

    return Array.isArray(parsed)
      ? parsed.map((id) => String(id)).filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

function parsePricingBreakdown(session: Stripe.Checkout.Session) {
  const raw = String(session.metadata?.pricingBreakdown ?? "").trim();

  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function optionalMetadata(session: Stripe.Checkout.Session, key: string) {
  return String(session.metadata?.[key] ?? "").trim() || null;
}

function parseOptionalMoneyMetadata(
  session: Stripe.Checkout.Session,
  key: string
) {
  const raw = optionalMetadata(session, key);

  if (!raw) return null;

  const value = Number(raw);

  if (!Number.isFinite(value) || value < 0) {
    return null;
  }

  return Number(value.toFixed(2));
}

function parseGuestCountsMetadata(session: Stripe.Checkout.Session) {
  const adultsRaw = optionalMetadata(session, "adults");
  const childrenRaw = optionalMetadata(session, "children");
  const adults = adultsRaw === null ? 1 : Number(adultsRaw);
  const children = childrenRaw === null ? 0 : Number(childrenRaw);

  if (
    !Number.isInteger(adults) ||
    !Number.isInteger(children) ||
    adults < 1 ||
    children < 0
  ) {
    throw new Error("DIRECT_BOOKING_INVALID_GUEST_COUNT_METADATA");
  }

  return {
    adults,
    children,
  };
}

function parseHostPayoutStatus(session: Stripe.Checkout.Session) {
  const raw = optionalMetadata(session, "hostPayoutStatus");

  const allowedStatuses = new Set([
    "NOT_APPLICABLE",
    "BLOCKED",
    "PENDING_CONNECT",
    "ROUTED_TO_CONNECT",
    "PAID_TO_HOST",
    "PARTIALLY_REFUNDED",
    "FAILED",
    "REFUNDED",
  ]);

  if (raw && allowedStatuses.has(raw)) {
    return raw;
  }

  return optionalMetadata(session, "stripeConnectedAccountId")
    ? "ROUTED_TO_CONNECT"
    : "NOT_APPLICABLE";
}

async function getStripeFinancialRefs(
  paymentIntentId: string | null,
  stripeChargeMode: string | null,
  stripeConnectedAccountId: string | null
) {
  const emptyRefs = {
    stripeChargeId: null as string | null,
    stripeTransferId: null as string | null,
    stripeApplicationFeeId: null as string | null,
  };

  if (!paymentIntentId) {
    return emptyRefs;
  }

  try {
    if (stripeChargeMode !== "DIRECT_CHARGE") {
      throw new Error("DIRECT_BOOKING_STRIPE_CHARGE_MODE_INVALID");
    }

    if (!String(stripeConnectedAccountId ?? "").trim().startsWith("acct_")) {
      throw new Error("DIRECT_BOOKING_STRIPE_CONNECTED_ACCOUNT_INVALID");
    }

    const paymentIntent = await stripe.paymentIntents.retrieve(
      paymentIntentId,
      {
        expand: [
          "latest_charge",
          "latest_charge.application_fee",
        ],
      },
      { stripeAccount: stripeConnectedAccountId! }
    );

    const latestCharge = paymentIntent.latest_charge;

    if (!latestCharge) {
      return emptyRefs;
    }

    if (typeof latestCharge === "string") {
      return {
        ...emptyRefs,
        stripeChargeId: latestCharge,
      };
    }

    const chargeAny = latestCharge as any;

    return {
      stripeChargeId: latestCharge.id ?? null,
      stripeTransferId:
        typeof chargeAny.transfer === "string"
          ? chargeAny.transfer
          : chargeAny.transfer?.id ?? null,
      stripeApplicationFeeId:
        typeof chargeAny.application_fee === "string"
          ? chargeAny.application_fee
          : chargeAny.application_fee?.id ?? null,
    };
  } catch (error: any) {
    if (
      error?.message === "DIRECT_BOOKING_STRIPE_CHARGE_MODE_INVALID" ||
      error?.message === "DIRECT_BOOKING_STRIPE_CONNECTED_ACCOUNT_INVALID"
    ) {
      throw error;
    }

    console.error("[DIRECT_BOOKING_STRIPE_FINANCIAL_REFS_ERROR]", {
      paymentIntentId,
      error: error?.message ?? error,
    });

    return emptyRefs;
  }
}

function createGuestToken() {
  return randomBytes(32).toString("hex");
}

function getAppUrl() {
  return String(process.env.APP_URL ?? "http://localhost:3000")
    .trim()
    .replace(/\/+$/, "");
}

function buildManageReservationUrl(guestToken: string) {
  return `${getAppUrl()}/booking/manage/${encodeURIComponent(guestToken)}`;
}

type HostNotificationRecipient = {
  email: string;
  fullName: string | null;
};

async function getHostNotificationRecipients(organizationId: string) {
  const primaryAdmin = await resolveDirectBookingHostRecipient(
    prisma,
    organizationId
  );

  return primaryAdmin ? [primaryAdmin] : [];
}

async function sendDirectBookingHostNotificationSafe({
  organizationId,
  propertyId,
  propertyName,
  propertyTimeZone,
  reservation,
  totalAmount,
}: {
  organizationId: string;
  propertyId: string;
  propertyName: string;
  propertyTimeZone?: string | null;
  reservation: {
    id: string;
    reservationNumber: string;
    guestName: string | null;
    guestEmail: string | null;
    guestPhone: string | null;
    checkIn: Date;
    checkOut: Date;
    currency: string | null;
    hostPayoutStatus: unknown;
  };
  totalAmount: number | null;
}) {
  const recipients = await getHostNotificationRecipients(organizationId);

  if (recipients.length === 0) {
    console.warn("[HOST_BOOKING_EMAIL_NO_RECIPIENTS]", {
      organizationId,
      propertyId,
      reservationId: reservation.id,
    });

    return {
      ok: true,
      sent: 0,
      skipped: true,
    };
  }

  let sent = 0;

for (const recipient of recipients) {
  const directBookingHostEmailInput = {
    to: recipient.email,
    reservationNumber: reservation.reservationNumber,
    hostName: recipient.fullName,
    propertyName,
    guestName: reservation.guestName ?? "Guest",
    guestEmail: reservation.guestEmail,
    guestPhone: reservation.guestPhone,
    checkIn: reservation.checkIn,
    checkOut: reservation.checkOut,
    propertyTimeZone,
    totalAmount,
    currency: reservation.currency,
    paymentState: "PAID",
    hostPayoutStatus: String(reservation.hostPayoutStatus ?? ""),
  };

  const hostEmailDeliveryResult = await sendLoggedEmail({
    prisma,
    type: "DIRECT_BOOKING_HOST_NOTIFICATION",
    to: recipient.email,
    subject: `New Reservation #${reservation.reservationNumber} - ${propertyName}`,
    reservationId: reservation.id,
    propertyId,
    organizationId,
    retryPayload: directBookingHostEmailInput,
    send: () =>
      sendDirectBookingHostNotification(
        directBookingHostEmailInput as any
      ),
  });

  if (hostEmailDeliveryResult.ok) {
    sent += 1;
  } else {
    console.error("[DIRECT_BOOKING_HOST_EMAIL_DELIVERY_FAILED]", {
      organizationId,
      propertyId,
      reservationId: reservation.id,
      to: recipient.email,
      status: hostEmailDeliveryResult.status,
      error: hostEmailDeliveryResult.error,
    });
  }
}
  return {
    ok: true,
    sent,
    skipped: false,
  };
}

async function getOrCreateReservationGuestToken(reservationId: string) {
  const existingReservation = await prisma.reservation.findUnique({
    where: {
      id: reservationId,
    },
    select: {
      guestToken: true,
    },
  });

  if (existingReservation?.guestToken) {
    return existingReservation.guestToken;
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const guestToken = createGuestToken();

    try {
      const updatedReservation = await prisma.reservation.update({
        where: {
          id: reservationId,
        },
        data: {
          guestToken,
        },
        select: {
          guestToken: true,
        },
      });

      if (updatedReservation.guestToken) {
        return updatedReservation.guestToken;
      }
    } catch (error: any) {
      if (error?.code !== "P2002") {
        throw error;
      }
    }
  }

  throw new Error("DIRECT_BOOKING_GUEST_TOKEN_CREATE_FAILED");
}

function getCancellationPolicySummaryForEmail(snapshot: any) {
  const guestFacingSummary = String(snapshot?.guestFacingSummary ?? "").trim();

  if (guestFacingSummary) {
    return guestFacingSummary;
  }

  const description = String(snapshot?.description ?? "").trim();

  return description || null;
}

function getCancellationRefundRulesForEmail(snapshot: any) {
  const refundRules: unknown[] = Array.isArray(snapshot?.refundRules)
    ? snapshot.refundRules
    : [];

  return refundRules
    .map((rule: any) => {
      const minHoursBeforeCheckIn = Math.max(
        0,
        Math.round(Number(rule?.minHoursBeforeCheckIn ?? 0))
      );
      const refundPercent = Math.max(
        0,
        Math.min(100, Number(rule?.refundPercent ?? 0))
      );
      const label = String(
        rule?.label ?? `${Number(refundPercent.toFixed(2))}% refund`
      )
        .trim()
        .slice(0, 80);
      const description =
        typeof rule?.description === "string" && rule.description.trim()
          ? rule.description.trim().slice(0, 280)
          : null;

      if (!Number.isFinite(minHoursBeforeCheckIn) || !Number.isFinite(refundPercent)) {
        return null;
      }

      return {
        minHoursBeforeCheckIn,
        refundPercent: Number(refundPercent.toFixed(2)),
        label: label || `${Number(refundPercent.toFixed(2))}% refund`,
        description,
      };
    })
    .filter(
      (rule): rule is {
        minHoursBeforeCheckIn: number;
        refundPercent: number;
        label: string;
        description: string | null;
      } => Boolean(rule)
    );
}

export async function handleDirectBookingCheckoutCompleted(
  session: Stripe.Checkout.Session, eventAccount?: string
) {
  if (session.metadata?.flow !== "direct_booking") {
    return null;
  }

  const existing = await prisma.reservation.findUnique({
    where: {
      stripeCheckoutSessionId: session.id,
    },
    select: {
      id: true,
      stripeCheckoutSessionId: true,
    },
  });

  if (existing) {
    await captureDirectPinAIFee(prisma, existing.id, session.metadata);
    return existing;
  }

  const propertyId = requiredMetadata(session, "propertyId");
  const organizationId = requiredMetadata(session, "organizationId");
  const guestName = requiredMetadata(session, "guestName");
  const guestEmail = requiredMetadata(session, "guestEmail");
  const guestPhone = 
    String(session.metadata?.guestPhone ?? "").trim() || null;
  const preferredLanguage =
    String(session.metadata?.preferredLanguage ?? "")
      .trim()
      .toLowerCase() === "es"
      ? "es"
      : "en";
  
  const stayNotificationsConsent =
    String(session.metadata?.stayNotificationsConsent ?? "").trim() === "true";

  const smsConsent =
    String(session.metadata?.smsConsent ?? "").trim() === "true";

  const effectiveSmsConsent =
    smsConsent || stayNotificationsConsent;

  const consentSource =
    String(session.metadata?.consentSource ?? "").trim() ||
    "DIRECT_BOOKING_WEB_FORM";

  const consentVersion =
    String(session.metadata?.consentVersion ?? "").trim() ||
    "stay_notifications_v1";

  const cancellationTermsAccepted =
    String(session.metadata?.guestAcceptedCancellationTerms ?? "").trim() ===
    "true";

  const cancellationTermsAcceptedAtRaw = optionalMetadata(
    session,
    "guestAcceptedCancellationTermsAt"
  );

  const cancellationTermsAcceptedAt =
    cancellationTermsAcceptedAtRaw &&
    !Number.isNaN(new Date(cancellationTermsAcceptedAtRaw).getTime())
      ? cancellationTermsAcceptedAtRaw
      : new Date().toISOString();

const cancellationTermsText = optionalMetadata(
  session,
  "guestAcceptedCancellationTermsText"
);

const cancellationTermsSource =
  optionalMetadata(session, "guestAcceptedCancellationTermsSource") ??
  "DIRECT_BOOKING_WEB_FORM";

const cancellationTermsAckVersion =
  optionalMetadata(session, "cancellationTermsAckVersion") ??
  "cancellation_terms_ack_v1";

const cancellationPolicyRefundBasis = optionalMetadata(
  session,
  "cancellationPolicyRefundBasis"
);

const propertyProtectionEvidenceRaw =
  optionalMetadata(session, "propertyProtectionEvidence");

let propertyProtectionEvidence: {
  r?: boolean;
  m?: string;
  a?: number | null;
  v?: string;
  c?: boolean;
  t?: string | null;
} = {};

if (propertyProtectionEvidenceRaw) {
  try {
    const parsed = JSON.parse(propertyProtectionEvidenceRaw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      propertyProtectionEvidence = parsed;
    }
  } catch {
    throw new Error("DIRECT_BOOKING_PROPERTY_PROTECTION_EVIDENCE_INVALID");
  }
}

const propertyProtectionRequired =
  propertyProtectionEvidence.r === true;
const propertyProtectionMode =
  String(propertyProtectionEvidence.m ?? "CARD_ON_FILE");
const propertyProtectionDisclosureVersion =
  String(
    propertyProtectionEvidence.v ??
      "property_protection_card_on_file_v1"
  );
const propertyProtectionConsentAccepted =
  propertyProtectionEvidence.c === true;
const propertyProtectionConsentAcceptedAt =
  typeof propertyProtectionEvidence.t === "string"
    ? propertyProtectionEvidence.t
    : null;
const propertyProtectionMaxDamageLiabilityAmount =
  propertyProtectionEvidence.a === null ||
  propertyProtectionEvidence.a === undefined
    ? null
    : Number(propertyProtectionEvidence.a);

if (
  propertyProtectionRequired &&
  (
    propertyProtectionMode !== "CARD_ON_FILE" ||
    !propertyProtectionConsentAccepted ||
    !propertyProtectionConsentAcceptedAt ||
    propertyProtectionDisclosureVersion !==
      "property_protection_card_on_file_v1" ||
    propertyProtectionMaxDamageLiabilityAmount === null ||
    !Number.isFinite(propertyProtectionMaxDamageLiabilityAmount) ||
    propertyProtectionMaxDamageLiabilityAmount <= 0
  )
) {
  throw new Error("DIRECT_BOOKING_PROPERTY_PROTECTION_CONSENT_INVALID");
}

const propertyProtectionPolicySnapshot = {
  enabled: propertyProtectionRequired,
  mode: "CARD_ON_FILE",
  maxDamageLiabilityAmount: propertyProtectionRequired
    ? propertyProtectionMaxDamageLiabilityAmount
    : null,
  currency: "usd",
  disclosureVersion: propertyProtectionDisclosureVersion,
  capturedAt: new Date().toISOString(),
};

const damagePaymentConsent = propertyProtectionRequired
  ? {
      accepted: true,
      acceptedAt: propertyProtectionConsentAcceptedAt,
      version: propertyProtectionDisclosureVersion,
      source: "DIRECT_BOOKING_CHECKOUT",
      mode: "CARD_ON_FILE",
      maxDamageLiabilityAmount:
        propertyProtectionMaxDamageLiabilityAmount,
      currency: "usd",
    }
  : null;

const securePreCheckinDisclosureAccepted =
  String(
    session.metadata?.securePrecheckinAccepted ??
      session.metadata?.guestAcceptedSecurePreCheckinRequirement ??
      ""
  ).trim() === "true";

const securePreCheckinDisclosureAcceptedAtRaw =
  optionalMetadata(session, "securePrecheckinAcceptedAt") ??
  optionalMetadata(
    session,
    "guestAcceptedSecurePreCheckinRequirementAt"
  );

const securePreCheckinDisclosureAcceptedAt =
  securePreCheckinDisclosureAcceptedAtRaw &&
  !Number.isNaN(
    new Date(securePreCheckinDisclosureAcceptedAtRaw).getTime()
  )
    ? securePreCheckinDisclosureAcceptedAtRaw
    : new Date().toISOString();

const securePreCheckinDisclosureText =
  optionalMetadata(session, "securePrecheckinText") ??
  optionalMetadata(
    session,
    "guestAcceptedSecurePreCheckinRequirementText"
  );

const securePreCheckinDisclosureVersion =
  optionalMetadata(session, "securePrecheckinVersion") ??
  optionalMetadata(
    session,
    "guestAcceptedSecurePreCheckinRequirementVersion"
  ) ?? "secure_precheckin_disclosure_v1";

const securePreCheckinDisclosureSource =
  optionalMetadata(session, "securePrecheckinSource") ??
  optionalMetadata(
    session,
    "guestAcceptedSecurePreCheckinRequirementSource"
  ) ?? "DIRECT_BOOKING_WEB_FORM";

if (!cancellationTermsAccepted || !cancellationTermsText) {
  throw new Error("DIRECT_BOOKING_CANCELLATION_TERMS_ACK_REQUIRED");
}

if (
  !securePreCheckinDisclosureAccepted ||
  !securePreCheckinDisclosureText
) {
  throw new Error(
    "DIRECT_BOOKING_SECURE_PRECHECKIN_DISCLOSURE_ACK_REQUIRED"
  );
}
  const checkIn = parseDateMetadata(session, "checkIn");
  const checkOut = parseDateMetadata(session, "checkOut");
  const checkInRaw = requiredMetadata(session, "checkIn");
  const checkOutRaw = requiredMetadata(session, "checkOut");

  const property = await prisma.property.findFirst({
    where: {
      id: propertyId,
      organizationId,
      status: "ACTIVE",
      isPublicBookable: true,
      organization: {
        publicBookingEnabled: true,
      },
    },
    select: {
  id: true,
  name: true,
  timezone: true,
  organizationId: true,
  },

  });

  if (!property) {
    throw new Error("DIRECT_BOOKING_PROPERTY_NOT_FOUND_OR_NOT_PUBLIC");
  }

const pricingSnapshotId = session.metadata?.pricingSnapshotId;
const pricingSnapshot = pricingSnapshotId ? await prisma.directBookingPricingSnapshot.findUnique({
  where: { id: pricingSnapshotId },
}) : null;
  const heldCheckout = Boolean(pricingSnapshot?.holdAccountId);
  if (heldCheckout && (pricingSnapshot?.holdSessionId !== session.id ||
      pricingSnapshot?.holdAccountId !== session.metadata?.stripeConnectedAccountId ||
      eventAccount !== pricingSnapshot?.holdAccountId ||
      !pricingSnapshot?.heldRooms || session.payment_status !== "paid")) {
    throw new Error("PARADOR_CHECKOUT_HOLD_MISMATCH");
  }
  // The inventory decision for a held checkout was committed before payment.
  const availability = heldCheckout ? { available: true } : await checkPropertyAvailability({
    requestedDoubleRooms: Array.isArray(pricingSnapshot?.roomSelection) && isParadorLab(property.id)
      ? pricingSnapshot.roomSelection.length : undefined,
    propertyId: property.id,
    checkIn,
    checkOut,
  });

  if (!availability.available) {
    throw new Error("DIRECT_BOOKING_PROPERTY_NO_LONGER_AVAILABLE");
  }

  const totalAmountRaw =
    String(session.metadata?.totalAmount ?? "").trim() ||
    String((session.amount_total ?? 0) / 100);

  const totalAmount = Number(totalAmountRaw);

  if (!Number.isFinite(totalAmount) || totalAmount <= 0) {
    throw new Error("DIRECT_BOOKING_INVALID_TOTAL_AMOUNT");
  }

  const amountCollectedCents =
    typeof session.amount_total === "number"
      ? session.amount_total
      : Math.round(totalAmount * 100);

  if (
    !Number.isInteger(amountCollectedCents) ||
    amountCollectedCents <= 0
  ) {
    throw new Error("DIRECT_BOOKING_INVALID_COLLECTED_AMOUNT");
  }

  const amountCollected = Number((amountCollectedCents / 100).toFixed(2));
  const guestCounts = parseGuestCountsMetadata(session);

 const paymentIntentId =
  typeof session.payment_intent === "string"
    ? session.payment_intent
    : session.payment_intent?.id ?? null;

const deserializedCancellationPolicySnapshot =
  deserializeCancellationPolicySnapshotFromStripeMetadata(
    session.metadata?.cancellationPolicySnapshot
  );

const securePreCheckinDisclosureAcceptance = {
  accepted: true,
  acceptedAt: securePreCheckinDisclosureAcceptedAt,
  text: securePreCheckinDisclosureText,
  version: securePreCheckinDisclosureVersion,
  source: securePreCheckinDisclosureSource,
};

const cancellationTermsAcceptance = {
  accepted: true,
  acceptedAt: cancellationTermsAcceptedAt,
  text: cancellationTermsText,
  source: cancellationTermsSource,
  version: cancellationTermsAckVersion,
  refundBasis:
    (deserializedCancellationPolicySnapshot as any)?.refundBasis ??
    cancellationPolicyRefundBasis ??
    null,
};
const cancellationPolicySnapshot = {
  ...(deserializedCancellationPolicySnapshot ?? {}),
  refundBasis: cancellationTermsAcceptance.refundBasis,
  guestAcceptedCancellationTerms: true,
  guestAcceptedCancellationTermsAt: cancellationTermsAcceptance.acceptedAt,
  guestAcceptedCancellationTermsText: cancellationTermsAcceptance.text,
  guestAcceptedCancellationTermsSource: cancellationTermsAcceptance.source,
  cancellationTermsAckVersion: cancellationTermsAcceptance.version,
  cancellationPolicyRefundBasis: cancellationTermsAcceptance.refundBasis,
  cancellationTermsAcceptance,
};

const cancellationPolicyPresentation =
  deserializedCancellationPolicySnapshot
    ? renderCancellationPolicySnapshot({
        snapshot:
          deserializedCancellationPolicySnapshot,
        preferredLanguage,
        checkIn,
      })
    : null;

let cancellationPolicyId: string | null = null;

if ((cancellationPolicySnapshot as any)?.policyId) {
  const existingCancellationPolicy =
    await prisma.propertyCancellationPolicy.findFirst({
      where: {
        id: (cancellationPolicySnapshot as any).policyId,
        propertyId: property.id,
      },
      select: {
        id: true,
      },
    });

  cancellationPolicyId = existingCancellationPolicy?.id ?? null;
}

const stripeConnectedAccountId = optionalMetadata(
  session,
  "stripeConnectedAccountId"
);

const platformFeeAmount = parseOptionalMoneyMetadata(
  session,
  "platformFeeAmount"
);

const basePlatformFeeAmount = parseOptionalMoneyMetadata(
  session,
  "basePlatformFeeAmount"
);

const directBookingProtectionFeeAmount = parseOptionalMoneyMetadata(
  session,
  "directBookingProtectionFeeAmount"
);

const identityVerificationRequiredSnapshot =
  optionalMetadata(session, "identityVerificationRequired") === "true";

const hostPayoutAmount = parseOptionalMoneyMetadata(
  session,
  "hostPayoutAmount"
);

const hostPayoutStatus = parseHostPayoutStatus(session);

const stripeChargeMode = optionalMetadata(session, "stripeChargeMode");

const stripeFinancialRefs = await getStripeFinancialRefs(
  paymentIntentId,
  stripeChargeMode,
  stripeConnectedAccountId
);

let stripeDamageCustomerId: string | null = null;
let stripeDamagePaymentMethodId: string | null = null;
let damagePaymentMethodStatus:
  | "NOT_REQUIRED"
  | "SETUP_PENDING"
  | "READY"
  | "ACTION_REQUIRED"
  | "FAILED"
  | "REVOKED" = propertyProtectionRequired
    ? "SETUP_PENDING"
    : "NOT_REQUIRED";

if (propertyProtectionRequired) {
  if (
    !stripeConnectedAccountId ||
    stripeChargeMode !== "DIRECT_CHARGE" ||
    !paymentIntentId
  ) {
    damagePaymentMethodStatus = "FAILED";
  } else {
    try {
      const paymentIntent = await stripe.paymentIntents.retrieve(
        paymentIntentId,
        {
          expand: ["payment_method"],
        },
        {
          stripeAccount: stripeConnectedAccountId,
        }
      );

      const checkoutCustomerId =
        typeof session.customer === "string"
          ? session.customer
          : session.customer?.id ?? null;
      const paymentIntentCustomerId =
        typeof paymentIntent.customer === "string"
          ? paymentIntent.customer
          : paymentIntent.customer?.id ?? null;
      const customerId =
        checkoutCustomerId ?? paymentIntentCustomerId;
      const paymentMethodId =
        typeof paymentIntent.payment_method === "string"
          ? paymentIntent.payment_method
          : paymentIntent.payment_method?.id ?? null;
      const paymentMethod =
        paymentIntent.payment_method &&
        typeof paymentIntent.payment_method !== "string"
          ? paymentIntent.payment_method
          : paymentMethodId
            ? await stripe.paymentMethods.retrieve(
                paymentMethodId,
                {
                  stripeAccount: stripeConnectedAccountId,
                }
              )
            : null;

      const reusableCardMethod =
        Boolean(paymentMethodId) &&
        paymentMethod?.type === "card";

      if (customerId && reusableCardMethod) {
        stripeDamageCustomerId = customerId;
        stripeDamagePaymentMethodId = paymentMethodId;
        damagePaymentMethodStatus = "READY";
      } else {
        damagePaymentMethodStatus = "ACTION_REQUIRED";
      }
    } catch (error) {
      console.error("[DIRECT_BOOKING_PROPERTY_PROTECTION_CARD_ON_FILE_SETUP_FAILED]", {
        reservationCheckoutSessionId: session.id,
        propertyId: property.id,
        organizationId: property.organizationId,
        error: error instanceof Error ? error.message : "UnknownError",
      });
      damagePaymentMethodStatus = "FAILED";
    }
  }
}

const selectedAmenityIds = parseSelectedAmenityIds(session);
// Legacy sessions retain their existing path. New checkouts never reprice after payment.
const pricingBreakdown = pricingSnapshotId
  ? validatePaidPricingSnapshot(pricingSnapshot, { propertyId: property.id, checkIn, checkOut,
      amountTotal: session.amount_total, currency: session.currency })
  : await calculateDirectBookingPricing({ propertyId: property.id, checkIn, checkOut, selectedAmenityIds });

const roomStays = confirmedRoomStays(pricingSnapshot, session.payment_status, guestCounts.adults + guestCounts.children);

const ingestResult = await ingestReservation({
  source: "DIRECT_BOOKING",

  propertyId: property.id,
  guestName,
  guestEmail,
  guestPhone,
  preferredLanguage,
  roomName: property.name,

  checkIn: checkInRaw,
  checkOut: checkOutRaw,
 
  paymentState: "PAID",

  externalProvider: "PIN_GO_DIRECT",
  externalId: session.id,
  externalUpdatedAt: new Date().toISOString(),
  externalRaw: {
    stripeCheckoutSessionId: session.id,
    bookingAttribution: paidBookingAttribution(session.metadata?.bookingCampaign),
    stripePaymentIntentId: paymentIntentId,
    amountTotal: session.amount_total,
    currency: session.currency,
    metadata: session.metadata ?? {},
   consent: {
  stayNotificationsConsent,
  smsConsent,
  consentSource,
  consentVersion,
  acceptedAt: effectiveSmsConsent ? new Date().toISOString() : null,
},
    cancellationTerms: cancellationTermsAcceptance,
    propertyProtection: {
      policySnapshot: propertyProtectionPolicySnapshot,
      damagePaymentConsent,
    },
 },

  status: "ACTIVE",
}, heldCheckout && pricingSnapshot?.holdAccountId ? {
  snapshotId: pricingSnapshot.id, accountId: pricingSnapshot.holdAccountId, rooms: roomStays.length,
} : undefined);

const guestToken = await getOrCreateReservationGuestToken(
  ingestResult.reservationId
);
const manageReservationUrl = buildManageReservationUrl(guestToken);

const pricingBreakdownJson = JSON.parse(
  JSON.stringify(pricingBreakdown)
) as Prisma.InputJsonValue;

const saveReservation = prisma.reservation.update({
  where: {
    id: ingestResult.reservationId,
  },
 data: {
  ...(roomStays.length ? { roomStays: { createMany: { data: roomStays } } } : {}),
  totalAmount: pricingBreakdown.totalAmount,
  amountCollected,
  amountRefunded: 0,
  adults: guestCounts.adults,
  children: guestCounts.children,
  currency: pricingBreakdown.currency,
  stripeCheckoutSessionId: session.id,
  stripePaymentIntentId: paymentIntentId,

  cancellationPolicyId,
  cancellationPolicySnapshot: cancellationPolicySnapshot as any,
  securePreCheckinDisclosureAcceptance:
    securePreCheckinDisclosureAcceptance as any, 
  stripeConnectedAccountId,
  stripeChargeId: stripeFinancialRefs.stripeChargeId,
  stripeTransferId: stripeFinancialRefs.stripeTransferId,
  stripeApplicationFeeId: stripeFinancialRefs.stripeApplicationFeeId,
  basePlatformFeeAmount,
  platformFeeAmount,
  hostPayoutAmount,
  hostPayoutStatus: hostPayoutStatus as any,
  hostPayoutLastSyncedAt: new Date(),
  directBookingProtectionFeeAmount,
  identityVerificationRequiredSnapshot,
  propertyProtectionRequiredSnapshot: propertyProtectionRequired,
  propertyProtectionModeSnapshot: "CARD_ON_FILE",
  maxDamageLiabilityAmountSnapshot:
    propertyProtectionRequired
      ? propertyProtectionMaxDamageLiabilityAmount
      : null,
  propertyProtectionPolicySnapshot:
    propertyProtectionPolicySnapshot as any,
  damagePaymentConsent:
    damagePaymentConsent as any,
  damagePaymentMethodStatus,
  stripeDamageCustomerId,
  stripeDamagePaymentMethodId,

  selectedAmenityIds,
  pricingBreakdown: pricingBreakdownJson,
},
  select: {
  id: true,
  reservationNumber: true,
  guestToken: true,
  guestName: true,
  guestEmail: true,
  guestPhone: true,
  checkIn: true,
  checkOut: true,
  totalAmount: true,
  currency: true,
  stripeConnectedAccountId: true,
  basePlatformFeeAmount: true,
  platformFeeAmount: true,
  hostPayoutAmount: true,
  hostPayoutStatus: true,
  identityVerificationRequiredSnapshot: true,
},
});

const updatedReservation = heldCheckout && pricingSnapshot
  ? await consumeParadorHold(prisma, pricingSnapshot.id, session.id, property.id, roomStays.length, saveReservation)
  : await saveReservation;

await captureDirectPinAIFee(prisma, updatedReservation.id, session.metadata);

// Older reservations can lack a public number. Reuse the stable reservation
// reference in subjects, initial sends and persisted retry payloads.
const notificationReservation = {
  ...updatedReservation,
  reservationNumber: updatedReservation.reservationNumber ?? updatedReservation.id,
};

const amountNumber = updatedReservation.totalAmount
  ? Number(updatedReservation.totalAmount)
  : null;

const verificationUrl =
  updatedReservation.guestToken
    ? buildGuestVerificationUrl(
        updatedReservation.guestToken
      )
    : null;

if (updatedReservation.guestEmail) {
  const guestReplyTo =
    await resolveOrganizationGuestReplyTo(
      prisma,
      property.organizationId
    );

  const directBookingGuestEmailInput = {
    pinAIPropertyScope: { organizationId: property.organizationId, propertyId: property.id },
    to: updatedReservation.guestEmail,
    replyTo: guestReplyTo.email,
    reservationNumber: notificationReservation.reservationNumber,
    guestName: updatedReservation.guestName,
    propertyName: property.name,
    checkIn: updatedReservation.checkIn,
    checkOut: updatedReservation.checkOut,
    propertyTimeZone: property.timezone,
    totalAmount: amountNumber,
    currency: updatedReservation.currency,
    manageReservationUrl,
    verificationUrl,
    identityVerificationRequired:
      updatedReservation
        .identityVerificationRequiredSnapshot !== false,
    cancellationPolicyName:
      (cancellationPolicySnapshot as any).name ??
      null,

    cancellationPolicyType:
      (cancellationPolicySnapshot as any).type ??
      null,

    cancellationPolicySummary:
      getCancellationPolicySummaryForEmail(
        cancellationPolicySnapshot
      ),

    refundBasis: 
      (cancellationPolicySnapshot as any)
         .refundBasis ?? null,
     
    refundRules: 
      getCancellationRefundRulesForEmail(
        cancellationPolicySnapshot
      ),
    
    cancellationPolicyPresentation,
    preferredLanguage,
  };

  const guestEmailDeliveryResult = await sendLoggedEmail({
    prisma,
    type: "DIRECT_BOOKING_GUEST_CONFIRMATION",
    to: updatedReservation.guestEmail,
    subject:
      `${preferredLanguage === "es" ? "Reservación confirmada" : "Reservation confirmed"} #${notificationReservation.reservationNumber} - ${property.name}`,
    reservationId: updatedReservation.id,
    propertyId: property.id,
    organizationId: property.organizationId,
    retryPayload: directBookingGuestEmailInput,
    send: () => sendDirectBookingGuestConfirmation(directBookingGuestEmailInput),
  });

  if (!guestEmailDeliveryResult.ok) {
    console.error("[DIRECT_BOOKING_GUEST_EMAIL_DELIVERY_FAILED]", {
      organizationId: property.organizationId,
      propertyId: property.id,
      reservationId: updatedReservation.id,
      to: updatedReservation.guestEmail,
      status: guestEmailDeliveryResult.status,
      error: guestEmailDeliveryResult.error,
    });
  }
}

await sendDirectBookingHostNotificationSafe({
  organizationId: property.organizationId,
  propertyId: property.id,
  propertyName: property.name,
  propertyTimeZone: property.timezone,
  reservation: notificationReservation,
  totalAmount: amountNumber,
});

let cleaningConfirmationDispatchResult: any = null;

try {
  cleaningConfirmationDispatchResult =
    await dispatchPendingCleaningConfirmationForReservation({
      prisma,
      reservationId: ingestResult.reservationId,
    });

  console.log("[DIRECT_BOOKING_CLEANING_CONFIRMATION_DISPATCH_RESULT]", {
    reservationId: ingestResult.reservationId,
    sent: cleaningConfirmationDispatchResult?.sent ?? false,
    skipped: cleaningConfirmationDispatchResult?.skipped ?? false,
    reason: cleaningConfirmationDispatchResult?.reason ?? null,
    confirmationId: cleaningConfirmationDispatchResult?.confirmationId ?? null,
  });
} catch (cleaningDispatchError: any) {
  console.error("[DIRECT_BOOKING_CLEANING_CONFIRMATION_DISPATCH_ERROR]", {
    reservationId: ingestResult.reservationId,
    propertyId: property.id,
    organizationId: property.organizationId,
    error: cleaningDispatchError?.message ?? cleaningDispatchError,
  });
}

const completeFlowAuditResult = await auditReservationCompleteFlowSafe(
  ingestResult.reservationId,
  prisma
);

if (completeFlowAuditResult) {
  console.log("[RESERVATION_COMPLETE_FLOW_AUDIT_RESULT]", {
    reservationId: completeFlowAuditResult.reservationId,
    propertyId: completeFlowAuditResult.propertyId,
    organizationId: completeFlowAuditResult.organizationId,
    completeFlowStatus: completeFlowAuditResult.completeFlowStatus,
    failedChecks: completeFlowAuditResult.failedChecks.map((check) => check.rule),
    warningChecks: completeFlowAuditResult.warningChecks.map((check) => check.rule),
  });
}

return {
  id: ingestResult.reservationId,
  stripeCheckoutSessionId: session.id,
};

}
