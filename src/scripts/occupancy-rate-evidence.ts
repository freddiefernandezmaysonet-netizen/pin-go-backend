// Read-only. Run with tsx src/scripts/occupancy-rate-evidence.ts ORG_ID PROPERTY_ID YYYY-MM-DD
// An accepted ARI request is not proof of a public OTA price.
import { PrismaClient } from "@prisma/client";
import { pathToFileURL } from "node:url";
import { resolveChannexAriMapping } from "../pms/outbound/channex-ari-mapping.service";
import { calculateDirectBookingPricingWithDependencies, propertyDayOrdinal } from "../services/direct-booking-pricing.service";

type Receipt = {
  status: string; sentAt: Date | null; queuedAt: Date; httpStatus: number | null;
  channexTaskId: string | null; warningCount: number; cents: number;
};

export async function inspectOccupancyRate(db: PrismaClient, organizationId: string,
  propertyId: string, date: string, now = new Date()) {
  if (!organizationId || !propertyId || !/^\d{4}-\d{2}-\d{2}$/.test(date))
    throw new Error("Expected organization ID, property ID and YYYY-MM-DD");
  const checkIn = new Date(date + "T00:00:00Z");
  if (!Number.isFinite(+checkIn) || checkIn.toISOString().slice(0, 10) !== date)
    throw new Error("Invalid calendar date");

  return db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const map = await resolveChannexAriMapping(tx, { organizationId, propertyId });
    const property = await tx.property.findUniqueOrThrow({ where: { id: propertyId },
      select: { timezone: true, occupancyLookaheadDays: true, dynamicPricingEnabled: true, occupancyPricingEnabled: true } });
    const [night] = (await calculateDirectBookingPricingWithDependencies({
      propertyId, checkIn, checkOut: new Date(+checkIn + 86400000),
      includeAuditEntries: false, includeOccupancyDetails: true,
    }, { db: tx, now: () => now })).nightlyRates;
    if (!night) throw new Error("Missing calculated rate");

    // Filter by the actual rate value and mapped plan. Sparse deliveries and
    // restriction-only changes can cover the same dates without setting a price.
    const rows = await tx.$queryRaw<Receipt[]>`
      SELECT DISTINCT ON (d.status = 'SENT') d.status, d."sentAt", d."queuedAt",
        d."httpStatus", d."channexTaskId", d."warningCount", (v->>'rate')::float8 AS cents
      FROM "ChannexAriDelivery" d
      CROSS JOIN LATERAL jsonb_array_elements(d.payload->'values') v
      WHERE d."organizationId" = ${organizationId} AND d."propertyId" = ${propertyId}
        AND d."connectionId" = ${map.connectionId} AND d."listingId" = ${map.listingId}
        AND d."messageKind" = 'RATES_RESTRICTIONS' AND d.status <> 'SUPERSEDED'
        AND d."dateFrom" <= ${date}::date AND d."dateToExclusive" > ${date}::date
        AND v->>'property_id' = ${map.channexPropertyId} AND v->>'rate_plan_id' = ${map.channexRatePlanId}
        AND jsonb_typeof(v->'rate') = 'number'
        AND (v->>'date' = ${date} OR ${date} BETWEEN v->>'date_from' AND v->>'date_to')
      ORDER BY (d.status = 'SENT'), d."sentAt" DESC NULLS LAST, d."queuedAt" DESC, d.id DESC
    `;
    const sent = rows.find(row => row.status === "SENT");
    const outstanding = rows.find(row => row.status !== "SENT");
    const reliable = sent?.sentAt && sent.channexTaskId && sent.warningCount === 0 &&
      sent.httpStatus != null && sent.httpStatus >= 200 && sent.httpStatus < 300;
    const expectedCents = Math.round(night.rate * 100);
    const offset = (+checkIn - propertyDayOrdinal(now, property.timezone)) / 86400000;
    return {
      date, expectedCents, rules: night.appliedRules,
      withinWindow: offset >= 0 && offset < property.occupancyLookaheadDays,
      occupancyEnabled: property.dynamicPricingEnabled && property.occupancyPricingEnabled,
      lastSent: sent ?? null, latestNonSent: outstanding ?? null,
      comparison: !sent ? "NO_SENT_RATE" : !reliable ? "INCOMPLETE_EVIDENCE" :
        sent.cents === expectedCents ? "MATCH_LAST_SENT" : "DIFFERS_FROM_LAST_SENT",
      publicOtaPrice: "UNVERIFIED",
    };
  }, { isolationLevel: "RepeatableRead" });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const db = new PrismaClient();
  const [, , org = "", property = "", date = ""] = process.argv;
  inspectOccupancyRate(db, org, property, date)
    .then(report => console.log(JSON.stringify(report, null, 2)))
    .catch(() => { console.error("Unable to verify rate. Check scope, mapping, date and database access."); process.exitCode = 1; })
    .finally(() => db.$disconnect());
}
