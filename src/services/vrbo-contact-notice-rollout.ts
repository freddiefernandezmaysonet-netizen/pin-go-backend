import { isVrboContactSource } from "./vrbo-contact-notice-settings.service";

/** With no explicit pilot configuration, preserve existing notification behavior. */
export function vrboContactNoticeMode(reservation: {
  source?: string | null;
  propertyId?: string;
  createdAt?: Date;
}, env: NodeJS.ProcessEnv = process.env): "LEGACY" | "HISTORICAL_PILOT" | "PILOT" {
  if (!isVrboContactSource(reservation.source)) return "LEGACY";
  const propertyId = env.VRBO_CONTACT_NOTICE_PILOT_PROPERTY_ID?.trim();
  const start = env.VRBO_CONTACT_NOTICE_PILOT_START_UTC?.trim();
  if (!propertyId || propertyId !== reservation.propertyId || !start ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(start)) return "LEGACY";
  const timestamp = Date.parse(start);
  if (!Number.isFinite(timestamp)) return "LEGACY";
  return reservation.createdAt && reservation.createdAt.getTime() >= timestamp ? "PILOT" : "HISTORICAL_PILOT";
}
