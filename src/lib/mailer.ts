import { DIRECT_PRECHECKIN_EMAIL_TAG, directPrecheckinScope } from "../services/guest-journey-direct-precheckin-scope.js";
import { resolveCanaryResendTestMode } from "../services/guest-journey-canary-resend-test-mode.js";
import { CANARY_EMAIL_TAG, isCanaryMessageId } from "../services/guest-journey-canary-receipt-scope.js";
import { Resend } from "resend";
import { guestPinAIInformationEnabled } from "../pin-ai/guest-information-availability.js";
import { getEmailSender } from "./email-senders.js";
import { buildGuestIncidentEmail, type GuestIncidentEmail } from "./email-templates/guestIncidentEmail.js";
import {
  buildGuestReservationEmail,
} from "./email-templates/guestReservationEmail.js";
import {
  getGuestIntlLocale,
  resolveGuestLanguage,
  type GuestLanguage,
} from "../services/guest-language.service.js";
import type {
  RenderedCancellationPolicy,
} from "../services/cancellation-policy-renderer.js";

const resendApiKey = String(process.env.RESEND_API_KEY ?? "").trim();
const isProd = process.env.NODE_ENV === "production";

const resend = resendApiKey ? new Resend(resendApiKey) : null;
// Capture provenance with the client; later environment edits cannot relabel it.
const resendDeliveryAccountKey = String(process.env.MESSAGE_DELIVERY_RESEND_ACCOUNT_KEY ?? "").trim();
export function getResendDeliveryAccountKey(): string {
  if (!resend || !/^[a-zA-Z0-9_-]{1,100}$/.test(resendDeliveryAccountKey)) {
    throw new Error("DELIVERY_RESEND_ACCOUNT_UNCONFIGURED");
  }
  return resendDeliveryAccountKey;
}

// Durable incident notices require a real provider acknowledgement even outside production.
export async function sendGuestIncidentHostNotice(input: GuestIncidentEmail): Promise<string> {
  if (!resend) throw Object.assign(new Error("PIN_AI_INCIDENT_EMAIL_UNCONFIGURED"), { statusCode: 400 });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      resend.emails.send({ from: getEmailSender("incidents"), to: input.to, ...buildGuestIncidentEmail(input) },
        { idempotencyKey: input.idempotencyKey }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("PIN_AI_INCIDENT_EMAIL_TIMEOUT")), 20_000); }),
    ]);
    if (result.error) throw Object.assign(new Error("PIN_AI_INCIDENT_EMAIL_REJECTED"), {
      statusCode: (result.error as { statusCode?: number }).statusCode,
    });
    if (!result.data?.id) throw new Error("PIN_AI_INCIDENT_EMAIL_ACK_MISSING");
    return result.data.id;
  } finally { if (timer) clearTimeout(timer); }
}

type SendResetPasswordEmailInput = {
  to: string;
  resetUrl: string;
};

type SendSalesFollowUpEmailInput = {
  to: string;
  name?: string | null;
};

export type SendGuestContactRecoveryHostNoticeInput = {
  to: string;
  hostName?: string | null;
  reservationNumber: string;
  propertyName: string;
  sourceName: string;
  missingFields: string[];
  reservationDetailUrl: string;
  idempotencyKey: string;
};

export type SendGuestPreCheckinEmailInput = {
  canaryMessageLogId?: string;
  directPrecheckinMessageLogId?: string;
  directBookingUrl?: string | null;
  arrivalLocation?: string | null;
  to: string;
  replyTo?: string | null;
  reservationNumber: string;
  guestName?: string | null;
  propertyName: string;
  checkIn: Date;
  propertyTimeZone?: string | null;
  address?: string | null;
  mapsLink?: string | null;
  verificationUrl?: string | null;
  preferredLanguage?: string | null;
};

type SendGuestAccessPasscodeEmailInput = {
  guestAppUrl?: string | null;
  arrivalLocation?: string | null;
  to: string;
  replyTo?: string | null;
  reservationNumber: string;
  guestName?: string | null;
  propertyName: string;
  passcode: string;
  unlockKey?: string | null;
  validFrom: Date;
  validUntil: Date;
  propertyTimeZone?: string | null;
  preferredLanguage?: string | null;
};

type CancellationRefundRuleEmailInput = {
  minHoursBeforeCheckIn: number;
  refundPercent: number;
  label: string;
  description?: string | null;
};

type SendDirectBookingGuestConfirmationInput = {
  pinAIPropertyScope?: { organizationId: string; propertyId: string };
  demoSimulation?: boolean;
  demoPrecheckinRequired?: boolean;
  demoGuestAgreement?: {
    title: string;
    version: string;
    agreementText: string;
  };
  to: string;
  replyTo?: string | null;
  reservationNumber: string;
  guestName?: string | null;
  propertyName: string;
  checkIn: Date;
  checkOut: Date;
  propertyTimeZone?: string | null;
  totalAmount?: number | null;
  currency?: string | null;
  manageReservationUrl?: string | null;
  verificationUrl?: string | null;
  identityVerificationRequired?: boolean;
  cancellationPolicyName?: string | null;
  cancellationPolicyType?: string | null;
  cancellationPolicySummary?: string | null;
  refundBasis?: string | null;
  refundRules?: CancellationRefundRuleEmailInput[] | null;

  cancellationPolicyPresentation?:
    | RenderedCancellationPolicy
    | null;

  preferredLanguage?: string | null;
};

type SendReviewInvitationEmailInput = {
  to: string;
  replyTo?: string | null;
  guestName?: string | null;
  propertyName: string;
  reviewUrl: string;
  preferredLanguage?: string | null;
  idempotencyKey: string;
};

function getSafeReviewUrl(value: string) {
  try {
    const url = new URL(String(value ?? "").trim());
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname) return null;
    if (isProd && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

export async function sendPropertyProtectionGuestDamageNotice(
  input: SendPropertyProtectionGuestDamageNoticeInput
) {
  const language = resolveGuestLanguage(input.preferredLanguage);
  const isSpanish = language === "es";
  const safeManageUrl = getSafeUrl(input.manageReservationUrl);

  if (!safeManageUrl) {
    throw new Error("Property Protection manage reservation URL is invalid");
  }

  const greeting = input.guestName?.trim()
    ? `${isSpanish ? "Hola" : "Hi"} ${escapeHtml(input.guestName.trim())},`
    : isSpanish
      ? "Hola,"
      : "Hi,";

  if (!resend) {
    if (isProd) {
      throw new Error("RESEND_API_KEY missing in production");
    }

    return { ok: true, mode: "console" };
  }

  const subject = isSpanish
    ? `Actualización de Protección de la propiedad — Reservación #${input.reservationNumber}`
    : `Property Protection update — Reservation #${input.reservationNumber}`;

  const { data, error } = await resend.emails.send(
    {
      from: getEmailSender("incidents"),
      to: input.to,
      ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      subject,
      html: `
        <div style="font-family:Arial,sans-serif;color:#111827;line-height:1.6;max-width:640px;margin:auto">
          <div style="background:linear-gradient(135deg,#020617,#1d4ed8);color:#fff;border-radius:18px;padding:24px;margin-bottom:20px">
            <p style="margin:0 0 8px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;font-weight:800">
              ${isSpanish ? "Protección de la propiedad" : "Property Protection"}
            </p>
            <h1 style="margin:0;font-size:26px;line-height:1.2">
              ${isSpanish ? "Hay una actualización en su reservación" : "There is an update to your reservation"}
            </h1>
          </div>
          <p>${greeting}</p>
          <p>
            ${isSpanish
              ? `Se ha registrado una actualización relacionada con Protección de la propiedad para su reservación #${escapeHtml(input.reservationNumber)} en ${escapeHtml(input.propertyName)}.`
              : `A Property Protection update has been recorded for reservation #${escapeHtml(input.reservationNumber)} at ${escapeHtml(input.propertyName)}.`}
          </p>
          <p>
            ${isSpanish
              ? "Revise los detalles en Administrar reservación. No se ha realizado ningún cargo por esta actualización."
              : "Review the details in Manage reservation. No charge has been made for this update."}
          </p>
          <p style="margin:24px 0">
            <a href="${escapeHtml(safeManageUrl)}" style="display:inline-block;background:#1d4ed8;color:#fff;text-decoration:none;padding:13px 18px;border-radius:10px;font-weight:800">
              ${isSpanish ? "Administrar reservación" : "Manage reservation"}
            </a>
          </p>
          <p style="color:#6b7280;font-size:13px">
            ${isSpanish
              ? "Los detalles y el estado vigente del caso se mantienen en su portal seguro de reservación."
              : "The current case details and status are maintained in your secure reservation portal."}
          </p>
        </div>
      `,
    },
    { idempotencyKey: input.idempotencyKey }
  );

  if (error) {
    throw new Error(`Resend Property Protection notice failed: ${error.name}`);
  }

  return { ok: true, mode: "resend", data };
}

export async function sendPropertyProtectionGuestClosureNotice(
  input: SendPropertyProtectionGuestClosureNoticeInput
) {
  const language = resolveGuestLanguage(input.preferredLanguage);
  const isSpanish = language === "es";
  const safeManageUrl = getSafeUrl(input.manageReservationUrl);

  if (!safeManageUrl) {
    throw new Error("Property Protection manage reservation URL is invalid");
  }

  const greeting = input.guestName?.trim()
    ? `${isSpanish ? "Hola" : "Hi"} ${escapeHtml(input.guestName.trim())},`
    : isSpanish
      ? "Hola,"
      : "Hi,";

  if (!resend) {
    if (isProd) {
      throw new Error("RESEND_API_KEY missing in production");
    }
    return { ok: true, mode: "console" };
  }

  const subject = isSpanish
    ? `Caso de Protección de la propiedad cerrado — Reservación #${input.reservationNumber}`
    : `Property Protection case closed — Reservation #${input.reservationNumber}`;

  const { data, error } = await resend.emails.send(
    {
      from: getEmailSender("incidents"),
      to: input.to,
      ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      subject,
      html: `
        <div style="font-family:Arial,sans-serif;color:#111827;line-height:1.6;max-width:640px;margin:auto">
          <div style="background:linear-gradient(135deg,#020617,#1d4ed8);color:#fff;border-radius:18px;padding:24px;margin-bottom:20px">
            <p style="margin:0 0 8px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;font-weight:800">
              ${isSpanish ? "Protección de la propiedad" : "Property Protection"}
            </p>
            <h1 style="margin:0;font-size:26px;line-height:1.2">
              ${isSpanish ? "El caso fue cerrado" : "The case has been closed"}
            </h1>
          </div>
          <p>${greeting}</p>
          <p>
            ${isSpanish
              ? `El caso de Protección de la propiedad relacionado con su reservación #${escapeHtml(input.reservationNumber)} en ${escapeHtml(input.propertyName)} fue cerrado.`
              : `The Property Protection case related to reservation #${escapeHtml(input.reservationNumber)} at ${escapeHtml(input.propertyName)} has been closed.`}
          </p>
          <p>
            ${isSpanish
              ? "No se ha realizado ningún cargo. Puede revisar el estado final en Administrar reservación."
              : "No charge has been made. You can review the final status in Manage reservation."}
          </p>
          <p style="margin:24px 0">
            <a href="${escapeHtml(safeManageUrl)}" style="display:inline-block;background:#1d4ed8;color:#fff;text-decoration:none;padding:13px 18px;border-radius:10px;font-weight:800">
              ${isSpanish ? "Administrar reservación" : "Manage reservation"}
            </a>
          </p>
        </div>
      `,
    },
    { idempotencyKey: input.idempotencyKey }
  );

  if (error) {
    throw new Error(
      `Resend Property Protection closure notice failed: ${error.name}`
    );
  }

  return { ok: true, mode: "resend", data };
}

export async function sendPropertyProtectionHostGuestResponseNotice(
  input: SendPropertyProtectionHostGuestResponseNoticeInput
) {
  const safeReservationUrl = getSafeUrl(input.reservationDetailUrl);
  if (!safeReservationUrl) {
    throw new Error("Property Protection reservation detail URL is invalid");
  }

  if (
    input.guestResponse !== "ACCEPTED" &&
    input.guestResponse !== "DISPUTED"
  ) {
    throw new Error("Property Protection host notice requires a final response");
  }

  const safeHostName = escapeHtml(input.hostName?.trim() || "Host");
  const safeReservationNumber = escapeHtml(input.reservationNumber);
  const safePropertyName = escapeHtml(input.propertyName);
  const accepted = input.guestResponse === "ACCEPTED";

  if (!resend) {
    if (isProd) {
      throw new Error("RESEND_API_KEY missing in production");
    }
    return { ok: true, mode: "console" };
  }

  const { data, error } = await resend.emails.send(
    {
      from: getEmailSender("incidents"),
      to: input.to,
      subject:
        `Property Protection response / Respuesta — Reservation #${input.reservationNumber}`,
      html: `
        <div style="font-family:Arial,sans-serif;color:#111827;line-height:1.6;max-width:640px;margin:auto">
          <div style="background:linear-gradient(135deg,#020617,#1d4ed8);color:#fff;border-radius:18px;padding:24px;margin-bottom:20px">
            <p style="margin:0 0 8px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;font-weight:800">
              Property Protection / Protección de la propiedad
            </p>
            <h1 style="margin:0;font-size:26px;line-height:1.2">
              Guest response recorded / Respuesta registrada
            </h1>
          </div>
          <p>Hi ${safeHostName},</p>
          <p>
            The guest <strong>${accepted ? "accepted" : "disputed"}</strong>
            the approved Property Protection report for reservation
            #${safeReservationNumber} at ${safePropertyName}.
          </p>
          <p>
            No charge has been made. Open Reservation Detail to review the
            current case status${accepted ? "." : " and the guest's explanation."}
          </p>
          <hr style="border:0;border-top:1px solid #e5e7eb;margin:22px 0" />
          <p>Hola ${safeHostName},</p>
          <p>
            El huésped <strong>${accepted ? "aceptó" : "disputó"}</strong>
            el reporte aprobado de Protección de la propiedad para la
            reservación #${safeReservationNumber} en ${safePropertyName}.
          </p>
          <p>
            No se ha realizado ningún cargo. Abra Detalle de la reservación
            para revisar el estado vigente del caso${accepted ? "." : " y la explicación del huésped."}
          </p>
          <p style="margin:24px 0">
            <a href="${escapeHtml(safeReservationUrl)}" style="display:inline-block;background:#1d4ed8;color:#fff;text-decoration:none;padding:13px 18px;border-radius:10px;font-weight:800">
              Open Reservation Detail / Abrir detalle
            </a>
          </p>
          <p style="color:#6b7280;font-size:13px">
            The full case remains inside the authenticated Pin&amp;Go Dashboard.
            El expediente completo permanece dentro del Dashboard autenticado de Pin&amp;Go.
          </p>
        </div>
      `,
    },
    { idempotencyKey: input.idempotencyKey }
  );

  if (error) {
    throw new Error(
      `Resend Property Protection host response notice failed: ${error.name}`
    );
  }

  return { ok: true, mode: "resend", data };
}

export async function sendReviewInvitationEmail(input: SendReviewInvitationEmailInput) {
  const language = resolveGuestLanguage(input.preferredLanguage);
  const isSpanish = language === "es";
  const safeUrl = getSafeReviewUrl(input.reviewUrl);
  if (!safeUrl) throw new Error("Review invitation URL is invalid");
  if (!resend) {
    if (isProd) throw new Error("RESEND_API_KEY missing in production");
    return { ok: true, mode: "console" };
  }
  const greeting = input.guestName?.trim()
    ? `${isSpanish ? "Hola" : "Hi"} ${escapeHtml(input.guestName.trim())},`
    : isSpanish ? "Hola," : "Hi,";
  const { data, error } = await resend.emails.send({
    from: getEmailSender("reservations"),
    to: input.to,
    ...(input.replyTo ? { replyTo: input.replyTo } : {}),
    subject: isSpanish
      ? `¿Cómo fue su estadía en ${input.propertyName}?`
      : `How was your stay at ${input.propertyName}?`,
    html: `<div style="font-family:Arial,sans-serif;color:#173d31;line-height:1.6;max-width:640px;margin:auto">
      <p>${greeting}</p><h2>${isSpanish ? "Comparta su experiencia" : "Share your experience"}</h2>
      <p>${isSpanish ? `Gracias por hospedarse en ${escapeHtml(input.propertyName)}.` : `Thank you for staying at ${escapeHtml(input.propertyName)}.`}</p>
      <p><a href="${escapeHtml(safeUrl)}" style="display:inline-block;background:#173d31;color:#fff;text-decoration:none;padding:13px 18px;border-radius:10px;font-weight:700">${isSpanish ? "Evaluar mi estadía" : "Review my stay"}</a></p>
      <p style="color:#52665d;font-size:13px">${isSpanish ? "Este enlace seguro es personal, de un solo uso y vence 30 días después del checkout." : "This secure link is personal, single-use, and expires 30 days after checkout."}</p>
    </div>`,
  }, { idempotencyKey: input.idempotencyKey });
  if (error) throw new Error(`Resend review invitation failed: ${error.name}`);
  return { ok: true, mode: "resend", data };
}

export type SendPropertyProtectionGuestDamageNoticeInput = {
  to: string;
  replyTo?: string | null;
  reservationNumber: string;
  guestName?: string | null;
  propertyName: string;
  manageReservationUrl: string;
  preferredLanguage?: string | null;
  idempotencyKey: string;
};

export type SendPropertyProtectionGuestClosureNoticeInput = {
  to: string;
  replyTo?: string | null;
  reservationNumber: string;
  guestName?: string | null;
  propertyName: string;
  manageReservationUrl: string;
  preferredLanguage?: string | null;
  idempotencyKey: string;
};

export type SendPropertyProtectionHostGuestResponseNoticeInput = {
  to: string;
  hostName?: string | null;
  reservationNumber: string;
  propertyName: string;
  guestResponse: "ACCEPTED" | "DISPUTED";
  reservationDetailUrl: string;
  idempotencyKey: string;
};

type SendDirectBookingHostNotificationInput = {
  demoSimulation?: boolean;
  to: string;
  reservationNumber: string;
  hostName?: string | null;
  propertyName: string;
  guestName: string;
  guestEmail?: string | null;
  guestPhone?: string | null;
  checkIn: Date;
  checkOut: Date;
  propertyTimeZone?: string | null;
  totalAmount?: number | null;
  currency?: string | null;
};

export type SendDeviceGatewayCriticalAlertEmailInput = {
  to: string[];
  propertyName: string;
  lockName: string;
  reservationNumber?: string | null;
  checkIn: Date;
  propertyTimeZone?: string | null;
  connectivityIssue?: "GATEWAY_OFFLINE" | "LOCK_LINK_STALE";
  stayPhase?: "PRE_ARRIVAL" | "IN_STAY";
};

type SendManualReservationGuestConfirmationInput = {
  to: string;
  replyTo?: string | null;
  reservationNumber: string | null;
  guestName?: string | null;
  propertyName: string;
  checkIn: Date;
  checkOut: Date;
  propertyTimeZone?: string | null;
  verificationUrl: string;
  preferredLanguage?: string | null;
};

type SendManualReservationGuestCancellationEmailInput = {
  to: string;
  replyTo?: string | null;
  reservationNumber: string;
  guestName?: string | null;
  propertyName: string;
  checkIn: Date;
  checkOut: Date;
  propertyTimeZone?: string | null;
  cancelledAt: Date | string;
  reason: string;
  preferredLanguage?: string | null;
};

type SendDirectBookingGuestCancellationEmailInput = {
  idempotencyKey?: string;
  to: string;
  replyTo?: string | null;
  reservationNumber: string;
  guestName?: string | null;
  propertyName: string;
  checkIn: Date;
  checkOut: Date;
  propertyTimeZone?: string | null;
  totalAmount?: number | null;
  currency?: string | null;
  cancelledAt?: Date | string | null;
  refundExecution?: string | null;
  refundAmount?: number | null;
  refundStatus?: string | null;
  stripeRefundId?: string | null;
  refundMode?: string | null;
  refundBasis?: string | null;
  nonRefundableAmount?: number | null;
  manageReservationUrl?: string | null;
  preferredLanguage?: string | null;
};

type SendDirectBookingHostCancellationNotificationInput = {
  idempotencyKey?: string;
  to: string;
  reservationNumber: string;
  hostName?: string | null;
  propertyName: string;
  guestName: string;
  guestEmail?: string | null;
  guestPhone?: string | null;
  checkIn: Date;
  checkOut: Date;
  propertyTimeZone?: string | null;
  totalAmount?: number | null;
  currency?: string | null;
  cancelledAt?: Date | string | null;
  refundExecution?: string | null;
  refundAmount?: number | null;
  refundStatus?: string | null;
  stripeRefundId?: string | null;
  refundMode?: string | null;
  refundBasis?: string | null;
  paymentState?: string | null;
  hostPayoutStatus?: string | null;
};

function escapeHtml(value: unknown) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function getSafeUrl(value?: string | null) {
  const url = String(value ?? "").trim();

  if (!url) return null;

  if (!/^https?:\/\//i.test(url)) {
    return null;
  }

  return url;
}

const DEFAULT_BOOKING_EMAIL_TIME_ZONE = "America/Puerto_Rico";

function normalizePropertyTimeZone(value?: string | null) {
  const timeZone = String(value ?? "").trim() || DEFAULT_BOOKING_EMAIL_TIME_ZONE;

  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
    return timeZone;
  } catch {
    return DEFAULT_BOOKING_EMAIL_TIME_ZONE;
  }
}

function formatBookingDate(
  date: Date,
  timeZone?: string | null,
  language: GuestLanguage = "en"
) {
  const safeTimeZone = normalizePropertyTimeZone(timeZone);

  return new Intl.DateTimeFormat(getGuestIntlLocale(language), {
    timeZone: safeTimeZone,
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(date);
}

function formatBookingDateTime(
  value?: Date | string | null,
  timeZone?: string | null,
  language: GuestLanguage = "en"
) {
  if (!value) return language === "es" ? "No disponible" : "Not available";

  const date = value instanceof Date ? value : new Date(value);

  if (Number.isNaN(date.getTime())) {
    return language === "es" ? "No disponible" : "Not available";
  }

  const safeTimeZone = normalizePropertyTimeZone(timeZone);

  return new Intl.DateTimeFormat(getGuestIntlLocale(language), {
    timeZone: safeTimeZone,
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(date);
}

function formatBookingAmount(
  amount?: number | null,
  currency?: string | null,
  language: GuestLanguage = "en"
) {
  if (amount === null || amount === undefined || !Number.isFinite(Number(amount))) {
    return language === "es" ? "No disponible" : "Not available";
  }

  return new Intl.NumberFormat(getGuestIntlLocale(language), {
    style: "currency",
    currency: (currency || "usd").toUpperCase(),
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number(amount));
}

function formatRefundBasis(
  value?: string | null,
  language: GuestLanguage = "en"
) {
  const isSpanish = language === "es";
  if (value === "NIGHTLY_SUBTOTAL") {
    return isSpanish ? "Solo subtotal de noches" : "Nightly subtotal only";
  }

  if (value === "NIGHTLY_PLUS_CLEANING") {
    return isSpanish ? "Subtotal de noches + limpieza" : "Nightly subtotal + cleaning fee";
  }

  if (value === "CUSTOM") {
    return isSpanish ? "Base reembolsable personalizada" : "Custom refundable base";
  }

  return isSpanish ? "Importe total de la reservación" : "Total reservation amount";
}

function formatCancellationWindow(hours: number) {
  if (!Number.isFinite(hours) || hours <= 0) {
    return "After the final refund window";
  }

  const days = hours / 24;

  if (Number.isInteger(days) && days >= 1) {
    return `${days} day${days === 1 ? "" : "s"} or more before check-in`;
  }

  return `${hours} hour${hours === 1 ? "" : "s"} or more before check-in`;
}

function getRefundExecutionTitle(
  value?: string | null,
  language: GuestLanguage = "en"
) {
  const isSpanish = language === "es";
  if (value === "FULL_REFUND_EXECUTED") {
    return isSpanish ? "Reembolso procesado" : "Refund processed";
  }

  if (value === "PARTIAL_REFUND_EXECUTED") {
    return isSpanish ? "Reembolso parcial procesado" : "Partial refund processed";
  }

  if (value === "NO_REFUND_DUE") {
    return isSpanish ? "Reservación cancelada sin reembolso" : "Reservation cancelled with no refund";
  }

  if(value==="REFUND_PENDING_STRIPE")return isSpanish?"Reembolso pendiente de Stripe":"Refund pending Stripe confirmation";
  if(value==="REFUND_REVIEW_STRIPE")return isSpanish?"Reembolso requiere revisión":"Refund requires review";
  if (value === "REFUND_PENDING_PROPERTY_WORKFLOW") {
    return isSpanish ? "Reembolso pendiente del proceso de la propiedad" : "Refund pending property workflow";
  }

  if (value === "HOST_APPROVAL_REQUIRED") {
    return isSpanish ? "Se requiere aprobación del anfitrión" : "Host approval required";
  }

  return isSpanish ? "Cancelación registrada" : "Cancellation recorded";
}

function getRefundExecutionBody({
  refundExecution,
  refundAmount,
  currency,
  refundBasis,
  language = "en",
}: {
  refundExecution?: string | null;
  refundAmount?: number | null;
  currency?: string | null;
  refundBasis?: string | null;
  language?: GuestLanguage;
}) {
  const isSpanish = language === "es";
  const amountLabel = formatBookingAmount(refundAmount, currency, language);
  const basisLabel = formatRefundBasis(refundBasis, language);

  if (refundExecution === "FULL_REFUND_EXECUTED") {
    return isSpanish
      ? `Pin&Go canceló la reservación y envió el reembolso elegible de ${amountLabel} mediante Stripe.`
      : `Pin&Go cancelled the reservation and submitted the eligible refund of ${amountLabel} through Stripe.`;
  }

  if (refundExecution === "PARTIAL_REFUND_EXECUTED") {
    return isSpanish
      ? `Pin&Go canceló la reservación y envió el reembolso parcial elegible de ${amountLabel} mediante Stripe. El cálculo utilizó: ${basisLabel}.`
      : `Pin&Go cancelled the reservation and submitted the eligible partial refund of ${amountLabel} through Stripe. The refund was calculated using: ${basisLabel}.`;
  }

  if (refundExecution === "NO_REFUND_DUE") {
    return isSpanish
      ? "Pin&Go canceló la reservación. No corresponde un reembolso según la política aceptada al reservar."
      : "Pin&Go cancelled the reservation. No refund is due according to the cancellation policy accepted at booking.";
  }

  if(refundExecution==="REFUND_PENDING_STRIPE")return isSpanish?"La reservación fue cancelada. Stripe todavía no ha confirmado el reembolso.":"The reservation was cancelled. Stripe has not yet confirmed the refund.";
  if(refundExecution==="REFUND_REVIEW_STRIPE")return isSpanish?"La reservación fue cancelada. El reembolso requiere revisión; no se ha confirmado la devolución.":"The reservation was cancelled. The refund needs review; return of funds has not been confirmed.";
  if (refundExecution === "REFUND_PENDING_PROPERTY_WORKFLOW") {
    return isSpanish
      ? `Pin&Go canceló la reservación y registró el reembolso elegible de ${amountLabel}. El proceso de la propiedad completará el próximo paso.`
      : `Pin&Go cancelled the reservation and recorded the eligible refund amount of ${amountLabel}. The property refund workflow will complete the next step.`;
  }

  return isSpanish
    ? "Pin&Go registró la cancelación según la política de la reservación."
    : "Pin&Go recorded the cancellation according to the reservation cancellation policy.";
}

function renderManageReservationBlock(
  manageReservationUrl?: string | null,
  language: GuestLanguage = "en"
) {
  const safeManageReservationUrl =
    getSafeUrl(
      manageReservationUrl
    );

  if (!safeManageReservationUrl) {
    return "";
  }

  const escapedUrl =
    escapeHtml(
      safeManageReservationUrl
    );
  const isSpanish = language === "es";

  return `
    <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:16px;padding:20px;margin:22px 0;">
      <h3 style="margin:0 0 8px;color:#1e3a8a;">
        ${isSpanish ? "Administre su reservaci&oacute;n" : "Manage your reservation"}
      </h3>

      <p style="margin:0 0 16px;color:#1e40af;">
        ${isSpanish
          ? "Revise los detalles de su estad&iacute;a, los t&eacute;rminos de cancelaci&oacute;n, la elegibilidad de reembolso y las opciones disponibles."
          : "Review your stay details, cancellation terms, refund eligibility, and available self-service options."}
      </p>

      <p style="margin:0 0 18px;">
        <a
          href="${escapedUrl}"
          style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;padding:13px 18px;border-radius:12px;font-weight:800;"
        >
          ${isSpanish ? "Administrar reservaci&oacute;n" : "Manage reservation"}
        </a>
      </p>

      <p style="margin:0;color:#475569;font-size:13px;">
        ${isSpanish ? "Enlace seguro" : "Secure link"}:
        <br />
        <a
          href="${escapedUrl}"
          style="color:#2563eb;word-break:break-all;"
        >
          ${escapedUrl}
        </a>
      </p>
    </div>
  `;
}

function renderCancellationPolicyBlock({
  cancellationPolicyName,
  cancellationPolicyType,
  cancellationPolicySummary,
  refundBasis,
  refundRules,
  cancellationPolicyPresentation,
  language = "en",
}: {
  cancellationPolicyName?: string | null;
  cancellationPolicyType?: string | null;
  cancellationPolicySummary?: string | null;
  refundBasis?: string | null;
  refundRules?:
    | CancellationRefundRuleEmailInput[]
    | null;

  cancellationPolicyPresentation?:
    | RenderedCancellationPolicy
    | null;

  language?: GuestLanguage;
}) {
  const presentation =
    cancellationPolicyPresentation ??
    null;

  const resolvedLanguage =
    presentation?.language ??
    language;

  const isSpanish =
    resolvedLanguage === "es";

  const hasPolicyContent =
    Boolean(presentation) ||
    cancellationPolicyName ||
    cancellationPolicyType ||
    cancellationPolicySummary ||
    refundBasis ||
    (Array.isArray(refundRules) &&
      refundRules.length > 0);
  if (!hasPolicyContent) {
    return "";
  }

  const displayedPolicyName =
    presentation?.title ??
    cancellationPolicyName ??
    cancellationPolicyType ??
    (
      isSpanish
        ? "Configurada por el anfitrión"
        : "Configured by host"
    );

  const displayedPolicySummary =
    presentation?.summary ??
    cancellationPolicySummary ??
    null;

  const safeRules =
    presentation?.rules ??
    (
      Array.isArray(refundRules)
        ? refundRules
        : []
    );

  const refundBasisLabel =
    presentation?.refundBasisDisclosure ??
    (
      refundBasis ===
        "NIGHTLY_SUBTOTAL" ||
      refundBasis ===
        "NIGHTLY_SUBTOTAL_ONLY"
        ? isSpanish
          ? "Solo subtotal de noches"
          : "Nightly subtotal only"
        : refundBasis ===
          "NIGHTLY_PLUS_CLEANING"
        ? isSpanish
          ? "Noches y cargo de limpieza elegible"
          : "Nightly subtotal and eligible cleaning fee"
        : refundBasis ===
          "TOTAL_AMOUNT"
        ? isSpanish
          ? "Total elegible"
          : "Eligible total amount"
        : refundBasis
        ? isSpanish
          ? "Según la base configurada"
          : formatRefundBasis(refundBasis)
        : null
    );
  return `
    <div style="background:#f8fafc;border:1px solid #dbeafe;border-radius:14px;padding:16px;margin:20px 0;">
      <h3 style="margin:0 0 8px;color:#111827;">
        ${isSpanish ? "Pol&iacute;tica de cancelaci&oacute;n y reembolso" : "Cancellation &amp; refund policy"}
      </h3>

        <p style="margin:0 0 8px;">
        <strong>
          ${isSpanish ? "Pol&iacute;tica" : "Policy"}:
        </strong>

        ${escapeHtml(
          displayedPolicyName
        )}
      </p>
      ${
        refundBasisLabel
          ? `
            <p style="margin:0 0 8px;">
              <strong>${isSpanish ? "Base del reembolso" : "Refund basis"}:</strong>
              ${escapeHtml(
                refundBasisLabel
              )}
            </p>
          `
          : ""
      }

     ${
        displayedPolicySummary
          ? `
            <p style="margin:10px 0;color:#374151;">
              ${escapeHtml(
                displayedPolicySummary
              )}
            </p>
          `
          : ""
      }

      ${
        safeRules.length > 0
          ? `
            <div style="margin-top:12px;">
              <p style="margin:0 0 8px;font-weight:800;">
                ${
                  isSpanish
                    ? "Calendario de reembolso"
                    : "Refund schedule"
                }
              </p>

              ${safeRules
                .map((rule) => {
                  const renderedWindowLabel =
                    "windowLabel" in rule &&
                    typeof rule.windowLabel ===
                      "string" &&
                    rule.windowLabel.trim()
                      ? rule.windowLabel
                      : null;

                  const daysBeforeCheckIn =
                    Math.max(
                      0,
                      Math.ceil(
                        Number(
                          rule.minHoursBeforeCheckIn
                        ) / 24
                      )
                    );

                  const fallbackWindowLabel =
                    Number(
                      rule.minHoursBeforeCheckIn
                    ) > 0
                      ? isSpanish
                        ? `${daysBeforeCheckIn}+ días antes del check-in`
                        : `${daysBeforeCheckIn}+ days before check-in`
                      : isSpanish
                      ? "Después de la última ventana de reembolso"
                      : "After the final refund window";

                  const displayedWindowLabel =
                    renderedWindowLabel ??
                    fallbackWindowLabel;

                  return `
                    <div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;padding:12px;margin-top:8px;">
                      <p style="margin:0;font-weight:800;color:#111827;">
                        ${escapeHtml(
                          rule.label
                        )}
                        &mdash;
                        ${escapeHtml(
                          rule.refundPercent
                        )}%
                      </p>

                      <p style="margin:4px 0 0;color:#4b5563;font-size:13px;">
                        ${escapeHtml(
                          displayedWindowLabel
                        )}
                      </p>

                      ${
                        rule.description
                          ? `
                            <p style="margin:6px 0 0;color:#6b7280;font-size:13px;">
                              ${escapeHtml(
                                rule.description
                              )}
                            </p>
                          `
                          : ""
                      }
                    </div>
                  `;
                })
                .join("")}
            </div>
          `
          : ""
      }

      ${
        presentation?.feeDisclosure
          ? `
            <div style="margin:12px 0 0;color:#475569;background:#ffffff;border:1px solid #e5e7eb;border-radius:10px;padding:10px;font-size:13px;">
              <p style="margin:0;">
                ${escapeHtml(
                  presentation.feeDisclosure
                )}
              </p>
            </div>
          `
          : ""
      }

      ${
        !presentation &&
        (
          refundBasis ===
            "NIGHTLY_SUBTOTAL" ||
          refundBasis ===
            "NIGHTLY_SUBTOTAL_ONLY"
        )
          ? `
            <div style="margin:12px 0 0;color:#92400e;background:#fffbeb;border:1px solid #fde68a;border-radius:10px;padding:10px;font-size:13px;">
              <p style="margin:0;">
                ${isSpanish
                  ? "Los porcentajes de reembolso aplican solamente al subtotal de noches. Los cargos de limpieza, servicio, impuestos, complementos y otros cargos que no correspondan a noches pueden no ser reembolsables, salvo que la ley o la pol&iacute;tica indiquen lo contrario."
                  : "Refund percentages apply only to the nightly subtotal. Cleaning fees, service fees, taxes, add-ons, and other non-nightly charges may not be refundable unless required by law or specifically stated in the policy."}
              </p>
            </div>
          `
          : ""
      }
    </div>
  `;
}

export async function sendResetPasswordEmail(
  input: SendResetPasswordEmailInput
) {
  const { to, resetUrl } = input;
  const safeResetUrl = escapeHtml(resetUrl);

  if (!resend) {
    if (isProd) {
      throw new Error("RESEND_API_KEY missing in production");
    }

    console.log("📨 RESEND_API_KEY missing. Using console fallback.");
    console.log("✅ RESET PASSWORD EMAIL READY");

    return {
      ok: true,
      mode: "console",
    };
  }

  try {
    const { data, error } = await resend.emails.send({
      from: getEmailSender("authentication"),
      to,
      subject: "Reset your Pin&Go password",
      html: `
        <div style="font-family: Arial, sans-serif; color: #111827; line-height: 1.6;">
          <h2 style="margin-bottom: 8px;">Reset your Pin&Go password</h2>
          <p style="margin-top: 0;">We received a request to reset your password.</p>
          <p>Click the button below to choose a new password:</p>
          <p style="margin: 24px 0;">
            <a href="${safeResetUrl}" style="display: inline-block; background: #2563eb; color: #ffffff; text-decoration: none; padding: 12px 18px; border-radius: 10px; font-weight: 700;">
              Reset password
            </a>
          </p>
          <p>Or copy and paste this link into your browser:</p>
          <p><a href="${safeResetUrl}">${safeResetUrl}</a></p>
          <p>This link expires in 45 minutes.</p>
          <p style="color: #6b7280; font-size: 13px;">
            If you did not request this change, you can ignore this email.
          </p>
        </div>
      `,
    });

    if (error) {
      if (isProd) {
        throw new Error(`Resend send failed: ${error.message}`);
      }

      console.error("❌ Resend send failed. Using console fallback:", error);
      console.log("✅ RESET PASSWORD EMAIL READY");

      return {
        ok: true,
        mode: "console-fallback",
      };
    }

    console.log("✅ RESET EMAIL SENT TO:", to);

    return {
      ok: true,
      mode: "resend",
      data,
    };
  } catch (err) {
    if (isProd) {
      throw err;
    }

    console.error("❌ Resend exception. Using console fallback:", err);
    console.log("✅ RESET PASSWORD EMAIL READY");

    return {
      ok: true,
      mode: "console-fallback",
    };
  }
}

export async function sendSalesFollowUpEmail(
  input: SendSalesFollowUpEmailInput
) {
  const {
    to,
    name,
  } = input;

  const safeName =
    escapeHtml(
      name?.trim() || "there"
    );

  if (!resend) {
    if (isProd) {
      throw new Error(
        "RESEND_API_KEY missing in production"
      );
    }

    console.log(
      "RESEND_API_KEY missing. Sales follow-up fallback."
    );
    console.log("TO:", to);

    return {
      ok: true,
      mode: "console",
    };
  }

  const { data, error } =
    await resend.emails.send({
      from: getEmailSender("sales"),
      to,
      subject:
        "Pin&Go demo follow-up / Seguimiento de demo",
      html: `
        <div style="font-family:Arial,sans-serif;color:#111827;line-height:1.6;max-width:680px;margin:0 auto;">
          <h2 style="margin-bottom:8px;">
            Following up on your Pin&amp;Go demo
          </h2>

          <h2 style="margin-bottom:16px;">
            Seguimiento de su demo de Pin&amp;Go
          </h2>

          <p>
            Hi / Hola ${safeName},
          </p>

          <p>
            Thank you for booking a Pin&amp;Go demo. We wanted to follow up and see if you have any questions or would like help getting started.
          </p>

          <p>
            Gracias por agendar una demo de Pin&amp;Go. Queremos darle seguimiento para saber si tiene alguna pregunta o desea ayuda para comenzar.
          </p>

          <p>
            Pin&amp;Go helps short-term rental operators automate guest access, PMS synchronization, messaging, and smart-property operations.
          </p>

          <p>
            Pin&amp;Go ayuda a los operadores de alquileres a corto plazo a automatizar el acceso de hu&eacute;spedes, la sincronizaci&oacute;n con PMS, la mensajer&iacute;a y las operaciones inteligentes de la propiedad.
          </p>

          <p>
            Best / Saludos,<br />
            Pin&amp;Go Team / Equipo Pin&amp;Go
          </p>
        </div>
      `,
    });

  if (error) {
    throw new Error(
      `Resend sales follow-up failed: ${error.message}`
    );
  }

  console.log(
    "SALES FOLLOW-UP EMAIL SENT TO:",
    to
  );

  return {
    ok: true,
    mode: "resend",
    data,
  };
}

export async function sendDirectBookingGuestConfirmation(
  input: SendDirectBookingGuestConfirmationInput
) {
  const {
    to,
    replyTo,
    reservationNumber,
    guestName,
    propertyName,
    checkIn,
    checkOut,
    propertyTimeZone,
    totalAmount,
    currency,
    manageReservationUrl,
    verificationUrl,
    identityVerificationRequired = true,
    cancellationPolicyName,
    cancellationPolicyType,
    cancellationPolicySummary,
    refundBasis,
    refundRules,
    cancellationPolicyPresentation,
    preferredLanguage,
  } = input;
  const language = resolveGuestLanguage(preferredLanguage);
  const isSpanish = language === "es";

  const dateTimeZone =
    normalizePropertyTimeZone(
      propertyTimeZone
    );

  if (!resend) {
    if (isProd) {
      throw new Error(
        "RESEND_API_KEY missing in production"
      );
    }

    console.log(
      "📨 RESEND_API_KEY missing. Direct booking guest email fallback."
    );

    console.log("TO:", to);

    return {
      ok: true,
      mode: "console",
    };
  }

  const manageReservationBlock =
    renderManageReservationBlock(
      manageReservationUrl,
      language
    );

  if (!manageReservationBlock) {
    throw new Error(
      "Direct booking manage reservation URL is missing or invalid"
    );
  }

  const cancellationPolicyBlock =
    renderCancellationPolicyBlock({
      ...(cancellationPolicyName !== undefined
        ? { cancellationPolicyName }
        : {}),
      ...(cancellationPolicyType !== undefined
        ? { cancellationPolicyType }
        : {}),
      ...(cancellationPolicySummary !== undefined
        ? { cancellationPolicySummary }
        : {}),
      ...(refundBasis !== undefined
        ? { refundBasis }
        : {}),
      ...(refundRules !== undefined
        ? { refundRules }
        : {}),
      ...(cancellationPolicyPresentation !==
      undefined
        ? {
            cancellationPolicyPresentation,
          }
        : {}),
      language,
    });
 const safeVerificationUrl =
  getSafeUrl(verificationUrl);

if (!safeVerificationUrl) {
  throw new Error(
    "Direct booking verification URL is missing or invalid"
  );
}

const demoAgreement = input.demoSimulation ? input.demoGuestAgreement : undefined;
const demoPrecheckinRequired = input.demoSimulation === true && input.demoPrecheckinRequired === true;
if (input.demoSimulation && (!demoAgreement?.title.trim() || !demoAgreement.version.trim() || !demoAgreement.agreementText.trim())) {
  throw new Error("Demo guest agreement snapshot is missing or invalid");
}
const demoAgreementBlock = demoAgreement ? `
  <div lang="${language}" style="padding:20px;margin:22px 0;border:1px solid #bfdbfe;border-radius:16px;">
    <h2>${isSpanish ? "Acuerdo del huésped · Demo" : "Guest agreement · Demo"}</h2>
    <p><strong>${escapeHtml(demoAgreement.title)}</strong><br/>${isSpanish ? "Versión" : "Version"}: ${escapeHtml(demoAgreement.version)}</p>
    <p>${isSpanish
      ? (demoPrecheckinRequired ? "Este es el acuerdo guardado para esta reservación de demostración. Debes revisarlo y aceptarlo en el registro seguro. Aún no está firmado." : "Este es el acuerdo guardado para esta reservación de demostración. Su aceptación es simulada; no constituye una firma real del huésped.")
      : (demoPrecheckinRequired ? "This is the agreement saved for this demonstration reservation. Review and accept it during secure pre-check-in. It has not been signed yet." : "This is the agreement saved for this demonstration reservation. Acceptance is simulated; it is not an actual guest signature.")}</p>
    <p style="line-height:1.6;">${escapeHtml(demoAgreement.agreementText).replace(/\r?\n/g, "<br />")}</p>
  </div>` : "";

const verificationBlock = demoPrecheckinRequired
  ? `<div lang="${language}" style="padding:20px;margin:22px 0;background:#eff6ff;border:1px solid #bfdbfe;border-radius:16px;">
      <h2>${isSpanish ? "Completa el registro seguro" : "Complete secure pre-check-in"}</h2>
      <p>${isSpanish ? "Pin&Go Demo: el pago es simulado y no se realizó ningún cobro. Completa el formulario y acepta el acuerdo para continuar. La verificación de identidad se rige por los requisitos de esta reservación." : "Pin&Go Demo: payment is simulated and no charge was made. Complete the form and accept the agreement to continue. Identity verification follows this reservation's requirements."}</p>
      <a href="${escapeHtml(safeVerificationUrl)}">${isSpanish ? "Completar pre check-in" : "Complete pre-check-in"}</a>
    </div>${demoAgreementBlock}`
  : input.demoSimulation
  ? `<p style="padding:16px;background:#eff6ff;border-radius:12px;"><strong>Pin&amp;Go Demo</strong><br/>${isSpanish ? "Pago e identidad simulados. No se realizó ningún cobro. El registro de demostración ya está preparado; abre Manage Reservation para continuar." : "Payment and identity are simulated. No charge was made. Demo registration is ready; open Manage Reservation to continue."}</p>${demoAgreementBlock}`
  : `
      <div
        style="
          background:#eff6ff;
          border:1px solid #bfdbfe;
          border-radius:16px;
          padding:20px;
          margin:22px 0;
        "
      >
        <div lang="${language}">
          <p
            style="
              margin:0 0 6px;
              color:#1d4ed8;
              font-size:12px;
              font-weight:800;
              letter-spacing:0.08em;
              text-transform:uppercase;
            "
          >
            ${isSpanish ? "Acci&oacute;n requerida" : "Action required"}
          </p>

          <h2
            style="
              margin:0 0 10px;
              color:#1e3a8a;
            "
          >
            ${isSpanish ? "Complete el registro seguro" : "Complete secure pre-check-in"}
          </h2>

          <p
            style="
              margin:0 0 16px;
              color:#1e40af;
            "
          >
            ${isSpanish
              ? identityVerificationRequired
                ? "Complete la verificaci&oacute;n de identidad, revise y acepte las reglas de la propiedad y la pol&iacute;tica de cancelaci&oacute;n, y firme el acuerdo del hu&eacute;sped antes de recibir el acceso digital."
                : "Revise y acepte las reglas de la propiedad y la pol&iacute;tica de cancelaci&oacute;n, y firme el acuerdo del hu&eacute;sped antes de recibir el acceso digital. Esta reservaci&oacute;n no requiere documento ni selfie."
              : identityVerificationRequired
                ? "Complete identity verification, review and accept the property rules and cancellation policy, and sign the guest agreement before digital access is released."
                : "Review and accept the property rules and cancellation policy, and sign the guest agreement before digital access is released. This reservation does not require a document or selfie."}
          </p>
        </div>

        <p style="margin:0 0 18px;">
          <a
            href="${escapeHtml(safeVerificationUrl)}"
            style="
              display:inline-block;
              background:#2563eb;
              color:#ffffff;
              text-decoration:none;
              padding:14px 20px;
              border-radius:12px;
              font-weight:800;
            "
          >
            ${isSpanish ? "Completar registro seguro" : "Complete pre-check-in"}
          </a>
        </p>

        <p
          style="
            margin:0;
            color:#475569;
            font-size:13px;
          "
        >
          ${
            isSpanish
              ? identityVerificationRequired
                ? "Enlace seguro de verificaci&oacute;n"
                : "Enlace de registro seguro"
              : identityVerificationRequired
                ? "Secure verification link"
                : "Secure registration link"
          }:
          <br />

          <a
            href="${escapeHtml(safeVerificationUrl)}"
            style="
              color:#2563eb;
              word-break:break-all;
            "
          >
            ${escapeHtml(safeVerificationUrl)}
          </a>
        </p>
      </div>
   `;
  const formattedTotalPaid =
    totalAmount !== null &&
    totalAmount !== undefined &&
    Number.isFinite(
      Number(totalAmount)
    )
      ? formatBookingAmount(
          totalAmount,
          currency,
          language
        )
      : undefined;

  // Recheck at delivery time, including retries, instead of persisting an enabled flag.
  let pinAIEnabled = false;
  if (input.pinAIPropertyScope && process.env.PIN_AI_GUEST_GATEWAY_ENABLED === "true") {
    try {
      const { prisma } = await import("./prisma.js");
      pinAIEnabled = await guestPinAIInformationEnabled(prisma, process.env, input.pinAIPropertyScope);
    } catch {
      // Missing optional assistance must never prevent the confirmation email.
    }
  }

  const emailHtml =
    buildGuestReservationEmail({
      mode: "DIRECT_BOOKING",
      pinAIEnabled,

      reservationNumber,
      guestName,
      propertyName,
      language,
      checkIn: formatBookingDate(checkIn, dateTimeZone, language),
      checkOut: formatBookingDate(checkOut, dateTimeZone, language),

      totalPaid:
        formattedTotalPaid,

      paymentStatus: input.demoSimulation ? (isSpanish ? "Simulado · sin cobro" : "Simulated · no charge") : (isSpanish ? "Pagado" : "Paid"),

      verificationBlock,
      manageReservationBlock,
      cancellationPolicyBlock,
    });

  const { data, error } =
    await resend.emails.send({
      from: getEmailSender("reservations"),

      to,
      ...(replyTo ? { replyTo } : {}),

      subject:
        `${isSpanish ? "Reservación confirmada" : "Reservation confirmed"} #${reservationNumber} - ${propertyName}`,

      html: emailHtml,
    });

  if (error) {
    throw new Error(
      `Resend direct booking guest email failed: ${error.message}`
    );
  }

  console.log(
    "✅ DIRECT BOOKING GUEST EMAIL SENT TO:",
    to
  );

  return {
    ok: true,
    mode: "resend",
    data,
  };
}

export async function sendManualReservationGuestConfirmation(
  input: SendManualReservationGuestConfirmationInput
) {
  const {
    to,
    replyTo,
    reservationNumber,
    guestName,
    propertyName,
    checkIn,
    checkOut,
    propertyTimeZone,
    verificationUrl,
    preferredLanguage,
  } = input;
  const language = resolveGuestLanguage(preferredLanguage);
  const isSpanish = language === "es";

  const safeReservationNumber =
    escapeHtml(reservationNumber);

  const safeName = escapeHtml(
    guestName?.trim() || (isSpanish ? "Huésped" : "there")
  );

  const safePropertyName =
    escapeHtml(propertyName);

  const dateTimeZone =
    normalizePropertyTimeZone(
      propertyTimeZone
    );

  const normalizedVerificationUrl =
    getSafeUrl(verificationUrl);

  if (!normalizedVerificationUrl) {
    throw new Error(
      "Manual reservation verification URL is missing or invalid"
    );
  }

  const safeVerificationUrl =
    escapeHtml(
      normalizedVerificationUrl
    );

  const verificationBlock = `
    <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:16px;padding:20px;margin:22px 0;">
      <h2 style="margin:0 0 8px;color:#1e3a8a;">
        ${isSpanish ? "Registro seguro requerido" : "Secure pre-check-in required"}
      </h2>

      <p style="margin:0 0 10px;color:#1e40af;">
        ${isSpanish
          ? "Antes de que Pin&amp;Go entregue su acceso digital, complete la verificaci&oacute;n de identidad, revise y acepte las reglas de la propiedad y la pol&iacute;tica de cancelaci&oacute;n/reembolso, y firme el acuerdo del hu&eacute;sped."
          : "Before Pin&amp;Go releases your digital access, complete identity verification, review and accept the property rules and cancellation/refund policy, and sign the guest agreement."}
      </p>

      <p style="margin:0 0 18px;">
        <a
          href="${safeVerificationUrl}"
          style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;padding:13px 18px;border-radius:12px;font-weight:800;"
        >
          ${isSpanish ? "Complete el registro seguro" : "Complete secure pre-check-in"}
        </a>
      </p>

      <p style="margin:0;color:#475569;font-size:13px;">
        ${isSpanish ? "Enlace seguro" : "Secure link"}:
        <br />
        <a
          href="${safeVerificationUrl}"
          style="color:#2563eb;word-break:break-all;"
        >
          ${safeVerificationUrl}
        </a>
      </p>
    </div>
  `;
  if (!resend) {
    if (isProd) {
      throw new Error("RESEND_API_KEY missing in production");
    }

    console.log("📨 RESEND_API_KEY missing. Manual reservation guest email fallback.");
    console.log("TO:", to);

    return {
      ok: true,
      mode: "console",
    };
  }

    const { data, error } =
    await resend.emails.send({
      from: getEmailSender("reservations"),
      to,
      ...(replyTo ? { replyTo } : {}),
      subject:
        `${isSpanish ? "Reservación - Registro seguro requerido" : "Reservation - Secure pre-check-in required"} #${reservationNumber} - ${propertyName}`,
      html: `
        <div style="font-family:Arial,sans-serif;color:#111827;line-height:1.6;max-width:680px;margin:0 auto;">
          <div style="background:linear-gradient(135deg,#020617,#1d4ed8);color:#ffffff;border-radius:18px;padding:24px;margin-bottom:20px;">
            <p style="margin:0 0 8px;font-size:12px;letter-spacing:0.08em;text-transform:uppercase;font-weight:800;">
              ${isSpanish ? "Reservación Pin&amp;Go" : "Pin&amp;Go Reservation"}
            </p>

            <h1 style="margin:0;font-size:28px;line-height:1.15;">
              ${isSpanish ? "Reservación creada" : "Reservation created"}
            </h1>

            <p style="margin:10px 0 0;color:#dbeafe;font-weight:700;">
              ${isSpanish ? "Reservación" : "Reservation"} #${safeReservationNumber}
            </p>

            <p style="margin:8px 0 0;color:#dbeafe;">
              ${isSpanish
                ? "Debe completar el registro seguro antes de recibir el acceso digital."
                : "Secure pre-check-in must be completed before digital access can be released."}
            </p>
          </div>

          <p>
            ${isSpanish ? "Hola" : "Hi"} ${safeName},
          </p>

          <p>
            ${isSpanish ? "Su reservación para" : "Your reservation for"} <strong>${safePropertyName}</strong> ${isSpanish ? "ha sido creada." : "has been created."}
          </p>

          <div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:14px;padding:16px;margin:20px 0;">
            <p>
              <strong>${isSpanish ? "Número de reservación" : "Reservation number"}:</strong>
              #${safeReservationNumber}
            </p>

            <p>
              <strong>${isSpanish ? "Propiedad" : "Property"}:</strong>
              ${safePropertyName}
            </p>

            <p>
              <strong>${isSpanish ? "Entrada" : "Check-in"}:</strong>
              ${formatBookingDate(
                checkIn,
                dateTimeZone,
                language
              )}
            </p>

            <p>
              <strong>${isSpanish ? "Salida" : "Check-out"}:</strong>
              ${formatBookingDate(
                checkOut,
                dateTimeZone,
                language
              )}
            </p>
          </div>

          ${verificationBlock}

          <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:14px;padding:16px;margin:20px 0;color:#92400e;">
            <h3 style="margin:0 0 8px;">
              ${isSpanish ? "Pasos requeridos" : "Required steps"}
            </h3>

            <ul style="margin:0;padding-left:22px;">
              <li>
                ${isSpanish ? "Verificaci&oacute;n de identidad" : "Identity verification"}
              </li>
              <li>
                ${isSpanish ? "Acuerdo del hu&eacute;sped y reglas de la propiedad" : "Guest agreement and property rules"}
              </li>
              <li>
                ${isSpanish ? "Aceptaci&oacute;n de la pol&iacute;tica de cancelaci&oacute;n y reembolso" : "Cancellation and refund policy acceptance"}
              </li>
            </ul>

            <p style="margin:12px 0 0;">
              ${isSpanish
                ? "Las actualizaciones por SMS son opcionales y no son necesarias para completar la reservaci&oacute;n."
                : "SMS updates are optional and are not required to complete the reservation."}
            </p>
          </div>

          <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:14px;padding:16px;margin:20px 0;color:#14532d;">
            <h3 style="margin:0 0 8px;">
              ${isSpanish ? "Acceso inteligente" : "Smart access"}
            </h3>

            <p style="margin:0;">
              ${isSpanish
                ? "El acceso digital permanecer&aacute; protegido hasta completar los requisitos del registro seguro. Las instrucciones de acceso pueden enviarse m&aacute;s cerca del check-in, despu&eacute;s de completar las validaciones operacionales."
                : "Digital access remains protected until the secure pre-check-in requirements are completed. Access instructions may be delivered closer to check-in after operational checks are complete."}
            </p>
          </div>

          <p>
            ${isSpanish ? "Gracias" : "Thank you"},<br />
            Pin&amp;Go
          </p>

          <hr style="border:none;border-top:1px solid #e5e7eb;margin:28px 0;" />

          <p style="color:#6b7280;font-size:12px;">
            ${isSpanish
              ? "Este es un mensaje transaccional relacionado con su reservaci&oacute;n."
              : "This is a transactional message regarding your reservation."}
          </p>
        </div>
      `,
    });

  if (error) {
    throw new Error(`Resend manual reservation guest email failed: ${error.message}`);
  }

  console.log("✅ MANUAL RESERVATION GUEST EMAIL SENT TO:", to);

  return {
    ok: true,
    mode: "resend",
    data,
  };
}


export async function sendGuestContactRecoveryHostNotice(
  input: SendGuestContactRecoveryHostNoticeInput
) {
  const safeUrl = getSafeUrl(input.reservationDetailUrl);
  if (!safeUrl) throw new Error("Guest contact recovery reservation URL is invalid");
  const safeHostName = escapeHtml(input.hostName?.trim() || "Host");
  const safeReservationNumber = escapeHtml(input.reservationNumber);
  const safePropertyName = escapeHtml(input.propertyName);
  const safeSourceName = escapeHtml(input.sourceName);
  const missing = input.missingFields.map((field) => escapeHtml(field.toLowerCase())).join(" and ");

  if (!resend) {
    if (isProd) throw new Error("RESEND_API_KEY missing in production");
    return { ok: true, mode: "console" };
  }

  const subject = `Guest contact information required — Reservation #${input.reservationNumber}`;
  const { data, error } = await resend.emails.send(
    {
      from: getEmailSender("channexAlerts"),
      to: input.to,
      subject,
      html: `
        <div style="font-family:Arial,sans-serif;color:#111827;line-height:1.6;max-width:640px;margin:auto">
          <h1 style="font-size:24px">Guest contact information required</h1>
          <p>Hi ${safeHostName},</p>
          <p>Reservation #${safeReservationNumber} for ${safePropertyName}, received from ${safeSourceName} through Pin&Go Connect, is missing guest ${missing}.</p>
          <p>Add only the missing information shown in the OTA reservation. Once saved, Pin&Go will automatically reconcile eligible guest communications.</p>
          <p style="margin:24px 0">
            <a href="${escapeHtml(safeUrl)}" style="display:inline-block;background:#1d4ed8;color:#fff;text-decoration:none;padding:13px 18px;border-radius:10px;font-weight:800">
              Complete guest information
            </a>
          </p>
        </div>
      `,
    },
    { idempotencyKey: input.idempotencyKey }
  );
  if (error) throw new Error(`Resend guest contact recovery notice failed: ${error.name}`);
  return { ok: true, mode: "resend", data };
}

export async function sendDirectBookingHostNotification(
  input: SendDirectBookingHostNotificationInput
) {
  const {
    to,
    reservationNumber,
    hostName,
    propertyName,
    guestName,
    guestEmail,
    guestPhone,
    checkIn,
    checkOut,
    propertyTimeZone,
    totalAmount,
    currency,
  } = input;

  const safeReservationNumber = escapeHtml(reservationNumber);
  const safeHostName = escapeHtml(hostName?.trim() || "there");
  const safePropertyName = escapeHtml(propertyName);
  const safeGuestName = escapeHtml(guestName);
  const dateTimeZone = normalizePropertyTimeZone(propertyTimeZone);

  if (!resend) {
    if (isProd) {
      throw new Error("RESEND_API_KEY missing in production");
    }

    console.log("📨 RESEND_API_KEY missing. Direct booking host email fallback.");
    console.log("TO:", to);

    return {
      ok: true,
      mode: "console",
    };
  }

  const { data, error } = await resend.emails.send({
    from: getEmailSender("reservations"),
    to,
    ...(guestEmail ? { replyTo: guestEmail } : {}),
    subject: `New Reservation #${reservationNumber} - ${propertyName}`,
    html: `
      <div style="font-family: Arial, sans-serif; color: #111827; line-height: 1.6;">
        <h2 style="margin-bottom: 8px;">New direct booking received</h2>
        ${input.demoSimulation ? '<p><strong>Pin&amp;Go Demo — payment and identity simulated. No charge was made.</strong></p>' : ""}

        <p>Hi ${safeHostName},</p>

        <p>
          A new direct booking has been completed for <strong>${safePropertyName}</strong>.
        </p>

        <div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:12px;padding:16px;margin:20px 0;">
  <p><strong>Reservation Number:</strong> #${safeReservationNumber}</p>
  <p><strong>Guest:</strong> ${safeGuestName}</p>
          <p><strong>Email:</strong> ${escapeHtml(guestEmail || "Not provided")}</p>
          <p><strong>Phone:</strong> ${escapeHtml(guestPhone || "Not provided")}</p>
          <p><strong>Check-in:</strong> ${formatBookingDate(checkIn, dateTimeZone)}</p>
          <p><strong>Check-out:</strong> ${formatBookingDate(checkOut, dateTimeZone)}</p>
          <p><strong>${input.demoSimulation ? "Simulated amount (no charge)" : "Total paid"}:</strong> ${formatBookingAmount(totalAmount, currency)}</p>
        </div>

        <p>
          Pin&Go has created the reservation and started the operational flow automatically.
        </p>

        <p>
          Best,<br />
          Pin&Go
        </p>
      </div>
    `,
  });

  if (error) {
    throw new Error(`Resend direct booking host email failed: ${error.message}`);
  }

  console.log("✅ DIRECT BOOKING HOST EMAIL SENT TO:", to);

  return {
    ok: true,
    mode: "resend",
    data,
  };
}

export async function sendDirectBookingGuestCancellationEmail(
  input: SendDirectBookingGuestCancellationEmailInput
) {
  const {
    to,
    replyTo,
    reservationNumber,
    guestName,
    propertyName,
    checkIn,
    checkOut,
    propertyTimeZone,
    totalAmount,
    currency,
    cancelledAt,
    refundExecution,
    refundAmount,
    refundStatus,
    stripeRefundId,
    refundMode,
    refundBasis,
    nonRefundableAmount,
    manageReservationUrl,
    preferredLanguage,
  } = input;
  const language = resolveGuestLanguage(preferredLanguage);
  const isSpanish = language === "es";

  const safeReservationNumber = escapeHtml(reservationNumber);
  const safeName = escapeHtml(
    guestName?.trim() || (isSpanish ? "Huésped" : "there")
  );
  const safePropertyName = escapeHtml(propertyName);
  const dateTimeZone = normalizePropertyTimeZone(propertyTimeZone);
  const safeStripeRefundId = stripeRefundId ? escapeHtml(stripeRefundId) : null;
  const title = getRefundExecutionTitle(refundExecution, language);
  const body = getRefundExecutionBody({
    ...(refundExecution !== undefined ? { refundExecution } : {}),
    ...(refundAmount !== undefined ? { refundAmount } : {}),
    ...(currency !== undefined ? { currency } : {}),
    ...(refundBasis !== undefined ? { refundBasis } : {}),
    language,
  });
  const manageReservationBlock = renderManageReservationBlock(
    manageReservationUrl,
    language
  );

  if (!resend) {
    if (isProd) {
      throw new Error("RESEND_API_KEY missing in production");
    }

    console.log("📨 RESEND_API_KEY missing. Direct booking guest cancellation fallback.");
    console.log("TO:", to);

    return {
      ok: true,
      mode: "console",
    };
  }

  const { data, error } = await resend.emails.send({
    from: getEmailSender("reservations"),
    to,
    ...(replyTo ? { replyTo } : {}),
    subject: `${title} - ${isSpanish ? "Reservación" : "Reservation"} #${reservationNumber} - ${propertyName}`,
    html: `
      <div style="font-family: Arial, sans-serif; color: #111827; line-height: 1.6; max-width: 680px; margin: 0 auto;">
       <div style="background:linear-gradient(135deg,#020617,#1d4ed8);color:#ffffff;border-radius:18px;padding:24px;margin-bottom:20px;">
  <p style="margin:0 0 8px;font-size:12px;letter-spacing:0.08em;text-transform:uppercase;font-weight:800;">${isSpanish ? "Actualización de cancelación Pin&Go" : "Pin&Go Cancellation Update"}</p>
  <h1 style="margin:0;font-size:28px;line-height:1.15;">${escapeHtml(title)}</h1>
  <p style="margin:10px 0 0;color:#dbeafe;font-weight:700;">${isSpanish ? "Reservación" : "Reservation"} #${safeReservationNumber}</p>
  <p style="margin:8px 0 0;color:#dbeafe;">${escapeHtml(body)}</p>
</div>
        <p>${isSpanish ? "Hola" : "Hi"} ${safeName},</p>

        <p>
          ${isSpanish ? "Su reservación para" : "Your reservation for"} <strong>${safePropertyName}</strong> ${isSpanish ? "fue cancelada." : "has been cancelled."}
        </p>

        <div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:14px;padding:16px;margin:20px 0;">
  <p><strong>${isSpanish ? "Número de reservación" : "Reservation number"}:</strong> #${safeReservationNumber}</p>
  <p><strong>${isSpanish ? "Propiedad" : "Property"}:</strong> ${safePropertyName}</p>
          <p><strong>${isSpanish ? "Entrada" : "Check-in"}:</strong> ${formatBookingDate(checkIn, dateTimeZone, language)}</p>
          <p><strong>${isSpanish ? "Salida" : "Check-out"}:</strong> ${formatBookingDate(checkOut, dateTimeZone, language)}</p>
          <p><strong>${isSpanish ? "Cancelada el" : "Cancelled at"}:</strong> ${formatBookingDateTime(cancelledAt, dateTimeZone, language)}</p>
          <p><strong>${isSpanish ? "Total pagado" : "Total paid"}:</strong> ${formatBookingAmount(totalAmount, currency, language)}</p>
          <p><strong>${isSpanish ? "Importe del reembolso" : "Refund amount"}:</strong> ${formatBookingAmount(refundAmount, currency, language)}</p>
          <p><strong>${isSpanish ? "Base del reembolso" : "Refund basis"}:</strong> ${escapeHtml(formatRefundBasis(refundBasis, language))}</p>
          ${
            nonRefundableAmount !== null && nonRefundableAmount !== undefined
              ? `<p><strong>${isSpanish ? "Cargos no reembolsables o restantes" : "Non-refundable / remaining charges"}:</strong> ${formatBookingAmount(
                  nonRefundableAmount,
                  currency,
                  language
                )}</p>`
              : ""
          }
          ${
            refundMode
              ? `<p><strong>${isSpanish ? "Modalidad del reembolso" : "Refund mode"}:</strong> ${escapeHtml(refundMode)}</p>`
              : ""
          }
          ${
            refundStatus
              ? `<p><strong>${isSpanish ? "Estado del reembolso" : "Refund status"}:</strong> ${escapeHtml(refundStatus)}</p>`
              : ""
          }
          ${
            safeStripeRefundId
              ? `<p><strong>${isSpanish ? "ID de reembolso de Stripe" : "Stripe refund ID"}:</strong> ${safeStripeRefundId}</p>`
              : ""
          }
        </div>

        <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:14px;padding:14px;margin:20px 0;color:#92400e;">
          ${isSpanish
            ? "El tiempo del reembolso puede depender de Stripe, del emisor de su tarjeta y de su banco. Los cargos no reembolsables permanecen sujetos a los términos aceptados al reservar."
            : "Refund timing can depend on Stripe, your card issuer, and your bank. Any non-refundable charges remain subject to the cancellation terms accepted at booking."}
        </div>

        ${manageReservationBlock}

        <p>
          ${isSpanish ? "Gracias" : "Thank you"},<br />
          Pin&Go
        </p>
      </div>
    `,
  }, input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : undefined);

  if (error) {
    throw Object.assign(new Error("Resend guest cancellation email failed"), { statusCode: (error as any).statusCode, providerCode: error.name });
  }

  console.log("✅ DIRECT BOOKING GUEST CANCELLATION EMAIL SENT TO:", to);

  return {
    ok: true,
    mode: "resend",
    data,
  };
}

export async function sendDirectBookingHostCancellationNotification(
  input: SendDirectBookingHostCancellationNotificationInput
) {
  const {
    to,
    reservationNumber,
    hostName,
    propertyName,
    guestName,
    guestEmail,
    guestPhone,
    checkIn,
    checkOut,
    propertyTimeZone,
    totalAmount,
    currency,
    cancelledAt,
    refundExecution,
    refundAmount,
    refundStatus,
    stripeRefundId,
    refundMode,
    refundBasis,
    paymentState,
    hostPayoutStatus,
  } = input;

  const safeReservationNumber = escapeHtml(reservationNumber);
  const safeHostName = escapeHtml(hostName?.trim() || "there");
  const safePropertyName = escapeHtml(propertyName);
  const safeGuestName = escapeHtml(guestName);
  const dateTimeZone = normalizePropertyTimeZone(propertyTimeZone);
  const title = getRefundExecutionTitle(refundExecution);

  if (!resend) {
    if (isProd) {
      throw new Error("RESEND_API_KEY missing in production");
    }

    console.log("📨 RESEND_API_KEY missing. Direct booking host cancellation fallback.");
    console.log("TO:", to);

    return {
      ok: true,
      mode: "console",
    };
  }

  const { data, error } = await resend.emails.send({
    from: getEmailSender("reservations"),
    to,
    ...(guestEmail ? { replyTo: guestEmail } : {}),
    subject: `Reservation #${reservationNumber} cancelled - ${propertyName}`,
    html: `
      <div style="font-family: Arial, sans-serif; color: #111827; line-height: 1.6; max-width: 680px; margin: 0 auto;">
        <h2 style="margin-bottom: 8px;">Reservation cancelled</h2>

<p style="font-weight:700;color:#1d4ed8;">
  Reservation #${safeReservationNumber}
</p>

<p>Hi ${safeHostName},</p>
        <p>
          Pin&Go recorded a guest cancellation for <strong>${safePropertyName}</strong>.
        </p>

       <div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:14px;padding:16px;margin:20px 0;">
  <p><strong>Reservation Number:</strong> #${safeReservationNumber}</p>
  <p><strong>Guest:</strong> ${safeGuestName}</p>
          <p><strong>Email:</strong> ${escapeHtml(guestEmail || "Not provided")}</p>
          <p><strong>Phone:</strong> ${escapeHtml(guestPhone || "Not provided")}</p>
          <p><strong>Check-in:</strong> ${formatBookingDate(checkIn, dateTimeZone)}</p>
          <p><strong>Check-out:</strong> ${formatBookingDate(checkOut, dateTimeZone)}</p>
          <p><strong>Cancelled at:</strong> ${formatBookingDateTime(cancelledAt, dateTimeZone)}</p>
          <p><strong>Total paid:</strong> ${formatBookingAmount(totalAmount, currency)}</p>
          <p><strong>Cancellation result:</strong> ${escapeHtml(title)}</p>
          <p><strong>Refund amount:</strong> ${formatBookingAmount(refundAmount, currency)}</p>
          <p><strong>Refund basis:</strong> ${escapeHtml(formatRefundBasis(refundBasis))}</p>
          ${
            refundMode
              ? `<p><strong>Refund mode:</strong> ${escapeHtml(refundMode)}</p>`
              : ""
          }
          ${
            refundStatus
              ? `<p><strong>Refund status:</strong> ${escapeHtml(refundStatus)}</p>`
              : ""
          }
          ${
            stripeRefundId
              ? `<p><strong>Stripe refund ID:</strong> ${escapeHtml(stripeRefundId)}</p>`
              : ""
          }
          ${
            paymentState
              ? `<p><strong>Payment state:</strong> ${escapeHtml(paymentState)}</p>`
              : ""
          }
          ${
            hostPayoutStatus
              ? `<p><strong>Host payout status:</strong> ${escapeHtml(
                  hostPayoutStatus
                )}</p>`
              : ""
          }
        </div>

        <p>
          Pin&Go updated the reservation, access workflow, payout/refund evidence, and distribution sync automatically.
        </p>

        <p>
          Best,<br />
          Pin&Go
        </p>
      </div>
    `,
  }, input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : undefined);

  if (error) {
    throw Object.assign(new Error("Resend host cancellation email failed"), { statusCode: (error as any).statusCode, providerCode: error.name });
  }

  console.log("✅ DIRECT BOOKING HOST CANCELLATION EMAIL SENT TO:", to);

  return {
    ok: true,
    mode: "resend",
    data,
  };
}

export function getGuestPreCheckinEmailSubject(input: {
  reservationNumber: string;
  preferredLanguage?: string | null;
}) {
  const language = resolveGuestLanguage(input.preferredLanguage);
  return language === "es"
    ? `Información de check-in - Reservación #${input.reservationNumber}`
    : `Check-in information - Reservation #${input.reservationNumber}`;
}

export async function sendGuestPreCheckinEmail(
  input: SendGuestPreCheckinEmailInput,
  createQaClient: (apiKey: string) => Pick<Resend, "emails"> = apiKey => new Resend(apiKey)
) {
  const qa = resolveCanaryResendTestMode(process.env, input.canaryMessageLogId, input.to);
  if (input.directPrecheckinMessageLogId && (qa || !directPrecheckinScope(process.env) || !isCanaryMessageId(input.directPrecheckinMessageLogId))) throw Error("DIRECT_PRECHECKIN_EMAIL_CALLBACK_REQUIRED");
  const precheckinResend = qa ? createQaClient(qa.apiKey) : resend;
  const language = resolveGuestLanguage(input.preferredLanguage);
  const isSpanish = language === "es";
  const safeReservationNumber = escapeHtml(input.reservationNumber);
  const safeGuestName = escapeHtml(
    input.guestName?.trim() || (isSpanish ? "Huésped" : "Guest")
  );
  const safePropertyName = escapeHtml(input.propertyName);
  const dateTimeZone = normalizePropertyTimeZone(input.propertyTimeZone);
  const formattedCheckIn = formatBookingDateTime(
    input.checkIn,
    dateTimeZone,
    language
  );

  const safeDirectBookingUrl = input.directBookingUrl ? getSafeUrl(input.directBookingUrl) : null;
  const safeMapsLink = input.mapsLink ? getSafeUrl(input.mapsLink) : null;
  const safeVerificationUrl = input.verificationUrl
    ? getSafeUrl(input.verificationUrl)
    : null;
  const safeAddress = input.address?.trim()
    ? escapeHtml(input.address.trim())
    : null;

  if (!precheckinResend) {
    if (isProd) {
      throw new Error("RESEND_API_KEY missing in production");
    }

    console.log("RESEND_API_KEY missing. Guest pre-checkin email fallback.", {
      to: input.to,
      reservationNumber: input.reservationNumber,
    });

    return { ok: true, mode: "console" };
  }

  const locationBlock = safeMapsLink || safeAddress
    ? `
      <div style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:14px;padding:16px;margin:18px 0;">
        <p style="margin:0 0 6px;font-weight:800;">${isSpanish ? "Ubicación" : "Location"}</p>
        ${safeAddress ? `<p style="margin:0 0 8px;">${safeAddress}</p>` : ""}
        ${safeMapsLink ? `<a href="${escapeHtml(safeMapsLink)}" style="font-weight:800;">${isSpanish ? "Abrir en Google Maps" : "Open in Google Maps"}</a>` : ""}
      </div>
    `
    : "";

  const verificationBlock = safeVerificationUrl
    ? `
      <div style="background:#fff7ed;border:1px solid #fdba74;border-radius:14px;padding:16px;margin:18px 0;">
        <p style="margin:0 0 10px;font-weight:800;">
          ${isSpanish ? "Acción requerida antes de recibir acceso" : "Action required before access is released"}
        </p>
        <p style="margin:0 0 12px;">
          ${isSpanish
            ? "Complete la verificación pendiente para que Pin&Go pueda liberar su acceso de forma segura."
            : "Complete the pending verification so Pin&Go can securely release your access."}
        </p>
        <a href="${escapeHtml(safeVerificationUrl)}" style="display:inline-block;background:#ea580c;color:#fff;text-decoration:none;padding:11px 15px;border-radius:9px;font-weight:800;">
          ${isSpanish ? "Completar verificación" : "Complete verification"}
        </a>
      </div>
    `
    : `
      <div style="background:#ecfdf5;border:1px solid #a7f3d0;border-radius:14px;padding:16px;margin:18px 0;">
        <p style="margin:0;font-weight:800;">
          ${isSpanish ? "Su pre-check-in está al día." : "Your pre-check-in is up to date."}
        </p>
      </div>
    `;

  const { data, error } = await precheckinResend.emails.send({
    from: qa ? qa.from : getEmailSender("reservations"),
    to: input.to,
    ...(!qa && input.replyTo ? { replyTo: input.replyTo } : {}),
    subject: getGuestPreCheckinEmailSubject(input),
    ...(isCanaryMessageId(input.canaryMessageLogId) && process.env.GUEST_JOURNEY_CANARY_EXECUTE === "1" &&
      process.env.GUEST_JOURNEY_CANARY_EMAIL_CALLBACK_ENABLED === "1" &&
      input.to === process.env.GUEST_JOURNEY_CANARY_EMAIL
      ? {tags:[{name:CANARY_EMAIL_TAG,value:input.canaryMessageLogId}]} : input.directPrecheckinMessageLogId ? {tags:[{name:DIRECT_PRECHECKIN_EMAIL_TAG,value:input.directPrecheckinMessageLogId}]} : {}),
    html: `
      <div style="font-family:Arial,sans-serif;color:#111827;line-height:1.6;max-width:680px;margin:0 auto;">
        <div style="background:linear-gradient(135deg,#020617,#1d4ed8);color:#ffffff;border-radius:18px;padding:24px;margin-bottom:20px;">
          <p style="margin:0 0 8px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;font-weight:800;">
            ${isSpanish ? "Pre-check-in Pin&Go" : "Pin&Go Pre-check-in"}
          </p>
          <h1 style="margin:0;font-size:28px;line-height:1.15;">
            ${isSpanish ? "Información para su llegada" : "Arrival information"}
          </h1>
          <p style="margin:10px 0 0;color:#dbeafe;font-weight:700;">
            ${isSpanish ? "Reservación" : "Reservation"} #${safeReservationNumber}
          </p>
        </div>

        <p>${isSpanish ? "Hola" : "Hi"} ${safeGuestName},</p>
        <p>
          ${isSpanish
            ? `Su llegada a <strong>${safePropertyName}</strong> es el <strong>${escapeHtml(formattedCheckIn)}</strong>.`
            : `Your arrival at <strong>${safePropertyName}</strong> is <strong>${escapeHtml(formattedCheckIn)}</strong>.`}
        </p>

        ${input.arrivalLocation ? `<p><strong>${escapeHtml(input.arrivalLocation)}</strong></p>` : ""}
        ${locationBlock}
        ${verificationBlock}

        <p style="color:#64748b;font-size:13px;">
          ${isSpanish
            ? "Este correo contiene información de llegada. El acceso se envía por separado cuando todos los requisitos aplicables estén completos."
            : "This email contains arrival information. Access is sent separately once all applicable requirements are complete."}
        </p>

        ${safeDirectBookingUrl ? `
        <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:14px;padding:16px;margin:24px 0;">
          <p style="margin:0 0 8px;font-weight:800;">${isSpanish ? "Tu próxima escapada empieza aquí" : "Your next getaway starts here"}</p>
          <p style="margin:0 0 14px;">${isSpanish
            ? "Guarda el enlace de esta propiedad para consultar disponibilidad y reservar directamente tu próxima estadía con nosotros."
            : "Save this property's link to check availability and book your next stay directly with us."}</p>
          <a href="${escapeHtml(safeDirectBookingUrl)}" style="display:inline-block;background:#1d4ed8;color:#ffffff;text-decoration:none;padding:11px 15px;border-radius:9px;font-weight:800;">${isSpanish ? "Reservar mi próxima estadía" : "Book my next stay"}</a>
        </div>` : ""}

        <p>Pin&Go</p>
      </div>
    `,
  });

  if (error) {
    throw new Error(`Resend guest pre-checkin email failed: ${error.message}`);
  }

  console.log("PRECHECKIN EMAIL SENT", {
    to: input.to,
    reservationNumber: input.reservationNumber,
  });

  return { ok: true, mode: "resend", data };
}

export async function sendGuestAccessPasscodeEmail(
  input: SendGuestAccessPasscodeEmailInput
) {
  const {
    to,
    replyTo,
    reservationNumber,
    guestName,
    propertyName,
    passcode,
    unlockKey,
    validFrom,
    validUntil,
    propertyTimeZone,
    preferredLanguage,
  } = input;
  const language = resolveGuestLanguage(preferredLanguage);
  const isSpanish = language === "es";

  const safeReservationNumber =
    escapeHtml(reservationNumber);
  const safeGuestName = escapeHtml(
    guestName?.trim() || (isSpanish ? "Huésped" : "Guest")
  );
  const safePropertyName =
    escapeHtml(propertyName);
  const safePasscode = escapeHtml(passcode);
  const safeUnlockKey = escapeHtml(
    unlockKey?.trim() || "#"
  );
  const dateTimeZone =
    normalizePropertyTimeZone(propertyTimeZone);

  const guestAppUrl = input.guestAppUrl ? getSafeUrl(input.guestAppUrl) : null;
  const guestAppBlock = guestAppUrl ? `<div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:14px;padding:20px;margin:20px 0;color:#1e3a8a;">
<h2 style="margin:0 0 10px;">${isSpanish ? "Tu estadía en Pin&amp;Go Guest" : "Your stay in Pin&amp;Go Guest"}</h2>
<p>${isSpanish ? "Lleva tu reservación y tus datos de acceso en el teléfono. También puedes abrir la cerradura por Bluetooth desde la app durante el horario autorizado de tu estadía." : "Keep your reservation and access details on your phone. You can also unlock the door via Bluetooth from the app during your authorized stay window."}</p>
<h3>${isSpanish ? "1. Descarga la app para tu teléfono" : "1. Download the app for your phone"}</h3>
<p>${isSpanish ? "Elige solo el enlace que corresponde a tu teléfono: App Store para iPhone o Google Play para Android. Instala Pin&amp;Go Guest y luego vuelve a este correo en ese mismo teléfono. Si ya la tienes instalada, pasa al paso 2." : "Choose the link for your phone: App Store for iPhone or Google Play for Android. Install Pin&amp;Go Guest, then return to this email on that same phone. If it is already installed, go to step 2."}</p>
<p><a href="https://apps.apple.com/app/id6823247069" target="_blank" rel="noopener noreferrer" style="display:inline-block;background:#1d4ed8;color:#ffffff;padding:12px 18px;border-radius:10px;text-decoration:none;font-weight:700;">${isSpanish ? "iPhone · Descargar en App Store" : "iPhone \u00b7 Download on the App Store"}</a></p>
<p><a href="https://play.google.com/store/apps/details?id=com.pingo.guest" target="_blank" rel="noopener noreferrer" style="display:inline-block;background:#1d4ed8;color:#ffffff;padding:12px 18px;border-radius:10px;text-decoration:none;font-weight:700;">${isSpanish ? "Android · Descargar en Google Play" : "Android \u00b7 Download on Google Play"}</a></p>
<h3>${isSpanish ? "2. Vincula tu reservación" : "2. Link your reservation"}</h3>
<p>${isSpanish ? "Después de instalarla, pulsa el siguiente botón desde el teléfono donde usarás la app:" : "After installing it, tap the following button on the phone where you will use the app:"}</p>
<a href="${escapeHtml(guestAppUrl)}" style="display:inline-block;background:#1d4ed8;color:#ffffff;padding:12px 18px;border-radius:10px;text-decoration:none;font-weight:700;">${isSpanish ? "Vincular mi reservación con Pin&amp;Go Guest" : "Link my reservation to Pin&amp;Go Guest"}</a>
<p>${isSpanish ? "Solicita el código de verificación que enviaremos al email de tu reservación. Escríbelo en la página para confirmar tu dispositivo y pulsa «Abrir en Pin&amp;Go Guest». Tu estadía quedará vinculada a la app. Este código de verificación no es el PIN de la cerradura." : "Request the verification code we will send to your reservation email. Enter it on the page to confirm your device, then tap \u201cOpen in Pin&amp;Go Guest\u201d. Your stay will be linked to the app. This verification code is not the door PIN."}</p>
<h3>${isSpanish ? "3. Abre la cerradura por Bluetooth" : "3. Unlock via Bluetooth"}</h3>
<ol style="padding-left:22px;">
<li style="margin-bottom:8px;">${isSpanish ? "Al llegar al alojamiento, abre la app y entra en Access (Acceso)." : "When you arrive at the accommodation, open the app and go to Access."}</li>
<li style="margin-bottom:8px;">${isSpanish ? "Activa Bluetooth en tu teléfono y concede los permisos que solicite la app para comunicarse con la cerradura. Mantén conexión a internet para que la app valide tu acceso." : "Turn on Bluetooth on your phone and allow the permissions the app requests to communicate with the lock. Keep an internet connection so the app can validate your access."}</li>
<li style="margin-bottom:8px;">${isSpanish ? "Acércate a la cerradura y pulsa «Abrir con Bluetooth» en Access (Acceso). La app prepara tu llave automáticamente; no tienes que seleccionarla." : "Stand near the lock and tap «Unlock with Bluetooth» in Access. The app prepares your key automatically; you do not need to select one."}</li>
</ol>
<p><strong>${isSpanish ? "Para abrir, tu reservación debe estar vinculada, los requisitos de registro solicitados deben estar completos y tu acceso debe estar liberado y dentro del horario autorizado. Instalar o vincular la app no adelanta la hora de entrada." : "To unlock, your reservation must be linked, any requested registration requirements must be complete, and your access must be released and within its authorized window. Installing or linking the app does not allow an earlier check-in."}</strong></p>
<p>${isSpanish ? "Si el botón aún no aparece o no puedes abrir, consulta el código y las instrucciones de acceso de tu reservación. Si necesitas ayuda, utiliza el contacto del anfitrión indicado en este correo." : "If the button is not visible yet or you cannot unlock, check your reservation\u2019s access code and entry instructions. If you need help, use the host contact provided in this email."}</p>
<p>${isSpanish ? "Dentro de la app: Stay muestra tu reservación; Access, tus credenciales y horarios de acceso; Help, las opciones de ayuda." : "In the app: Stay shows your reservation; Access shows your credentials and entry times; Help provides assistance options."}</p>
<p style="font-size:13px;margin-bottom:0;">${isSpanish ? "La app es opcional: también puedes continuar desde el navegador. Guarda este correo y vuelve al enlace de tu reservación si necesitas vincularla de nuevo. No compartas tus enlaces privados, códigos de verificación ni credenciales de acceso." : "The app is optional: you can also continue in your browser. Keep this email and return to your reservation link if you need to link it again. Do not share private links, verification codes, or access credentials."}</p>
</div>` : "";

  if (!resend) {
    if (isProd) {
      throw new Error(
        "RESEND_API_KEY missing in production"
      );
    }

    console.log(
      "RESEND_API_KEY missing. Guest access email fallback.",
      {
        to,
        reservationNumber,
      }
    );

    return {
      ok: true,
      mode: "console",
    };
  }

  const { data, error } =
    await resend.emails.send({
      from: getEmailSender("access"),
      to,
      ...(replyTo ? { replyTo } : {}),
      subject:
        `${isSpanish ? "Su acceso Pin&Go está listo - Reservación" : "Your Pin&Go access is ready - Reservation"} #${reservationNumber}`,
      html: `
        <div style="font-family:Arial,sans-serif;color:#111827;line-height:1.6;max-width:680px;margin:0 auto;">
          <div style="background:linear-gradient(135deg,#020617,#1d4ed8);color:#ffffff;border-radius:18px;padding:24px;margin-bottom:20px;">
            <p style="margin:0 0 8px;font-size:12px;letter-spacing:0.08em;text-transform:uppercase;font-weight:800;">
              ${isSpanish ? "Acceso seguro Pin&Go" : "Pin&Go Secure Access"}
            </p>

            <h1 style="margin:0;font-size:28px;line-height:1.15;">
              ${isSpanish ? "Su acceso está listo" : "Your access is ready"}
            </h1>

            <p style="margin:10px 0 0;color:#dbeafe;font-weight:700;">
              ${isSpanish ? "Reservación" : "Reservation"} #${safeReservationNumber}
            </p>
          </div>

          <p>${isSpanish ? "Hola" : "Hi"} ${safeGuestName},</p>

          <p>
            ${isSpanish ? "Su acceso temporal para" : "Your temporary access for"}
            <strong>${safePropertyName}</strong>
            ${isSpanish ? "está listo." : "is ready."}
          </p>

          ${input.arrivalLocation ? `<p><strong>${escapeHtml(input.arrivalLocation)}</strong></p>` : ""}

          <div style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:16px;padding:20px;margin:22px 0;text-align:center;">
            <p style="margin:0 0 8px;color:#475569;font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;">
              ${isSpanish ? "Código de acceso" : "Access code"}
            </p>

            <p style="margin:0;font-size:34px;font-weight:800;letter-spacing:0.16em;color:#0f172a;">
              ${safePasscode}
            </p>
          </div>

          <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:14px;padding:16px;margin:20px 0;">
            <p style="margin:0 0 8px;">
              <strong>${isSpanish ? "Válido desde" : "Valid from"}:</strong>
              ${formatBookingDateTime(
                validFrom,
                dateTimeZone,
                language
              )}
            </p>

            <p style="margin:0 0 8px;">
              <strong>${isSpanish ? "Válido hasta" : "Valid until"}:</strong>
              ${formatBookingDateTime(
                validUntil,
                dateTimeZone,
                language
              )}
            </p>

            <p style="margin:0;">
              ${isSpanish ? "Ingrese el código en el teclado y presione" : "Enter the code on the keypad and press"}
              <strong>${safeUnlockKey}</strong>
              ${isSpanish ? "para abrir." : "to unlock."}
            </p>
          </div>

          <p>
            ${isSpanish
              ? "Esta credencial es personal y no debe compartirse con personas que no estén incluidas en su reservación."
              : "This access credential is personal. Do not share it with anyone who is not included in your reservation."}
          </p>

          ${guestAppBlock}
          <p>
            Pin&Go
          </p>
        </div>
      `,
    });

  if (error) {
    throw new Error(
      `Resend guest access email failed: ${error.message}`
    );
  }

  console.log(
    "GUEST ACCESS EMAIL SENT",
    {
      to,
      reservationNumber,
    }
  );

  return {
    ok: true,
    mode: "resend",
    data,
  };
}

export type SendGuestVerificationReminderEmailInput = {
  to: string;
  replyTo?: string | null;
  reservationNumber: string;
  guestName?: string | null;
  propertyName: string;
  checkIn: Date;
  propertyTimeZone?: string | null;
  verificationUrl: string;
  preferredLanguage?: string | null;
};

export async function sendGuestVerificationReminderEmail(
  input: SendGuestVerificationReminderEmailInput
) {
  const {
    to,
    replyTo,
    reservationNumber,
    guestName,
    propertyName,
    checkIn,
    propertyTimeZone,
    verificationUrl,
    preferredLanguage,
  } = input;
  const language = resolveGuestLanguage(preferredLanguage);
  const isSpanish = language === "es";

  const safeReservationNumber =
    escapeHtml(reservationNumber);

  const safeGuestName =
    escapeHtml(
      guestName?.trim() || (isSpanish ? "Huésped" : "Guest")
    );

  const safePropertyName =
    escapeHtml(propertyName);

  const normalizedVerificationUrl =
    getSafeUrl(verificationUrl);

  if (!normalizedVerificationUrl) {
    throw new Error(
      "Guest verification reminder URL is missing or invalid"
    );
  }

  const safeVerificationUrl =
    escapeHtml(normalizedVerificationUrl);

  const dateTimeZone =
    normalizePropertyTimeZone(
      propertyTimeZone
    );

  const formattedCheckIn =
    formatBookingDateTime(
      checkIn,
      dateTimeZone,
      language
    );

  if (!resend) {
    if (isProd) {
      throw new Error(
        "RESEND_API_KEY missing in production"
      );
    }

    console.log(
      "RESEND_API_KEY missing. Guest verification reminder fallback.",
      {
        to,
        reservationNumber,
      }
    );

    return {
      ok: true,
      mode: "console",
    };
  }

  const { data, error } =
    await resend.emails.send({
      from: getEmailSender("reservations"),
      to,
      ...(replyTo ? { replyTo } : {}),
      subject:
        `${isSpanish ? "Acción requerida - Reservación" : "Action required - Reservation"} #${reservationNumber}`,
      html: `
        <div style="font-family:Arial,sans-serif;color:#111827;line-height:1.6;max-width:680px;margin:0 auto;">
          <div style="background:linear-gradient(135deg,#020617,#1d4ed8);color:#ffffff;border-radius:18px;padding:24px;margin-bottom:20px;">
            <p style="margin:0 0 8px;font-size:12px;letter-spacing:0.08em;text-transform:uppercase;font-weight:800;">
              Pin&amp;Go Guest Services
            </p>

            <h1 style="margin:0;font-size:28px;line-height:1.15;">
              ${isSpanish ? "Registro seguro aún requerido" : "Secure pre-check-in still required"}
            </h1>

            <p style="margin:12px 0 0;color:#dbeafe;font-weight:700;">
              ${isSpanish ? "Reservación" : "Reservation"} #${safeReservationNumber}
            </p>
          </div>

          <p>
            ${isSpanish ? "Hola" : "Hi"} ${safeGuestName},
          </p>

          <p>
            ${isSpanish ? "Su estadía en" : "Your stay at"}
            <strong>${safePropertyName}</strong>
            ${isSpanish ? "se aproxima." : "is approaching."}
          </p>

          <p>
            ${isSpanish ? "Su check-in está programado para" : "Your scheduled check-in is"}:
            <strong>${escapeHtml(formattedCheckIn)}</strong>
          </p>

          <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:16px;padding:20px;margin:22px 0;">
            <p style="margin:0 0 14px;color:#1e40af;">
              ${isSpanish
                ? "Complete la verificación de identidad, revise y acepte las reglas de la propiedad y la política de cancelación, y firme el acuerdo del huésped antes de que Pin&amp;Go pueda entregar su acceso digital."
                : "Complete identity verification, review and accept the property rules and cancellation policy, and sign the guest agreement before Pin&amp;Go can release your digital access."}
            </p>

            <p style="margin:0 0 18px;">
              <a
                href="${safeVerificationUrl}"
                style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;padding:14px 20px;border-radius:12px;font-weight:800;"
              >
                ${isSpanish ? "Completar registro seguro" : "Complete secure pre-check-in"}
              </a>
            </p>

            <p style="margin:0;color:#475569;font-size:13px;">
              ${isSpanish ? "Enlace seguro" : "Secure link"}:
              <br />
              <a
                href="${safeVerificationUrl}"
                style="color:#2563eb;word-break:break-all;"
              >
                ${safeVerificationUrl}
              </a>
            </p>
          </div>

          <p style="color:#475569;font-size:13px;">
            ${isSpanish
              ? "Este mensaje automático fue enviado por Pin&amp;Go Guest Services."
              : "This automated message was sent by Pin&amp;Go Guest Services."}
          </p>
        </div>
      `,
    });

  if (error) {
    throw new Error(
      `Guest verification reminder email failed: ${error.message}`
    );
  }

  return {
    ok: true,
    mode: "resend",
    data,
  };
}

export async function sendCleaningHostAttentionEmail(input: {
  to: string[];
  propertyName: string;
  cleanerName: string;
  reservationNumber?: string | null;
  dashboardUrl: string;
  idempotencyKey: string;
  attentionReason?: string;
}) {
  const recipients = Array.from(new Set(input.to.map(v => String(v ?? "").trim().toLowerCase()).filter(Boolean)));
  if (!recipients.length) throw new Error("CLEANING_HOST_ATTENTION_RECIPIENT_REQUIRED");
  const safeProperty = escapeHtml(input.propertyName);
  const safeCleaner = escapeHtml(input.cleanerName);
  const safeReservation = input.reservationNumber ? escapeHtml(input.reservationNumber) : null;
  const safeDashboardUrl = getSafeUrl(input.dashboardUrl);
  if (!safeDashboardUrl) throw new Error("CLEANING_HOST_ATTENTION_DASHBOARD_URL_INVALID");
  if (!resend) {
    if (isProd) throw new Error("RESEND_API_KEY missing in production");
    return { ok: true, mode: "console" as const, providerMessageId: null, recipients };
  }
  const { data, error } = await resend.emails.send({
    from: getEmailSender("cleaning"),
    to: recipients,
    subject: input.attentionReason ? "Pin&Go: cleaning needs attention / limpieza requiere atención" : "Pin&Go: cleaning confirmation needs attention / confirmacion pendiente",
    html: `
      <div style="font-family:Arial,sans-serif;color:#111827;line-height:1.6;max-width:680px;margin:auto">
        <h1>Cleaning confirmation needs attention / Confirmacion de limpieza pendiente</h1>
        ${input.attentionReason ? `<p>A reported cleaning issue at <strong>${safeProperty}</strong> requires your review in Mission Control.</p><p>Un problema reportado en la limpieza de <strong>${safeProperty}</strong> requiere tu revisión en Mission Control.</p>` : `<p>Pin&amp;Go has not received the cleaner's completion confirmation for <strong>${safeProperty}</strong> after the agreed follow-up window.</p><p>Pin&amp;Go no ha recibido la confirmacion de finalizacion del cleaner para <strong>${safeProperty}</strong> despues del margen acordado.</p>`}
        <p><strong>Cleaner:</strong> ${safeCleaner}</p>
        ${safeReservation ? `<p><strong>Reservation / Reservacion:</strong> #${safeReservation}</p>` : ""}
        <p><strong>This does not confirm that cleaning was not completed.</strong><br/><strong>Esto no confirma que la limpieza no se haya realizado.</strong></p>
        <p><a href="${escapeHtml(safeDashboardUrl)}">Review in Pin&amp;Go / Revisar en Pin&amp;Go</a></p>
      </div>`,
  }, { idempotencyKey: input.idempotencyKey });
  if (error) throw Object.assign(new Error(`CLEANING_HOST_ATTENTION_EMAIL_REJECTED: ${error.name}`), { statusCode: (error as any).statusCode, providerCode: error.name });
  if (!data?.id) throw new Error("CLEANING_HOST_ATTENTION_EMAIL_ACK_MISSING");
  return { ok: true, mode: "resend" as const, providerMessageId: data.id, recipients };
}

export async function sendDeviceGatewayCriticalAlertEmail(
  input: SendDeviceGatewayCriticalAlertEmailInput
) {
  const recipients = Array.from(
    new Set(
      input.to
        .map((email) => String(email ?? "").trim().toLowerCase())
        .filter(Boolean)
    )
  );

  if (recipients.length === 0) {
    throw new Error(
      "Device gateway critical alert requires at least one recipient"
    );
  }

  const safePropertyName = escapeHtml(input.propertyName);
  const safeLockName = escapeHtml(input.lockName);
  const safeReservationNumber = input.reservationNumber
    ? escapeHtml(input.reservationNumber)
    : null;
  const connectivityIssue =
    input.connectivityIssue ?? "GATEWAY_OFFLINE";
  const lockLinkStale =
    connectivityIssue === "LOCK_LINK_STALE";
  const inStay = input.stayPhase === "IN_STAY";

  const formattedCheckIn = formatBookingDateTime(
    input.checkIn,
    input.propertyTimeZone,
    "en"
  );

  if (!resend) {
    if (isProd) {
      throw new Error(
        "RESEND_API_KEY missing in production"
      );
    }

    console.log(
      "RESEND_API_KEY missing. Device gateway critical alert fallback.",
      {
        to: recipients,
        propertyName: input.propertyName,
        lockName: input.lockName,
        reservationNumber:
          input.reservationNumber ?? null,
        connectivityIssue,
        stayPhase: input.stayPhase ?? "PRE_ARRIVAL",
      }
    );

    return {
      ok: true,
      mode: "console" as const,
      providerMessageId: null,
      recipients,
    };
  }

  const subject = lockLinkStale
    ? inStay
      ? "CRITICAL / CRÍTICO: Lock communication unavailable during guest stay"
      : "CRITICAL / CRÍTICO: Lock is not communicating with gateway"
    : inStay
      ? "CRITICAL / CRÍTICO: Gateway offline during guest stay"
      : "CRITICAL / CRÍTICO: Gateway offline before guest check-in";

  const heading = lockLinkStale
    ? "Lock communication unavailable / Cerradura sin comunicación"
    : "Gateway offline / Gateway desconectado";

  const detectedEn = lockLinkStale
    ? inStay
      ? `Pin&amp;Go detected that the gateway for <strong>${safePropertyName}</strong> is online, but <strong>${safeLockName}</strong> has stopped refreshing its gateway-to-lock signal during an active guest stay.`
      : `Pin&amp;Go detected that the gateway for <strong>${safePropertyName}</strong> is online, but <strong>${safeLockName}</strong> has not refreshed its gateway-to-lock signal before guest check-in.`
    : inStay
      ? `Pin&amp;Go detected that the gateway for <strong>${safePropertyName}</strong> is offline during an active guest stay.`
      : `Pin&amp;Go detected that the gateway for <strong>${safePropertyName}</strong> remains offline less than six hours before guest check-in.`;

  const detectedEs = lockLinkStale
    ? inStay
      ? `Pin&amp;Go detectó que el gateway de <strong>${safePropertyName}</strong> está online, pero <strong>${safeLockName}</strong> dejó de actualizar su señal gateway↔cerradura durante una estadía activa.`
      : `Pin&amp;Go detectó que el gateway de <strong>${safePropertyName}</strong> está online, pero <strong>${safeLockName}</strong> no ha actualizado su señal gateway↔cerradura antes del check-in.`
    : inStay
      ? `Pin&amp;Go detectó que el gateway de <strong>${safePropertyName}</strong> está desconectado durante una estadía activa.`
      : `Pin&amp;Go detectó que el gateway de <strong>${safePropertyName}</strong> continúa desconectado a menos de seis horas del check-in.`;

  const actionEn = lockLinkStale
    ? "Wake or touch the lock, verify battery and Bluetooth range, and confirm the gateway remains close enough to communicate with the lock."
    : "Restore gateway connectivity immediately to preserve remote access automation.";

  const actionEs = lockLinkStale
    ? "Active o toque la cerradura, verifique la batería y el alcance Bluetooth, y confirme que el gateway esté lo suficientemente cerca para comunicarse con la cerradura."
    : "Restaure inmediatamente la conexión del gateway para preservar la automatización remota de acceso.";

  const { data, error } =
    await resend.emails.send({
      from: getEmailSender("incidents"),
      to: recipients,
      subject,
      html: `
        <div style="font-family:Arial,sans-serif;color:#111827;line-height:1.6;max-width:680px;margin:0 auto;">
          <div style="background:#7f1d1d;color:#ffffff;border-radius:18px;padding:24px;margin-bottom:20px;">
            <p style="margin:0 0 8px;font-size:12px;letter-spacing:0.08em;text-transform:uppercase;font-weight:800;">
              Pin&amp;Go Mission Control
            </p>

            <h1 style="margin:0;font-size:28px;line-height:1.15;">
              ${heading}
            </h1>
          </div>

          <p>
            ${detectedEn}
          </p>

          <p>
            ${detectedEs}
          </p>

          <div style="background:#fef2f2;border:1px solid #fecaca;border-radius:16px;padding:20px;margin:22px 0;">
            <p style="margin:0 0 8px;">
              <strong>Lock / Cerradura:</strong>
              ${safeLockName}
            </p>

            ${
              safeReservationNumber
                ? `
                  <p style="margin:0 0 8px;">
                    <strong>Reservation / Reservación:</strong>
                    #${safeReservationNumber}
                  </p>
                `
                : ""
            }

            <p style="margin:0;">
              <strong>Check-in:</strong>
              ${escapeHtml(formattedCheckIn)}
            </p>
          </div>

          <h2 style="font-size:18px;margin-bottom:8px;">
            Required action / Acción requerida
          </h2>

          <p>
            ${actionEn}
          </p>

          <p>
            ${actionEs}
          </p>

          <p style="color:#475569;font-size:13px;">
            Pin&amp;Go will continue checking connectivity automatically.<br />
            Pin&amp;Go continuará verificando la conectividad automáticamente.
          </p>
        </div>
      `,
    });

  if (error) {
    throw new Error(
      `Device gateway critical alert email failed: ${error.message}`
    );
  }

  return {
    ok: true,
    mode: "resend" as const,
    providerMessageId:
      data?.id ?? null,
    recipients,
  };
}

export async function sendManualReservationGuestCancellationEmail(
  input: SendManualReservationGuestCancellationEmailInput
) {
  const {
    to,
    replyTo,
    reservationNumber,
    guestName,
    propertyName,
    checkIn,
    checkOut,
    propertyTimeZone,
    cancelledAt,
    reason,
    preferredLanguage,
  } = input;

  const language = resolveGuestLanguage(preferredLanguage);
  const isSpanish = language === "es";
  const dateTimeZone = normalizePropertyTimeZone(propertyTimeZone);
  const safeReservationNumber = escapeHtml(reservationNumber);
  const safeGuestName = escapeHtml(
    guestName || (isSpanish ? "huésped" : "guest")
  );
  const safePropertyName = escapeHtml(propertyName);
  const safeReason = escapeHtml(reason);
  const title = isSpanish
    ? "Su reservación fue cancelada"
    : "Your reservation was cancelled";
  const subject = isSpanish
    ? `Reservación #${reservationNumber} cancelada - ${propertyName}`
    : `Reservation #${reservationNumber} cancelled - ${propertyName}`;

  if (!resend) {
    if (isProd) {
      throw new Error("RESEND_API_KEY missing in production");
    }

    console.log(
      "📨 RESEND_API_KEY missing. Manual reservation guest cancellation fallback."
    );
    console.log("TO:", to);

    return {
      ok: true,
      mode: "console" as const,
      providerMessageId: null,
    };
  }

  const { data, error } = await resend.emails.send({
    from: getEmailSender("reservations"),
    to,
    ...(replyTo ? { replyTo } : {}),
    subject,
    html: `
      <div style="font-family:Arial,sans-serif;color:#111827;line-height:1.6;max-width:680px;margin:0 auto;">
        <div style="background:linear-gradient(135deg,#020617,#1d4ed8);color:#ffffff;border-radius:18px;padding:24px;margin-bottom:20px;">
          <p style="margin:0 0 8px;font-size:12px;letter-spacing:0.08em;text-transform:uppercase;font-weight:800;">
            ${isSpanish ? "Actualización de Pin&Go" : "Pin&Go update"}
          </p>
          <h1 style="margin:0;font-size:28px;line-height:1.15;">
            ${escapeHtml(title)}
          </h1>
          <p style="margin:10px 0 0;color:#dbeafe;font-weight:700;">
            ${isSpanish ? "Reservación" : "Reservation"} #${safeReservationNumber}
          </p>
        </div>

        <p>${isSpanish ? "Hola" : "Hi"} ${safeGuestName},</p>

        <p>
          ${isSpanish
            ? `El anfitrión canceló su reservación para <strong>${safePropertyName}</strong>.`
            : `The host cancelled your reservation for <strong>${safePropertyName}</strong>.`}
        </p>

        <div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:14px;padding:16px;margin:20px 0;">
          <p>
            <strong>${isSpanish ? "Número de reservación" : "Reservation number"}:</strong>
            #${safeReservationNumber}
          </p>
          <p>
            <strong>${isSpanish ? "Propiedad" : "Property"}:</strong>
            ${safePropertyName}
          </p>
          <p>
            <strong>${isSpanish ? "Entrada" : "Check-in"}:</strong>
            ${formatBookingDate(checkIn, dateTimeZone, language)}
          </p>
          <p>
            <strong>${isSpanish ? "Salida" : "Check-out"}:</strong>
            ${formatBookingDate(checkOut, dateTimeZone, language)}
          </p>
          <p>
            <strong>${isSpanish ? "Cancelada el" : "Cancelled at"}:</strong>
            ${formatBookingDateTime(cancelledAt, dateTimeZone, language)}
          </p>
          <p>
            <strong>${isSpanish ? "Motivo" : "Reason"}:</strong>
            ${safeReason}
          </p>
        </div>

        <p>
          ${isSpanish
            ? "Si necesita información adicional, responda a este correo para comunicarse con el anfitrión."
            : "If you need additional information, reply to this email to contact the host."}
        </p>

        <p>
          ${isSpanish ? "Gracias" : "Thank you"},<br />
          Pin&amp;Go
        </p>
      </div>
    `,
  });

  if (error) {
    throw new Error(
      `Manual reservation guest cancellation email failed: ${error.message}`
    );
  }

  return {
    ok: true,
    mode: "resend" as const,
    providerMessageId: data?.id ?? null,
  };
}
