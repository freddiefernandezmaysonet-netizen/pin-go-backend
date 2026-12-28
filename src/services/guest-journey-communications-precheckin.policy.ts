import { GUEST_ARRIVAL_LEAD_MS } from "./guest-arrival-window.js";
import { isInternalDemo } from "./internal-demo-scope";
import { isGuestOperationalSmsEligible } from "./guest-journey-access-communications-bridge.policy";

export type FirstPrecheckinReservation = {
  propertyId?: string; property?: { status?: string } | null;
  source: string | null; externalProvider: string | null; externalId: string | null;
  status: string; paymentState: string; cancelledAt: Date | null;
  createdAt: Date; checkIn: Date; checkOut: Date;
  guestEmail: string | null; guestPhone: string | null; externalRaw: unknown;
};

/** First-send contract initially invoked only by the isolated lab. Preserves
 * legacy SMS catch-up and the distinct email window; OTA retains its owner. */
export function firstPrecheckinBlockReason(r: FirstPrecheckinReservation, channel: "sms" | "email", now: Date, scopedPilot = false): string | null {
  if (![now, r.createdAt, r.checkIn, r.checkOut].every(d => d instanceof Date && Number.isFinite(d.getTime())) || r.checkIn >= r.checkOut)
    return "INVALID_DATES";
  const directBooking = r.source === "DIRECT_BOOKING" && (r.externalProvider ? r.externalProvider === "PIN_GO_DIRECT" : !r.externalId);
  const pilotDemo = scopedPilot && isInternalDemo(r);
  if (!directBooking && !pilotDemo)
    return "EXTERNAL_OWNER_REQUIRED";
  if (r.status !== "ACTIVE" || r.cancelledAt) return "RESERVATION_INACTIVE";
  if (r.paymentState !== "PAID") return "PAYMENT_NOT_READY";
  if (now >= r.checkOut) return "STAY_ENDED";
  if (r.checkIn.getTime() - now.getTime() > GUEST_ARRIVAL_LEAD_MS) return "NOT_DUE";
  if (channel === "email") {
    if (now >= r.checkIn && r.createdAt < r.checkIn) return "EMAIL_WINDOW_CLOSED";
    if (!r.guestEmail?.trim()) return "EMAIL_MISSING";
  } else {
    if (!r.guestPhone?.trim()) return "PHONE_MISSING";
    if (pilotDemo) {
      const consent = (r.externalRaw as {consent?: {smsConsent?: boolean; stayNotificationsConsent?: boolean; consentSource?: string}}).consent;
      if (consent?.consentSource !== "INTERNAL_DEMO_CENTER" || consent.smsConsent !== true || consent.stayNotificationsConsent !== true)
        return "SMS_NOT_ELIGIBLE";
    } else if (!isGuestOperationalSmsEligible(r)) return "SMS_NOT_ELIGIBLE";
  }
  return null;
}
