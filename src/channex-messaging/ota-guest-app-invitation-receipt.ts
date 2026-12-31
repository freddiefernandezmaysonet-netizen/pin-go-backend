import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";

type InvitationScope = {
  organizationId: string; propertyId: string; id: string;
  externalId: string | null; provider: "AIRBNB" | "BOOKING_COM";
};

/** Stable identity of the actual authorized invitation URL, not the stay dates.
 * No URL or token is persisted in receipt metadata. */
export function otaGuestAppInvitationReceiptId(s: InvitationScope, url: string): string {
  return "otainvite_v2_" + createHash("sha256").update(JSON.stringify([
    s.organizationId, s.propertyId, s.id, s.externalId, s.provider,
    "GUEST_APP_ACTIVATION", createHash("sha256").update(url).digest("hex"),
  ])).digest("hex");
}

export async function readOtaGuestAppInvitationReceipt(
  prisma: PrismaClient, s: InvitationScope, url: string,
): Promise<"SENT" | "UNKNOWN" | "LEGACY_ACCEPTED" | null> {
  const current = await prisma.messageLog.findUnique({
    where: { id: otaGuestAppInvitationReceiptId(s, url) }, select: { status: true },
  });
  if (current) return current.status === "SENT" ? "SENT" : "UNKNOWN";
  // Historical IDs depended on dates and recorded neither link nor token identity.
  // Do not assert that such a receipt covers the current URL or send another blindly.
  const legacy = await prisma.messageLog.findMany({
    where: {
      organizationId: s.organizationId, propertyId: s.propertyId, reservationId: s.id,
      channel: "channex", provider: "channex", communicationType: "GUEST_APP_ACTIVATION",
      OR: [{ id: { startsWith: "otacomm_" } }, { id: { startsWith: "abcomm_" } }],
    }, select: { id: true, status: true },
  });
  if (!legacy.length) return null;
  return legacy.every(row => row.status === "SENT") ? "LEGACY_ACCEPTED" : "UNKNOWN";
}
