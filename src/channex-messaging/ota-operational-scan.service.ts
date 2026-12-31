import { GUEST_ARRIVAL_LEAD_MS } from "../services/guest-arrival-window.js";
import type { PrismaClient } from "@prisma/client";
import { isOtaGuestExternalDeliveryBlocked } from "../services/ota-guest-external-messaging.policy.js";
import { deliverOtaOperationalCommunication } from "./ota-operational-guest.service.js";
import { reconcileOtaOperationalDeliveryAttention } from "./ota-operational-attention.service.js";

const PAGE_SIZE = 100;
const CONCURRENCY = 4;
const MAX_PAGES = 100;
// Exactly the spellings normalized by resolveChannexOperationalProvider.
// Restrict the SQL scan before pagination so unrelated OTA traffic cannot
// starve Booking.com/Airbnb when many reservations are due simultaneously.
const OTA_SOURCE_SPELLINGS = [
  "airbnb", "air bnb", "air.bnb", "air-bnb", "air_bnb",
  "bookingcom", "booking com", "booking.com", "booking-com", "booking_com",
] as const;

/**
 * Scan due OTA operational events independently of the guest's phone/email.
 * Re-scan from the beginning each cycle; durable Channex receipts deduplicate.
 * No in-memory cursor advances past failed work.
 */
export async function processOtaOperationalCommunications(
  prisma: PrismaClient,
  env: NodeJS.ProcessEnv = process.env,
  now = new Date(),
  deliver: typeof deliverOtaOperationalCommunication = deliverOtaOperationalCommunication,
  reconcile: typeof reconcileOtaOperationalDeliveryAttention = reconcileOtaOperationalDeliveryAttention,
): Promise<{ candidates: number; accepted: number; blocked: number }> {
  if (!String(env.OTA_GUEST_EXTERNAL_MESSAGING_BLOCKED_PROVIDERS ?? "").trim()) {
    return { candidates: 0, accepted: 0, blocked: 0 };
  }

  const arrivalThrough = new Date(now.getTime() + GUEST_ARRIVAL_LEAD_MS);
  const pastHour = new Date(now.getTime() - 3600000);
  let cursor: string | undefined;
  let candidates = 0, accepted = 0, blocked = 0;
  let exhausted = false;

  for (let page = 0; page < MAX_PAGES; page++) {
    const rows = await prisma.reservation.findMany({
      where: {
        externalProvider: "CHANNEX", externalId: { not: null },
        source: { in: [...OTA_SOURCE_SPELLINGS], mode: "insensitive" },
        status: "ACTIVE", paymentState: "PAID", cancelledAt: null,
        OR: [
          { checkIn: { gt: now, lte: arrivalThrough } },
          {
            guestAccessReleaseStatus: "RELEASED",
            checkIn: { lte: arrivalThrough }, checkOut: { gt: now },
          },
          { checkOut: { gte: pastHour, lte: now } },
        ],
      },
      select: {
        id: true, source: true, externalProvider: true, externalId: true,
        reservationNumber: true, propertyId: true,
        property: { select: { organizationId: true } },
        checkIn: true, checkOut: true, guestAccessReleaseStatus: true,
      },
      orderBy: { id: "asc" },
      take: PAGE_SIZE,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });

    const eligible = rows.filter(r =>
      isOtaGuestExternalDeliveryBlocked(r, "sms", env) ||
      isOtaGuestExternalDeliveryBlocked(r, "email", env),
    );
    candidates += eligible.length;

    for (let index = 0; index < eligible.length; index += CONCURRENCY) {
      await Promise.all(eligible.slice(index, index + CONCURRENCY).map(async r => {
        const types: Array<"PRECHECKIN" | "GUEST_ACCESS_PASSCODE" | "GUEST_APP_ACTIVATION" | "CHECKOUT"> = [];
        if (r.checkIn > now && r.checkIn <= arrivalThrough) types.push("PRECHECKIN");
        if (r.guestAccessReleaseStatus === "RELEASED" && r.checkOut > now &&
            r.checkIn <= arrivalThrough) types.push("GUEST_ACCESS_PASSCODE", "GUEST_APP_ACTIVATION");
        if (r.checkOut >= pastHour && r.checkOut <= now) types.push("CHECKOUT");

        let accessAccepted = false;
        for (const type of types) {
          if (type === "GUEST_APP_ACTIVATION" && !accessAccepted) continue;
          try {
            const result = await deliver(
              prisma, r.id, type, { env, now },
            );
            // A previously accepted, unversioned optional invitation is not
            // evidence that the current link was sent. Withhold blind resend
            // without counting it as a delivery or opening a new host task.
            if (type === "GUEST_APP_ACTIVATION" && result?.skipped &&
                result.error === "OTA_OPERATIONAL_GUEST_APP_LEGACY_ACCEPTED_UNVERSIONED") {
              // Reconcile only an existing link-availability warning. No delivery
              // credit, new host task or blind resend for the historical receipt.
              try {
                await reconcile(prisma, {
                  organizationId: r.property.organizationId,
                  propertyId: r.propertyId,
                  reservationId: r.id,
                  reservationNumber: r.reservationNumber,
                  type, ok: false, error: result.error, now,
                });
              } catch {
                console.error("[OTA_CHANNEX_HOST_ATTENTION_WRITE_FAILED]", {
                  reservationId: r.id, type,
                });
              }
              continue;
            }
            if (result?.ok) {
              accepted++;
              if (type === "GUEST_ACCESS_PASSCODE") accessAccepted = true;
            }
            else if (result) {
              blocked++;
              // No credentials, phone, guest message or provider error bodies.
              console.error("[OTA_CHANNEX_OPERATIONAL_BLOCKED]", {
                reservationId: r.id, type, code: result.error ?? "UNKNOWN",
              });
            }
            if (result) {
              try {
                await reconcile(prisma, {
                  organizationId: r.property.organizationId,
                  propertyId: r.propertyId,
                  reservationId: r.id,
                  reservationNumber: r.reservationNumber,
                  type, ok: result.ok, now,
                  ...(result.error ? { error: result.error } : {}),
                });
              } catch {
                // Channex send outcome is authoritative even if Mission Control
                // persistence fails. The next scan can reconcile the issue.
                console.error("[OTA_CHANNEX_HOST_ATTENTION_WRITE_FAILED]", {
                  reservationId: r.id, type,
                });
              }
            }
          } catch {
            blocked++;
            console.error("[OTA_CHANNEX_OPERATIONAL_BLOCKED]", {
              reservationId: r.id, type, code: "UNEXPECTED",
            });
            try {
              await reconcile(prisma, {
                organizationId: r.property.organizationId,
                propertyId: r.propertyId,
                reservationId: r.id,
                reservationNumber: r.reservationNumber,
                type, ok: false, error: "OTA_OPERATIONAL_UNEXPECTED", now,
              });
            } catch {
              console.error("[OTA_CHANNEX_HOST_ATTENTION_WRITE_FAILED]", {
                reservationId: r.id, type,
              });
            }
          }
        }
      }));
    }

    if (rows.length < PAGE_SIZE) {
      exhausted = true;
      break;
    }
    cursor = rows[rows.length - 1]!.id;
  }

  if (!exhausted) {
    // Explicit failure rather than silently starving later reservations.
    throw Error("OTA_CHANNEX_OPERATIONAL_SCAN_PAGE_LIMIT");
  }
  return { candidates, accepted, blocked };
}
