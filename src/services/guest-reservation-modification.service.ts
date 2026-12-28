import {isManualStripeLinkReservation} from "./manual-reservation-payment-origin";
import { calculateDiscountedDirectQuote } from "./direct-booking-discounted-quote.service";
import { hasDemoMarker } from "./internal-demo-scope.js";
import { createHash } from "node:crypto";
import {
  PaymentState,
  PrismaClient,
  ReservationModificationFinancialAction,
  ReservationModificationStatus,
  ReservationStatus,
} from "@prisma/client";

import { checkPropertyAvailability } from "./availability.service";
import { calculateDirectBookingModificationConnectFee } from "./direct-booking-connect-fee.service";
import { calculateDirectBookingPricing } from "./direct-booking-pricing.service";

import { commercialReservationChangesEnabled } from "../pin-ai/guest/reservation-change-commercial-policy.js";
import { InStayExtensionError, IN_STAY_EXTENSION_MIN_PAYMENT_WINDOW_MS } from "../pin-ai/actions/in-stay-extension.js";
import { previewGuestReservationExtension } from "./guest-reservation-extension-preview.js";
import { reservationStateFingerprint } from "../pin-ai/actions/reservation-state-fingerprint.js";

const prisma = new PrismaClient();

type PreviewDependencies = {
  client: Pick<PrismaClient, "reservation" | "property">;
  now: () => Date;
  env: NodeJS.ProcessEnv;
  checkAvailability: typeof checkPropertyAvailability;
  calculatePricing: typeof calculateDirectBookingPricing;
};
const defaultPreviewDependencies: PreviewDependencies = {
  client: prisma, now: () => new Date(), env: process.env,
  checkAvailability: checkPropertyAvailability, calculatePricing: calculateDiscountedDirectQuote,
};

type ConfirmationDependencies = PreviewDependencies & {
  client: Pick<PrismaClient, "reservation" | "property" | "reservationModification" | "$transaction">;
};
const defaultConfirmationDependencies: ConfirmationDependencies = {
  ...defaultPreviewDependencies, client: prisma,
};

type GuestReservationModificationPreviewInput = {
  operation?: "EXTEND_CHECKOUT_ONLY";
  guestToken: string;
  checkIn: Date;
  checkOut: Date;
  adults: number;
  children: number;
  selectedAmenityIds?: string[];
};

export type GuestReservationModificationConfirmationSource =
  | "GUEST_MANAGE_RESERVATION"
  | "PIN_AI_GUEST_SERVICES";

type GuestReservationModificationConfirmInput =
  GuestReservationModificationPreviewInput & {
    clientRequestId: string;
    acceptNoRefundReduction?: boolean;
    expectedPreviewFingerprint?: string;
    confirmationSource?: GuestReservationModificationConfirmationSource;
    actionProposalId?: string;
    actionProposalFingerprint?: string;
    actionProposalConfirmedAt?: Date;
  };

type JsonObject = Record<string, unknown>;

export class GuestReservationModificationError extends Error {
  code: string;
  statusCode: number;
  details: unknown;

  constructor(input: {
    code: string;
    message: string;
    statusCode: number;
    details?: unknown;
  }) {
    super(input.message);
    this.name = "GuestReservationModificationError";
    this.code = input.code;
    this.statusCode = input.statusCode;
    this.details = input.details ?? null;
  }
}

function normalizeJsonObject(value: unknown): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  return value as JsonObject;
}

function normalizeGuestToken(value: unknown) {
  return String(value ?? "").trim();
}

function normalizeClientRequestId(value: unknown) {
  const clientRequestId = String(value ?? "").trim();

  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/.test(clientRequestId)) {
    throw new GuestReservationModificationError({
      code: "INVALID_CLIENT_REQUEST_ID",
      message: "A valid client request ID is required.",
      statusCode: 400,
    });
  }

  return clientRequestId;
}

function normalizeOptionalSha256(value: unknown, code: string) {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  const normalized = String(value).trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalized)) {
    throw new GuestReservationModificationError({
      code,
      message: "A valid SHA-256 fingerprint is required.",
      statusCode: 400,
    });
  }

  return normalized;
}

function normalizeOptionalActionProposalId(value: unknown) {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  const normalized = String(value).trim();
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(normalized)) {
    throw new GuestReservationModificationError({
      code: "INVALID_ACTION_PROPOSAL_ID",
      message: "A valid Pin AI action proposal ID is required.",
      statusCode: 400,
    });
  }

  return normalized;
}

function canonicalizePreviewFingerprintValue(value: unknown): unknown {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new GuestReservationModificationError({
        code: "INVALID_RESERVATION_MODIFICATION_PREVIEW",
        message: "Reservation modification preview contains invalid numeric data.",
        statusCode: 409,
      });
    }
    return value;
  }

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new GuestReservationModificationError({
        code: "INVALID_RESERVATION_MODIFICATION_PREVIEW",
        message: "Reservation modification preview contains an invalid date.",
        statusCode: 409,
      });
    }
    return value.toISOString();
  }

  if (Array.isArray(value)) {
    return value.map(canonicalizePreviewFingerprintValue);
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [
          key,
          canonicalizePreviewFingerprintValue(nested),
        ])
    );
  }

  throw new GuestReservationModificationError({
    code: "INVALID_RESERVATION_MODIFICATION_PREVIEW",
    message: "Reservation modification preview contains unsupported data.",
    statusCode: 409,
  });
}

function normalizeSelectedAmenityIds(value: unknown) {
  if (!Array.isArray(value)) {
    return [];
  }

  return Array.from(
    new Set(value.map((id) => String(id).trim()).filter(Boolean))
  ).sort();
}

function parseGuestCount(value: unknown, fallback: number) {
  const count = Number(value);

  return Number.isInteger(count) && count >= 0 ? count : fallback;
}

function sameStringSet(left: string[], right: string[]) {
  if (left.length !== right.length) {
    return false;
  }

  return left.every((value, index) => value === right[index]);
}

export function buildGuestReservationModificationRequestFingerprint(input: {
  operation?: "EXTEND_CHECKOUT_ONLY";
  checkIn: Date;
  checkOut: Date;
  adults: number;
  children: number;
  selectedAmenityIds: string[];
  acceptNoRefundReduction: boolean;
}) {
  if (
    !(input.checkIn instanceof Date) ||
    Number.isNaN(input.checkIn.getTime()) ||
    !(input.checkOut instanceof Date) ||
    Number.isNaN(input.checkOut.getTime())
  ) {
    throw new GuestReservationModificationError({
      code: "INVALID_STAY_DATES",
      message: "Missing or invalid check-in/check-out dates.",
      statusCode: 400,
    });
  }

  const canonicalRequest = JSON.stringify({
    ...(input.operation ? { operation: input.operation } : {}),
    checkIn: input.checkIn.toISOString(),
    checkOut: input.checkOut.toISOString(),
    adults: input.adults,
    children: input.children,
    selectedAmenityIds: normalizeSelectedAmenityIds(
      input.selectedAmenityIds
    ),
    acceptNoRefundReduction: input.acceptNoRefundReduction,
  });

  return createHash("sha256").update(canonicalRequest).digest("hex");
}

function getModificationPlatformFeePercent() {
  const raw = Number(
    process.env.PINGO_DIRECT_BOOKING_PLATFORM_FEE_PERCENT ?? "0"
  );

  return Number.isFinite(raw) ? Math.max(0, raw) : 0;
}

export function getGuestReservationModificationInitialStatus(
  financialAction: ReservationModificationFinancialAction
) {
  switch (financialAction) {
    case ReservationModificationFinancialAction.ADDITIONAL_PAYMENT_REQUIRED:
      return ReservationModificationStatus.AWAITING_PAYMENT;
    case ReservationModificationFinancialAction.REDUCTION_REVIEW_REQUIRED:
      return ReservationModificationStatus.HOST_APPROVAL_REQUIRED;
    case ReservationModificationFinancialAction.NO_PAYMENT_REQUIRED:
    case ReservationModificationFinancialAction.NO_REFUND_DUE_CONFIRMATION_REQUIRED:
      return ReservationModificationStatus.APPLYING;
  }
}

function serializeReservationModification(modification: any) {
  const nextAction =
    modification.status === ReservationModificationStatus.AWAITING_PAYMENT
      ? "CREATE_ADDITIONAL_PAYMENT_CHECKOUT"
      : modification.status ===
          ReservationModificationStatus.HOST_APPROVAL_REQUIRED
        ? "WAIT_FOR_HOST_APPROVAL"
        : modification.status === ReservationModificationStatus.APPLYING
          ? "APPLY_RESERVATION_CHANGE"
          : "NONE";

  return {
    id: modification.id,
    status: modification.status,
    financialAction: modification.financialAction,
    currency: modification.currency,
    currentTotalAmount: Number(modification.currentTotalAmount),
    proposedTotalAmount: Number(modification.proposedTotalAmount),
    amountDifference: Number(modification.amountDifference),
    additionalChargeAmount: Number(modification.additionalChargeAmount),
    additionalPlatformFeeAmount: Number(
      modification.additionalPlatformFeeAmount
    ),
    additionalHostPayoutAmount: Number(
      modification.additionalHostPayoutAmount
    ),
    checkoutExpiresAt: modification.checkoutExpiresAt,
    appliedAt: modification.appliedAt,
    createdAt: modification.createdAt,
    nextAction,
  };
}

function isDirectBookingReservation(reservation: {
  source: string | null;
  externalProvider: string | null;
  stripeCheckoutSessionId: string | null;
}) {
  return (
    !hasDemoMarker(reservation) && (reservation.source === "DIRECT_BOOKING" ||
    reservation.externalProvider === "PIN_GO_DIRECT" ||
    Boolean(reservation.stripeCheckoutSessionId))
  );
}

async function getEligibleReservationByGuestToken(
  guestTokenInput: unknown,
  now = new Date(),
  allowInStayExtension = false,
  dependencies: PreviewDependencies = defaultPreviewDependencies
) {
  const guestToken = normalizeGuestToken(guestTokenInput);

  if (!guestToken) {
    throw new GuestReservationModificationError({
      code: "MISSING_GUEST_TOKEN",
      message: "Missing guest reservation token.",
      statusCode: 400,
    });
  }

  const reservation = await dependencies.client.reservation.findFirst({
    where: {
      guestToken,
      OR: [
        { guestTokenExpiresAt: null },
        { guestTokenExpiresAt: { gt: now } },
      ],
    },
    include: {
      property: {
        select: {
          id: true,
          organizationId: true,
          name: true,
          status: true,
          isPublicBookable: true,
          maxGuests: true,
          minimumNights: true,
          maximumNights: true,
          timezone: true,
          checkInTime: true,
          checkOutTime: true,
          amenities: {
            where: {
              isActive: true,
              chargeMode: "OPTIONAL",
            },
            select: {
              id: true,
              name: true,
              description: true,
              feeType: true,
              amount: true,
            },
            orderBy: { name: "asc" },
          },
        },
      },
    },
  });

  if (!reservation) {
    throw new GuestReservationModificationError({
      code: "RESERVATION_NOT_FOUND_OR_TOKEN_EXPIRED",
      message: "Reservation not found or guest link has expired.",
      statusCode: 404,
    });
  }

  if(isManualStripeLinkReservation(reservation))throw new GuestReservationModificationError({
    code:"MANUAL_STRIPE_PAYMENT_DATE_CHANGE_REQUIRED",message:"A payment-aware manual reservation date change is required.",statusCode:409});
  if (!isDirectBookingReservation(reservation)) {
    throw new GuestReservationModificationError({
      code: "NOT_DIRECT_BOOKING_RESERVATION",
      message: "Only Pin&Go Direct Booking reservations can be modified here.",
      statusCode: 400,
    });
  }

  const eligibleInStayExtension = reservation.status === ReservationStatus.ACTIVE &&
    reservation.paymentState === PaymentState.PAID && allowInStayExtension &&
    reservation.checkIn <= now && reservation.checkOut > now &&
    await commercialReservationChangesEnabled(dependencies.client, dependencies.env, {
      reservationId: reservation.id, propertyId: reservation.propertyId,
      organizationId: reservation.property.organizationId,
    }, now);

  if (
    reservation.status !== ReservationStatus.ACTIVE ||
    reservation.paymentState !== PaymentState.PAID ||
    (reservation.checkIn <= now && !eligibleInStayExtension)
  ) {
    throw new GuestReservationModificationError({
      code: "RESERVATION_NOT_ELIGIBLE_FOR_MODIFICATION",
      message: "This reservation can no longer be modified online.",
      statusCode: 409,
      details: {
        status: reservation.status,
        paymentState: reservation.paymentState,
      },
    });
  }

  if (
    reservation.property.status !== "ACTIVE" ||
    (reservation.property.isPublicBookable !== true && !eligibleInStayExtension)
  ) {
    throw new GuestReservationModificationError({
      code: "PROPERTY_NOT_AVAILABLE_FOR_MODIFICATION",
      message: "This property is not accepting online reservation changes.",
      statusCode: 409,
    });
  }

  return reservation;
}

function serializeOptionalAmenities(
  amenities: Array<{
    id: string;
    name: string;
    description: string | null;
    feeType: unknown;
    amount: unknown;
  }>
) {
  return amenities.map((amenity) => ({
    id: amenity.id,
    name: amenity.name,
    description: amenity.description,
    feeType: amenity.feeType,
    amount: Number(amenity.amount ?? 0),
  }));
}

function serializePublicPricing(pricing: any) {
  return {
    currency: pricing.currency,
    nights: pricing.nights,
    nightlyRate: pricing.nightlyRate,
    nightlyRates: Array.isArray(pricing.nightlyRates)
      ? pricing.nightlyRates.map((night: any) => ({
          date: night.date,
          rate: night.rate,
        }))
      : [],
    nightlySubtotal: pricing.nightlySubtotal,
    ...(pricing.accommodationDiscountTotal !== undefined ? {
      accommodationSubtotalBeforeDiscount: pricing.accommodationSubtotalBeforeDiscount ?? pricing.nightlySubtotal,
      accommodationDiscountTotal: pricing.accommodationDiscountTotal,
      accommodationSubtotalAfterDiscount: pricing.accommodationSubtotalAfterDiscount,
      discounts: pricing.discounts ?? [],
      discountPolicySnapshot: pricing.discountPolicySnapshot ?? null,
    } : {}),
    cleaningFee: pricing.cleaningFee,
    amenities: pricing.amenities,
    chargedAmenities: pricing.chargedAmenities,
    amenitiesTotal: pricing.amenitiesTotal,
    taxableSubtotal: pricing.taxableSubtotal,
    taxes: pricing.taxes,
    taxesTotal: pricing.taxesTotal,
    totalAmount: pricing.totalAmount,
    totalAmountCents: pricing.totalAmountCents,
    ...(Array.isArray(pricing.extensionQuotes) ? { extensionQuotes: pricing.extensionQuotes } : {}),
  };
}

function getCurrentGuestCounts(reservation: {
  adults: number | null;
  children: number | null;
  externalRaw: unknown;
  verificationGuestCount: number | null;
}) {
  if (
    Number.isInteger(reservation.adults) &&
    Number.isInteger(reservation.children) &&
    Number(reservation.adults) >= 1 &&
    Number(reservation.children) >= 0
  ) {
    const adults = Number(reservation.adults);
    const children = Number(reservation.children);

    return {
      adults,
      children,
      totalGuests: adults + children,
    };
  }

  const externalRaw = normalizeJsonObject(reservation.externalRaw);
  const metadata = normalizeJsonObject(externalRaw.metadata);
  const fallbackTotal = Math.max(
    1,
    parseGuestCount(reservation.verificationGuestCount, 1)
  );
  const adults = Math.max(1, parseGuestCount(metadata.adults, fallbackTotal));
  const children = parseGuestCount(metadata.children, 0);

  return {
    adults,
    children,
    totalGuests: adults + children,
  };
}

export function hasSecurePreCheckinGuestCountLock(reservation: {
  verificationGuestCount: number | null;
  verificationAcceptedRulesAt: Date | null;
  guestAgreementAcceptance: unknown;
  guestAgreementSignedAt: Date | null;
}) {
  return (
    reservation.verificationGuestCount !== null ||
    reservation.verificationAcceptedRulesAt !== null ||
    reservation.guestAgreementAcceptance !== null ||
    reservation.guestAgreementSignedAt !== null
  );
}

export function assertGuestCountChangeAllowed(input: {
  currentAdults: number;
  currentChildren: number;
  proposedAdults: number;
  proposedChildren: number;
  securePreCheckin: Parameters<
    typeof hasSecurePreCheckinGuestCountLock
  >[0];
}) {
  const guestsChanged =
    input.currentAdults !== input.proposedAdults ||
    input.currentChildren !== input.proposedChildren;

  if (
    guestsChanged &&
    hasSecurePreCheckinGuestCountLock(input.securePreCheckin)
  ) {
    throw new GuestReservationModificationError({
      code: "GUEST_COUNT_LOCKED_AFTER_SECURE_PRECHECKIN",
      message:
        "Guest count cannot be changed after secure pre-check-in has been completed.",
      statusCode: 409,
      details: {
        currentAdults: input.currentAdults,
        currentChildren: input.currentChildren,
      },
    });
  }

  return { guestsChanged };
}

function getNonRefundableScenarios(snapshotValue: unknown) {
  const snapshot = normalizeJsonObject(snapshotValue);

  if (!Array.isArray(snapshot.nonRefundableScenarios)) {
    return [];
  }

  return snapshot.nonRefundableScenarios
    .map((scenario) => String(scenario).trim())
    .filter(Boolean);
}

export function evaluateGuestReservationModificationReduction(input: {
  amountDifferenceCents: number;
  currentCheckIn: Date;
  currentCheckOut: Date;
  proposedCheckIn: Date;
  proposedCheckOut: Date;
  nonRefundableScenarios: string[];
}) {
  if (input.amountDifferenceCents >= 0) {
    return {
      outcome: "NOT_APPLICABLE",
      nonRefundableReasons: [] as string[],
      requiresHostApproval: false,
      refundableReductionAmountCents: 0,
    };
  }

  const nonRefundableReasons: string[] = [];

  if (
    input.proposedCheckIn.getTime() > input.currentCheckIn.getTime() &&
    input.nonRefundableScenarios.includes("DELAYED_ARRIVAL")
  ) {
    nonRefundableReasons.push("DELAYED_ARRIVAL");
  }

  if (
    input.proposedCheckOut.getTime() < input.currentCheckOut.getTime() &&
    input.nonRefundableScenarios.includes("REDUCED_NIGHTS")
  ) {
    nonRefundableReasons.push("REDUCED_NIGHTS");
  }

  if (nonRefundableReasons.length > 0) {
    return {
      outcome: "NO_REFUND_DUE",
      nonRefundableReasons,
      requiresHostApproval: false,
      refundableReductionAmountCents: 0,
    };
  }

  return {
    outcome: "HOST_APPROVAL_REQUIRED",
    nonRefundableReasons,
    requiresHostApproval: true,
    refundableReductionAmountCents: null,
  };
}

export async function getGuestReservationModificationOptions(input: {
  allowInStayExtension?: boolean;
  guestToken: string;
}, dependencies: PreviewDependencies = defaultPreviewDependencies) {
  const now = dependencies.now();
  const reservation = await getEligibleReservationByGuestToken(
    input.guestToken, now, input.allowInStayExtension === true, dependencies
  );
  const currentGuestCounts = getCurrentGuestCounts(reservation);
  const currentSelectedAmenityIds = normalizeSelectedAmenityIds(
    reservation.selectedAmenityIds
  );
  const currentTotalAmount = Number(reservation.totalAmount ?? 0);
  const guestCountLocked = hasSecurePreCheckinGuestCountLock(reservation);

  return {
    managementPhase: reservation.checkIn <= now ? "IN_STAY" : "PRE_STAY",
    modificationAllowed: true,
    constraints: {
      guestCountEditable: reservation.checkIn > now && !guestCountLocked,
      guestCountLockReason: reservation.checkIn <= now ? "IN_STAY_EXTENSION_ONLY" : guestCountLocked
        ? "SECURE_PRECHECKIN_COMPLETED"
        : null,
    },
    reservation: {
      reservationNumber: reservation.reservationNumber,
      version: reservation.updatedAt,
      propertyName: reservation.property.name,
      status: reservation.status,
      paymentState: reservation.paymentState,
      currency: reservation.currency ?? "usd",
      current: {
        checkIn: reservation.checkIn,
        checkOut: reservation.checkOut,
        adults: currentGuestCounts.adults,
        children: currentGuestCounts.children,
        totalGuests: currentGuestCounts.totalGuests,
        selectedAmenityIds: currentSelectedAmenityIds,
        totalAmount: currentTotalAmount,
        totalAmountCents: Math.round(currentTotalAmount * 100),
      },
    },
    property: {
      timezone: reservation.property.timezone,
      checkInTime: reservation.property.checkInTime,
      checkOutTime: reservation.property.checkOutTime,
      maxGuests: reservation.property.maxGuests,
      minimumNights: reservation.property.minimumNights,
      maximumNights: reservation.property.maximumNights,
      optionalAmenities: serializeOptionalAmenities(
        reservation.property.amenities
      ),
    },
  };
}

export async function getGuestReservationModificationPreview(
  input: GuestReservationModificationPreviewInput,
  dependencies: PreviewDependencies = defaultPreviewDependencies
) {
  const guestToken = normalizeGuestToken(input.guestToken);

  if (!guestToken) {
    throw new GuestReservationModificationError({
      code: "MISSING_GUEST_TOKEN",
      message: "Missing guest reservation token.",
      statusCode: 400,
    });
  }

  if (
    !(input.checkIn instanceof Date) ||
    Number.isNaN(input.checkIn.getTime()) ||
    !(input.checkOut instanceof Date) ||
    Number.isNaN(input.checkOut.getTime()) ||
    input.checkOut <= input.checkIn
  ) {
    throw new GuestReservationModificationError({
      code: "INVALID_STAY_DATES",
      message: "Check-out must be after check-in.",
      statusCode: 400,
    });
  }

  if (
    !Number.isInteger(input.adults) ||
    !Number.isInteger(input.children) ||
    input.adults < 1 ||
    input.children < 0
  ) {
    throw new GuestReservationModificationError({
      code: "INVALID_GUEST_COUNT",
      message: "Invalid guest count.",
      statusCode: 400,
    });
  }

  const now = dependencies.now();
  const reservation = await getEligibleReservationByGuestToken(
    guestToken,
    now,
    input.operation === "EXTEND_CHECKOUT_ONLY",
    dependencies
  );

  if (input.checkIn <= now && input.operation !== "EXTEND_CHECKOUT_ONLY") {
    throw new GuestReservationModificationError({
      code: "MODIFIED_CHECK_IN_MUST_BE_IN_FUTURE",
      message: "The modified check-in must be in the future.",
      statusCode: 400,
    });
  }

  const totalGuests = input.adults + input.children;

  if (
    reservation.property.maxGuests &&
    totalGuests > reservation.property.maxGuests
  ) {
    throw new GuestReservationModificationError({
      code: "MAXIMUM_GUESTS_EXCEEDED",
      message: `Maximum guests allowed is ${reservation.property.maxGuests}.`,
      statusCode: 400,
    });
  }

  const currentGuestCounts = getCurrentGuestCounts(reservation);
  const { guestsChanged } = assertGuestCountChangeAllowed({
    currentAdults: currentGuestCounts.adults,
    currentChildren: currentGuestCounts.children,
    proposedAdults: input.adults,
    proposedChildren: input.children,
    securePreCheckin: reservation,
  });

  const selectedAmenityIds = normalizeSelectedAmenityIds(
    input.selectedAmenityIds
  );
  const optionalAmenityIds = new Set(
    reservation.property.amenities.map((amenity) => amenity.id)
  );
  const invalidAmenityIds = selectedAmenityIds.filter(
    (amenityId) => !optionalAmenityIds.has(amenityId)
  );

  if (invalidAmenityIds.length > 0) {
    throw new GuestReservationModificationError({
      code: "INVALID_SELECTED_AMENITIES",
      message: "One or more selected amenities are not available.",
      statusCode: 400,
    });
  }

  let extension: Awaited<ReturnType<typeof previewGuestReservationExtension>> | null = null;
  if (input.operation === "EXTEND_CHECKOUT_ONLY") {
    try {
      extension = await previewGuestReservationExtension({
        reservation: {
          ...reservation, ...currentGuestCounts,
          selectedAmenityIds: normalizeSelectedAmenityIds(reservation.selectedAmenityIds),
          currency: reservation.currency ?? "usd", totalAmount: Number(reservation.totalAmount),
        },
        proposedCheckIn: input.checkIn, proposedCheckOut: input.checkOut,
        proposedAdults: input.adults, proposedChildren: input.children,
        proposedSelectedAmenityIds: selectedAmenityIds,
        propertyTimezone: reservation.property.timezone ?? "",
        propertyCheckOutTime: reservation.property.checkOutTime ?? "11:00",
        maximumNights: reservation.property.maximumNights, now,
      }, { checkAvailability: dependencies.checkAvailability, calculatePricing: dependencies.calculatePricing });
    } catch (error) {
      if (error instanceof InStayExtensionError) {
        throw new GuestReservationModificationError({ code: error.code, message: error.message, statusCode: 409 });
      }
      throw error;
    }
  }
  const availability = extension ? { available: true } : await dependencies.checkAvailability({
    propertyId: reservation.propertyId,
    checkIn: input.checkIn,
    checkOut: input.checkOut,
    excludeReservationId: reservation.id,
  });

  if (!availability.available) {
    throw new GuestReservationModificationError({
      code: "PROPERTY_NOT_AVAILABLE_FOR_SELECTED_DATES",
      message: "The property is not available for the selected dates.",
      statusCode: 409,
      details: {
        conflictType: "conflict" in availability ? availability.conflict?.type ?? null : null,
      },
    });
  }

  const proposedPricing = extension?.proposedPricing ?? await dependencies.calculatePricing({
    propertyId: reservation.propertyId,
    checkIn: input.checkIn,
    checkOut: input.checkOut,
    selectedAmenityIds,
    excludeReservationId: reservation.id,
  });

  if (
    !extension && proposedPricing.nights < (reservation.property.minimumNights ?? 1)
  ) {
    throw new GuestReservationModificationError({
      code: "MINIMUM_STAY_NOT_MET",
      message: `Minimum stay is ${reservation.property.minimumNights ?? 1} night(s).`,
      statusCode: 400,
    });
  }

  if (
    reservation.property.maximumNights &&
    proposedPricing.nights > reservation.property.maximumNights
  ) {
    throw new GuestReservationModificationError({
      code: "MAXIMUM_STAY_EXCEEDED",
      message: `Maximum stay is ${reservation.property.maximumNights} night(s).`,
      statusCode: 400,
    });
  }

  const currentTotalAmount = Number(reservation.totalAmount ?? 0);
  const currentTotalAmountCents = Math.round(currentTotalAmount * 100);

  if (
    !Number.isFinite(currentTotalAmountCents) ||
    currentTotalAmountCents <= 0
  ) {
    throw new GuestReservationModificationError({
      code: "CURRENT_RESERVATION_TOTAL_INVALID",
      message: "The current reservation total is unavailable.",
      statusCode: 409,
    });
  }

  const currentSelectedAmenityIds = normalizeSelectedAmenityIds(
    reservation.selectedAmenityIds
  );
  const datesChanged =
    reservation.checkIn.getTime() !== input.checkIn.getTime() ||
    reservation.checkOut.getTime() !== input.checkOut.getTime();
  const amenitiesChanged = !sameStringSet(
    currentSelectedAmenityIds,
    selectedAmenityIds
  );
  const amountDifferenceCents =
    proposedPricing.totalAmountCents - currentTotalAmountCents;
  const nonRefundableScenarios = getNonRefundableScenarios(
    reservation.cancellationPolicySnapshot
  );
  const reductionPolicy = evaluateGuestReservationModificationReduction({
    amountDifferenceCents,
    currentCheckIn: reservation.checkIn,
    currentCheckOut: reservation.checkOut,
    proposedCheckIn: input.checkIn,
    proposedCheckOut: input.checkOut,
    nonRefundableScenarios,
  });

  const financialAction =
    amountDifferenceCents > 0
      ? "ADDITIONAL_PAYMENT_REQUIRED"
      : amountDifferenceCents < 0
        ? reductionPolicy.outcome === "NO_REFUND_DUE"
          ? "NO_REFUND_DUE_CONFIRMATION_REQUIRED"
          : "REDUCTION_REVIEW_REQUIRED"
        : "NO_PAYMENT_REQUIRED";

  const preview = {
    managementPhase: extension ? "IN_STAY" as const : "PRE_STAY" as const,
    modificationAllowed: true as const,
    reservation: {
      ...(extension ? { stateFingerprint: reservationStateFingerprint(reservation) } : {}),
      reservationNumber: reservation.reservationNumber,
      version: reservation.updatedAt,
      propertyName: reservation.property.name,
      status: reservation.status,
      paymentState: reservation.paymentState,
      currency: reservation.currency ?? "usd",
      current: {
        checkIn: reservation.checkIn,
        checkOut: reservation.checkOut,
        adults: currentGuestCounts.adults,
        children: currentGuestCounts.children,
        totalGuests: currentGuestCounts.totalGuests,
        selectedAmenityIds: currentSelectedAmenityIds,
        totalAmount: currentTotalAmount,
        totalAmountCents: currentTotalAmountCents,
      },
      proposed: {
        checkIn: input.checkIn,
        checkOut: input.checkOut,
        adults: input.adults,
        children: input.children,
        totalGuests,
        selectedAmenityIds,
      },
    },
    property: {
      timezone: reservation.property.timezone,
      checkInTime: reservation.property.checkInTime,
      checkOutTime: reservation.property.checkOutTime,
      maxGuests: reservation.property.maxGuests,
      minimumNights: reservation.property.minimumNights,
      maximumNights: reservation.property.maximumNights,
      optionalAmenities: serializeOptionalAmenities(
        reservation.property.amenities
      ),
    },
    changes: {
      datesChanged,
      guestsChanged,
      amenitiesChanged,
      hasChanges: datesChanged || guestsChanged || amenitiesChanged,
      requiresSecurePreCheckinRefresh: guestsChanged,
    },
    pricing: {
      currentTotalAmount,
      currentTotalAmountCents,
      proposed: serializePublicPricing(proposedPricing),
      amountDifference: amountDifferenceCents / 100,
      amountDifferenceCents,
      additionalPaymentAmountCents: Math.max(0, amountDifferenceCents),
      potentialReductionAmountCents: Math.max(0, -amountDifferenceCents),
      financialAction,
      reductionPolicy,
    },
  };

  return {
    ...preview,
    previewFingerprint:
      buildGuestReservationModificationPreviewFingerprint(preview),
  };
}

export function buildGuestReservationModificationPreviewFingerprint(
  preview: Readonly<{
    reservation: {
      version: Date;
      stateFingerprint?: string;
      currency: string;
      current: {
        checkIn: Date;
        checkOut: Date;
        adults: number;
        children: number;
        selectedAmenityIds: string[];
        totalAmountCents: number;
      };
      proposed: {
        checkIn: Date;
        checkOut: Date;
        adults: number;
        children: number;
        selectedAmenityIds: string[];
      };
    };
    changes: {
      datesChanged: boolean;
      guestsChanged: boolean;
      amenitiesChanged: boolean;
      hasChanges: boolean;
      requiresSecurePreCheckinRefresh: boolean;
    };
    pricing: {
      proposed: unknown;
      amountDifferenceCents: number;
      financialAction: string;
      reductionPolicy: unknown;
    };
  }>
) {
  const canonical = canonicalizePreviewFingerprintValue({
    version: "guest_reservation_modification_preview_v1",
    reservationVersion: preview.reservation.stateFingerprint ?? preview.reservation.version,
    currency: String(preview.reservation.currency ?? "").toLowerCase(),
    current: {
      checkIn: preview.reservation.current.checkIn,
      checkOut: preview.reservation.current.checkOut,
      adults: preview.reservation.current.adults,
      children: preview.reservation.current.children,
      selectedAmenityIds: normalizeSelectedAmenityIds(
        preview.reservation.current.selectedAmenityIds
      ),
      totalAmountCents: preview.reservation.current.totalAmountCents,
    },
    proposed: {
      checkIn: preview.reservation.proposed.checkIn,
      checkOut: preview.reservation.proposed.checkOut,
      adults: preview.reservation.proposed.adults,
      children: preview.reservation.proposed.children,
      selectedAmenityIds: normalizeSelectedAmenityIds(
        preview.reservation.proposed.selectedAmenityIds
      ),
    },
    changes: preview.changes,
    pricing: {
      proposed: preview.pricing.proposed,
      amountDifferenceCents: preview.pricing.amountDifferenceCents,
      financialAction: preview.pricing.financialAction,
      reductionPolicy: preview.pricing.reductionPolicy,
    },
  });

  return createHash("sha256")
    .update(JSON.stringify(canonical), "utf8")
    .digest("hex");
}

export async function confirmGuestReservationModification(
  input: GuestReservationModificationConfirmInput,
  dependencies: ConfirmationDependencies = defaultConfirmationDependencies
) {
  const inStayExtension = input.operation === "EXTEND_CHECKOUT_ONLY";
  if (inStayExtension && input.confirmationSource !== "PIN_AI_GUEST_SERVICES") {
    throw new GuestReservationModificationError({
      code: "PIN_AI_ACTION_PROPOSAL_EVIDENCE_REQUIRED",
      message: "An in-stay extension requires a confirmed Pin AI proposal.", statusCode: 400,
    });
  }
  const guestToken = normalizeGuestToken(input.guestToken);
  const clientRequestId = normalizeClientRequestId(input.clientRequestId);
  const selectedAmenityIds = normalizeSelectedAmenityIds(
    input.selectedAmenityIds
  );
  const acceptNoRefundReduction = input.acceptNoRefundReduction === true;
  const expectedPreviewFingerprint = normalizeOptionalSha256(
    input.expectedPreviewFingerprint,
    "INVALID_EXPECTED_PREVIEW_FINGERPRINT"
  );
  const confirmationSource: GuestReservationModificationConfirmationSource =
    input.confirmationSource ?? "GUEST_MANAGE_RESERVATION";
  const actionProposalId = normalizeOptionalActionProposalId(
    input.actionProposalId
  );
  const actionProposalFingerprint = normalizeOptionalSha256(
    input.actionProposalFingerprint,
    "INVALID_ACTION_PROPOSAL_FINGERPRINT"
  );
  const actionProposalConfirmedAt =
    input.actionProposalConfirmedAt instanceof Date &&
    !Number.isNaN(input.actionProposalConfirmedAt.getTime())
      ? new Date(input.actionProposalConfirmedAt)
      : null;

  if (confirmationSource === "PIN_AI_GUEST_SERVICES") {
    if (
      !expectedPreviewFingerprint ||
      !actionProposalId ||
      !actionProposalFingerprint ||
      !actionProposalConfirmedAt
    ) {
      throw new GuestReservationModificationError({
        code: "PIN_AI_ACTION_PROPOSAL_EVIDENCE_REQUIRED",
        message:
          "Confirmed Pin AI action proposal evidence is required for this reservation modification.",
        statusCode: 400,
      });
    }
  } else if (confirmationSource !== "GUEST_MANAGE_RESERVATION") {
    throw new GuestReservationModificationError({
      code: "INVALID_RESERVATION_MODIFICATION_CONFIRMATION_SOURCE",
      message: "Unsupported reservation modification confirmation source.",
      statusCode: 400,
    });
  }

  if (!guestToken) {
    throw new GuestReservationModificationError({
      code: "MISSING_GUEST_TOKEN",
      message: "Missing guest reservation token.",
      statusCode: 400,
    });
  }

  const requestFingerprint =
    buildGuestReservationModificationRequestFingerprint({
      ...(inStayExtension ? { operation: "EXTEND_CHECKOUT_ONLY" as const } : {}),
      checkIn: input.checkIn,
      checkOut: input.checkOut,
      adults: input.adults,
      children: input.children,
      selectedAmenityIds,
      acceptNoRefundReduction,
    });
  const now = dependencies.now();
  if (actionProposalConfirmedAt && actionProposalConfirmedAt > now) {
    throw new GuestReservationModificationError({ code: "PIN_AI_ACTION_PROPOSAL_EVIDENCE_REQUIRED", message: "Proposal confirmation cannot be in the future.", statusCode: 400 });
  }
  const existingReplay = await dependencies.client.reservationModification.findFirst({
    where: {
      clientRequestId,
      reservation: {
        guestToken,
        OR: [
          { guestTokenExpiresAt: null },
          { guestTokenExpiresAt: { gt: now } },
        ],
      },
    },
  });

  if (existingReplay) {
    if (existingReplay.requestFingerprint !== requestFingerprint) {
      throw new GuestReservationModificationError({
        code: "CLIENT_REQUEST_ID_REUSED",
        message: "This client request ID was already used for another change.",
        statusCode: 409,
      });
    }

    return {
      ok: true,
      idempotentReplay: true,
      modification: serializeReservationModification(existingReplay),
    };
  }

  const preview = await getGuestReservationModificationPreview({
    ...(inStayExtension ? { operation: "EXTEND_CHECKOUT_ONLY" as const } : {}),
    guestToken,
    checkIn: input.checkIn,
    checkOut: input.checkOut,
    adults: input.adults,
    children: input.children,
    selectedAmenityIds,
  }, dependencies);

  if (
    expectedPreviewFingerprint &&
    preview.previewFingerprint !== expectedPreviewFingerprint
  ) {
    throw new GuestReservationModificationError({
      code: "RESERVATION_MODIFICATION_PREVIEW_CHANGED",
      message:
        "The reservation modification preview changed after it was quoted. Review the updated terms before continuing.",
      statusCode: 409,
      details: {
        expectedPreviewFingerprint,
        currentPreviewFingerprint: preview.previewFingerprint,
      },
    });
  }

  if (!preview.changes.hasChanges) {
    throw new GuestReservationModificationError({
      code: "RESERVATION_MODIFICATION_HAS_NO_CHANGES",
      message: "The proposed reservation is identical to the current reservation.",
      statusCode: 400,
    });
  }

  const financialAction = preview.pricing
    .financialAction as ReservationModificationFinancialAction;

  if (
    financialAction ===
      ReservationModificationFinancialAction.NO_REFUND_DUE_CONFIRMATION_REQUIRED &&
    !acceptNoRefundReduction
  ) {
    throw new GuestReservationModificationError({
      code: "NO_REFUND_REDUCTION_CONFIRMATION_REQUIRED",
      message: "Explicit confirmation of the non-refundable reduction is required.",
      statusCode: 400,
      details: preview.pricing.reductionPolicy,
    });
  }

  const baseReservation = await getEligibleReservationByGuestToken(
    guestToken,
    now, inStayExtension, dependencies
  );

  if (
    inStayExtension
      ? reservationStateFingerprint(baseReservation) !== preview.reservation.stateFingerprint
      : baseReservation.updatedAt.getTime() !== preview.reservation.version.getTime()
  ) {
    throw new GuestReservationModificationError({
      code: "RESERVATION_CHANGED_RETRY_PREVIEW",
      message: "The reservation changed while the modification was being prepared.",
      statusCode: 409,
    });
  }

  const initialStatus = getGuestReservationModificationInitialStatus(
    financialAction
  );
  const additionalChargeAmountCents = Math.max(
    0,
    preview.pricing.amountDifferenceCents
  );
  const incrementalSplit =
    additionalChargeAmountCents > 0
      ? calculateDirectBookingModificationConnectFee({
          additionalChargeAmountCents,
          platformFeePercent: getModificationPlatformFeePercent(),
        })
      : null;
  const confirmedAt = dependencies.now();
  const checkoutExpiresAt =
    initialStatus === ReservationModificationStatus.AWAITING_PAYMENT
      ? new Date(Math.min(confirmedAt.getTime() + 60 * 60 * 1000,
          inStayExtension ? baseReservation.checkOut.getTime() : Infinity))
      : null;
  if (inStayExtension && checkoutExpiresAt && checkoutExpiresAt.getTime() <= confirmedAt.getTime() + IN_STAY_EXTENSION_MIN_PAYMENT_WINDOW_MS) {
    throw new GuestReservationModificationError({
      code: "RESERVATION_MODIFICATION_CHECKOUT_WINDOW_EXPIRED",
      message: "Insufficient payment time remains before the original checkout.", statusCode: 409,
    });
  }
  const activeStatuses = [
    ReservationModificationStatus.AWAITING_PAYMENT,
    ReservationModificationStatus.PAYMENT_PROCESSING,
    ReservationModificationStatus.HOST_APPROVAL_REQUIRED,
    ReservationModificationStatus.APPLYING,
  ];

  const modification = await dependencies.client.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT "id"
      FROM "Reservation"
      WHERE "id" = ${baseReservation.id}
      FOR UPDATE
    `;

    const currentReservation = await tx.reservation.findUnique({
      where: { id: baseReservation.id },
    });

    if (
      !currentReservation ||
      (inStayExtension
        ? reservationStateFingerprint(currentReservation) !== preview.reservation.stateFingerprint
        : currentReservation.updatedAt.getTime() !== baseReservation.updatedAt.getTime()) ||
      currentReservation.status !== ReservationStatus.ACTIVE ||
      currentReservation.paymentState !== PaymentState.PAID ||
      (inStayExtension
        ? currentReservation.checkIn > dependencies.now() || currentReservation.checkOut <= dependencies.now()
        : currentReservation.checkIn <= confirmedAt)
    ) {
      throw new GuestReservationModificationError({
        code: "RESERVATION_CHANGED_RETRY_PREVIEW",
        message: "The reservation changed before the modification was saved.",
        statusCode: 409,
      });
    }

    const replayInsideLock = await tx.reservationModification.findUnique({
      where: {
        reservationId_clientRequestId: {
          reservationId: baseReservation.id,
          clientRequestId,
        },
      },
    });

    if (replayInsideLock) {
      if (replayInsideLock.requestFingerprint !== requestFingerprint) {
        throw new GuestReservationModificationError({
          code: "CLIENT_REQUEST_ID_REUSED",
          message: "This client request ID was already used for another change.",
          statusCode: 409,
        });
      }

      return {
        record: replayInsideLock,
        idempotentReplay: true,
      };
    }

    await tx.reservationModification.updateMany({
      where: {
        reservationId: baseReservation.id,
        status: ReservationModificationStatus.AWAITING_PAYMENT,
        checkoutExpiresAt: { lte: confirmedAt },
      },
      data: {
        status: ReservationModificationStatus.EXPIRED,
        expiredAt: confirmedAt,
      },
    });

    const activeModification = await tx.reservationModification.findFirst({
      where: {
        reservationId: baseReservation.id,
        status: { in: activeStatuses },
      },
      select: {
        id: true,
        status: true,
      },
    });

    if (activeModification) {
      throw new GuestReservationModificationError({
        code: "ACTIVE_RESERVATION_MODIFICATION_EXISTS",
        message: "Another reservation modification is already in progress.",
        statusCode: 409,
        details: activeModification,
      });
    }

    const currentGuestCounts = getCurrentGuestCounts(baseReservation);
    const currentSelectedAmenityIds = normalizeSelectedAmenityIds(
      baseReservation.selectedAmenityIds
    );

    const createdModification = await tx.reservationModification.create({
      data: {
        reservationId: baseReservation.id,
        clientRequestId,
        requestFingerprint,
        status: initialStatus,
        financialAction,
        baseReservationUpdatedAt: baseReservation.updatedAt,
        currentCheckIn: baseReservation.checkIn,
        currentCheckOut: baseReservation.checkOut,
        proposedCheckIn: input.checkIn,
        proposedCheckOut: input.checkOut,
        currentAdults: currentGuestCounts.adults,
        currentChildren: currentGuestCounts.children,
        proposedAdults: input.adults,
        proposedChildren: input.children,
        currentSelectedAmenityIds,
        proposedSelectedAmenityIds: selectedAmenityIds,
        currentPricing: (baseReservation.pricingBreakdown ?? {
          totalAmount: preview.pricing.currentTotalAmount,
          totalAmountCents: preview.pricing.currentTotalAmountCents,
        }) as any,
        proposedPricing: preview.pricing.proposed as any,
        reductionPolicy: preview.pricing.reductionPolicy as any,
        requestSource: confirmationSource,
        guestConfirmation: {
          ...(inStayExtension ? { operation: "EXTEND_CHECKOUT_ONLY",
            reservationStateFingerprint: preview.reservation.stateFingerprint } : {}),
          confirmed: true,
          confirmedAt: confirmedAt.toISOString(),
          source: confirmationSource,
          acceptedNoRefundReduction:
            financialAction ===
            ReservationModificationFinancialAction.NO_REFUND_DUE_CONFIRMATION_REQUIRED,
          ...(confirmationSource === "PIN_AI_GUEST_SERVICES"
            ? {
                actionProposalId,
                actionProposalFingerprint,
                actionProposalConfirmedAt:
                  actionProposalConfirmedAt!.toISOString(),
                expectedPreviewFingerprint,
                confirmedPreviewFingerprint: preview.previewFingerprint,
              }
            : {}),
        },
        currentTotalAmount: preview.pricing.currentTotalAmount,
        proposedTotalAmount: preview.pricing.proposed.totalAmount,
        amountDifference: preview.pricing.amountDifference,
        additionalChargeAmount: additionalChargeAmountCents / 100,
        additionalPlatformFeeAmount:
          (incrementalSplit?.additionalPlatformFeeAmountCents ?? 0) / 100,
        additionalHostPayoutAmount:
          (incrementalSplit?.additionalHostPayoutAmountCents ?? 0) / 100,
        currency: preview.reservation.currency,
        checkoutExpiresAt,
      },
    });

    return {
      record: createdModification,
      idempotentReplay: false,
    };
  });

  return {
    ok: true,
    idempotentReplay: modification.idempotentReplay,
    modification: serializeReservationModification(modification.record),
  };
}
