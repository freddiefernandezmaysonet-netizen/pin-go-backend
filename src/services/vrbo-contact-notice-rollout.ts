import { isVrboContactSource } from "./vrbo-contact-notice-settings.service";

type NoticeMode = "LEGACY" | "HISTORICAL_PILOT" | "PANEL_ONLY" | "PILOT";

/** A newly ingested row is not evidence of a newly booked stay.
 * For a controlled pilot, email only for the one independently verified test booking.
 */
export function vrboContactNoticeMode(reservation: {
  source?: string | null;
  propertyId?: string;
  externalId?: string | null;
  createdAt?: Date;
}, env: NodeJS.ProcessEnv = process.env): NoticeMode {
  if (!isVrboContactSource(reservation.source)) return "LEGACY";
  const propertyId = env.VRBO_CONTACT_NOTICE_PILOT_PROPERTY_ID?.trim();
  if (!propertyId || propertyId !== reservation.propertyId) return "LEGACY";
  if (env.VRBO_CONTACT_NOTICE_PILOT_MODE?.trim() !== "TEST_BOOKING") return "PANEL_ONLY";
  const testBookingId = env.VRBO_CONTACT_NOTICE_PILOT_TEST_BOOKING_ID?.trim();
  const start = env.VRBO_CONTACT_NOTICE_PILOT_START_UTC?.trim();
  if (!testBookingId || !start ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(start)) return "PANEL_ONLY";
  const timestamp = Date.parse(start);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== start.replace(/(?<!\.\d{3})Z$/, ".000Z")) return "PANEL_ONLY";
  if (!(reservation.createdAt && reservation.createdAt.getTime() >= timestamp)) return "HISTORICAL_PILOT";
  return reservation.externalId === testBookingId ? "PILOT" : "PANEL_ONLY";
}
