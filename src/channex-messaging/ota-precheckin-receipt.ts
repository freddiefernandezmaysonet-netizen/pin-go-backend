import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";

type Scope = {
  organizationId: string; propertyId: string; id: string;
  externalId: string | null; provider: "AIRBNB" | "BOOKING_COM"; checkIn: Date; checkOut: Date;
};
const digest = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** One pre-check-in claim per arrival, shared by general and scoped Airbnb routes.
 * Checkout does not change the arrival text; other communication identities are unchanged.
 */
export function otaPrecheckinReceiptId(s: Scope): string {
  return "otapre_v2_" + digest([
    s.organizationId, s.propertyId, s.id, s.externalId, s.provider, "PRECHECKIN", s.checkIn.toISOString(),
  ]);
}

export async function readOtaPrecheckinReceipt(prisma: PrismaClient, s: Scope): Promise<"SENT" | "UNKNOWN" | null> {
  const current = await prisma.messageLog.findUnique({ where: { id: otaPrecheckinReceiptId(s) }, select: { status: true } });
  if (current) return current.status === "SENT" ? "SENT" : "UNKNOWN";

  // An exact old receipt proves same arrival. An unmatched historical receipt
  // might represent just a checkout revision. Neither claim delivery nor resend
  // it automatically without evidence of the original arrival.
  const scope = [s.organizationId, s.propertyId, s.id, s.externalId];
  const dates = [s.checkIn.toISOString(), s.checkOut.toISOString(), null, null];
  const ids = ["otacomm_" + digest([...scope, s.provider, "PRECHECKIN", ...dates])];
  if (s.provider === "AIRBNB") ids.push("abcomm_" + digest([...scope, "PRECHECKIN", ...dates]));
  const legacy = await prisma.messageLog.findMany({
    where: {
      organizationId: s.organizationId, propertyId: s.propertyId, reservationId: s.id,
      channel: "channex", provider: "channex", communicationType: "PRECHECKIN",
      OR: [{ id: { startsWith: "otacomm_" } }, { id: { startsWith: "abcomm_" } }],
    },
    select: { id: true, status: true },
  });
  if (legacy.some(row => ids.includes(row.id) && row.status === "SENT")) return "SENT";
  return legacy.length ? "UNKNOWN" : null;
}
