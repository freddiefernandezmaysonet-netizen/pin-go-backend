import { recoverScopedTwilioReceipt } from "./guest-journey-canary-twilio-receipt-lookup.service.js";
import type { PrismaClient } from "@prisma/client";
import { recoverDeliveryReceipts } from "./message-delivery-receipt-recovery.service";
import { materializeScopedPrecheckin } from "./guest-journey-precheckin-materialization.service";
import { runGuestJourneyCommunicationsOwnerCycle } from "./guest-journey-communications-owner-cycle.service";
import { reconcileGuestJourneyCommunicationEvidence } from "./guest-journey-communications-recovery.service";
import type { GuestJourneyCommunicationsOwnerConfig } from "./guest-journey-communications-owner.config";

export async function runPrecheckinCanary(db: PrismaClient, config: GuestJourneyCommunicationsOwnerConfig, now: Date) {
  if (process.env.GUEST_JOURNEY_CANARY_EXECUTE !== "1") return;
  const {GUEST_JOURNEY_CANARY_ORGANIZATION_ID: organizationId, GUEST_JOURNEY_CANARY_PROPERTY_ID: propertyId,
    GUEST_JOURNEY_CANARY_RESERVATION_ID: reservationId, GUEST_JOURNEY_CANARY_EMAIL: email,
    GUEST_JOURNEY_CANARY_SMS: sms} = process.env;
  if (!organizationId || !propertyId || !reservationId || !email || !sms ||
      process.env.MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED !== "1") throw Error("PRECHECKIN_CANARY_CONFIGURATION_INVALID");
  const scope = {organizationId, propertyId};
  const testReservation = await db.reservation.findFirst({where: {
    id: reservationId, propertyId, property: {organizationId, isTestProperty: true},
  }, select: {id: true}});
  if (!testReservation) throw Error("PRECHECKIN_CANARY_TEST_RESERVATION_REQUIRED");
  await materializeScopedPrecheckin(db, scope, reservationId, now, undefined, {email, sms});
  await runGuestJourneyCommunicationsOwnerCycle(db, {...config, enabled: true, organizationIds: [organizationId],
    propertyIds: [propertyId], batchSize: 2}, {now, canaryReservationId: reservationId});
  // Apply only previously authenticated, correlated receipts from this pilot.
  // SMS callback recovery requires its existing explicit flag; email is scoped
  // to this same pilot. Never enable the global receipt recovery worker here.
  await recoverDeliveryReceipts(db, {MESSAGE_DELIVERY_RECEIPT_RECOVERY_MODE: "APPLY"}, {
    ...scope, reservationId, smsCallbackEnabled: process.env.GUEST_JOURNEY_CANARY_SMS_CALLBACK_ENABLED === "1",
  });
  // A missing callback is not permission to send again. This optional QA-only
  // GET records authentic provider evidence and lets normal reconciliation close it.
  const providerLookup = await recoverScopedTwilioReceipt(db, process.env, now);
  if (providerLookup.providerReads) console.info("[APMS_SMS_CANARY_PROVIDER_LOOKUP]", providerLookup);
  const pending = await db.guestJourneyCoordinationIntent.findMany({where: {
    reservationId, targetEngine: "COMMUNICATIONS", reasonCode: "PRECHECKIN_CANARY_FIRST_SEND", status: "WAITING_FOR_EVIDENCE",
    reservation: {propertyId, property: {organizationId}},
  }, take: 2, select: {id: true}});
  for (const intent of pending) await reconcileGuestJourneyCommunicationEvidence(db, {...scope, intentId: intent.id});
}
