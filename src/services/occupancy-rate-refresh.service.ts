import type { Prisma, PrismaClient } from "@prisma/client";
import { resolveChannexAriMapping } from "../pms/outbound/channex-ari-mapping.service";
import { CHANNEX_ARI_FULL_SYNC_DAYS } from "../pms/outbound/channex-ari-lifecycle.policy";
import { createChannexAriOutboxEvent } from "../pms/outbound/channex-ari-outbox.service";
import {
  calculateDirectBookingPricingWithDependencies,
  propertyDayOrdinal,
} from "./direct-booking-pricing.service";

type TargetState = "connected" | "sync_pending" | "unavailable";

// Channel availability is distinct from the local Full Sync qualification.
// Never promote a connection or call the provider from this periodic task.
export async function occupancyTargetState(
  tx: Prisma.TransactionClient,
  propertyId: string,
  organizationId: string,
  mapping: Awaited<ReturnType<typeof resolveChannexAriMapping>>,
): Promise<TargetState> {
  const distribution = await tx.distributionProperty.findFirst({
    where: {
      propertyId, organizationId, platform: "CHANNEX", provisioningStatus: "READY",
      externalPropertyId: mapping.channexPropertyId,
      externalPrimaryRoomTypeId: mapping.externalRoomTypeId,
      externalPrimaryRatePlanId: mapping.channexRatePlanId,
    },
    select: { otaChannelConnections: {
      where: {
        propertyId, organizationId, disconnectedAt: null, externalConnectionId: { not: null },
        status: { in: ["ACTIVE", "DEGRADED", "READINESS_CHECK"] },
      },
      select: {
        id: true, provider: true, status: true, externalConnectionId: true,
        lastLifecycleEventType: true, lastLifecycleOccurredAt: true,
        authorizationReadiness: true, mappingReadiness: true, distributionReadiness: true,
      },
    } },
  });
  const candidates = (distribution?.otaChannelConnections ?? []).filter(c =>
    c.externalConnectionId?.trim() &&
    !["disconnect_channel", "disconnect_listing", "deactivate_channel"].includes(c.lastLifecycleEventType ?? "") &&
    ![c.authorizationReadiness, c.mappingReadiness, c.distributionReadiness].includes("BLOCKED"));
  if (candidates.some(c => c.status === "ACTIVE" && c.distributionReadiness === "READY")) {
    return "connected";
  }
  for (const c of candidates) {
    // Read the most recent check, including negative results. Never search
    // backwards for a success that may predate a disconnect or remapping.
    const last = await tx.apmsAuditEntry.findFirst({
      where: {
        propertyId, organizationId, entityId: c.id, entityType: "DISTRIBUTION",
        engine: "OTA_DISTRIBUTION", eventType: "DECISION_APPLIED",
        summary: "Canonical OTA readiness reconciled from exact Channex evidence",
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { metadata: true, createdAt: true },
    });
    if (!last || (c.lastLifecycleOccurredAt && last.createdAt < c.lastLifecycleOccurredAt)) continue;
    const m = last.metadata as Prisma.JsonObject | null;
    const v = m?.channelVerification as Prisma.JsonObject | undefined;
    if (m?.provider === c.provider && m.resolvedExternalConnectionId === c.externalConnectionId &&
        m.externalPropertyId === mapping.channexPropertyId &&
        m.externalRoomTypeId === mapping.externalRoomTypeId &&
        m.externalRatePlanId === mapping.channexRatePlanId &&
        v?.identityVerified === true && v.activeState === true &&
        v.connectedEvidenceVerified === true && v.mappingVerified === true) return "sync_pending";
  }
  return "unavailable";
}

// Discover newly eligible properties each tick. Revisit old checkpoints once
// after deactivation so reactivation starts with a clean window.
export async function occupancyRefreshIds(db: PrismaClient) {
  const [active, previous] = await Promise.all([
    db.property.findMany({
      where: {
        status: "ACTIVE", distributionEnabled: true, distributionStatus: "ACTIVE",
        dynamicPricingEnabled: true, occupancyPricingEnabled: true,
        occupancyLookaheadDays: { gt: 0 },
        otaChannelConnections: { some: {
          status: { in: ["ACTIVE", "DEGRADED", "READINESS_CHECK"] }, disconnectedAt: null,
          externalConnectionId: { not: null },
        } },
      },
      select: { id: true },
    }),
    db.occupancyRateWindow.findMany({ select: { propertyId: true } }),
  ]);
  return [...new Set([...active.map(p => p.id), ...previous.map(p => p.propertyId)])];
}

// The existing dispatcher owns delivery, retries and channel credentials.
// Serialize only concurrent producers for this property. The checkpoint and
// the request commit together. Re-reading current rates covers missed ticks.
export async function refreshOccupancyRates(db: PrismaClient, propertyId: string, now = new Date()) {
  return db.$transaction(async tx => {
    const [lock] = await tx.$queryRaw<Array<{ acquired: boolean }>>`
      SELECT pg_try_advisory_xact_lock(hashtextextended(${"occupancy:" + propertyId}, 0)) AS acquired
    `;
    if (!lock?.acquired) return "busy";

    const property = await tx.property.findUnique({
      where: { id: propertyId },
      select: {
        organizationId: true, timezone: true, status: true, distributionEnabled: true,
        distributionStatus: true, dynamicPricingEnabled: true, occupancyPricingEnabled: true,
        occupancyLookaheadDays: true,
      },
    });
    if (!property || property.status !== "ACTIVE" || !property.distributionEnabled ||
        property.distributionStatus !== "ACTIVE" || !property.dynamicPricingEnabled ||
        !property.occupancyPricingEnabled || property.occupancyLookaheadDays < 1) {
      await tx.occupancyRateWindow.deleteMany({ where: { propertyId } });
      return "disabled";
    }

    const { organizationId } = property;
    // A former distribution mapping may already have been removed while a
    // checkpoint remains. Clear the checkpoint without trying to map an OTA
    // that no longer exists; a candidate OTA with a broken mapping still fails.
    const potentialChannel = await tx.otaChannelConnection.findFirst({
      where: {
        propertyId, organizationId, disconnectedAt: null,
        externalConnectionId: { not: null },
        status: { in: ["ACTIVE", "DEGRADED", "READINESS_CHECK"] },
      },
      select: { id: true },
    });
    if (!potentialChannel) {
      await tx.occupancyRateWindow.deleteMany({ where: { propertyId, organizationId } });
      return "no_channel";
    }
    const mapping = await resolveChannexAriMapping(tx, { organizationId, propertyId });
    if (await occupancyTargetState(tx, propertyId, organizationId, mapping) === "unavailable") {
      await tx.occupancyRateWindow.deleteMany({ where: { propertyId, organizationId } });
      return "no_channel";
    }
    const mappingKey = JSON.stringify([mapping.connectionId, mapping.listingId,
      mapping.channexPropertyId, mapping.externalRoomTypeId, mapping.channexRatePlanId]);
    const previous = await tx.occupancyRateWindow.findUnique({ where: { propertyId } });
    const priorRates = previous?.organizationId === organizationId && previous.mappingKey === mappingKey
      ? previous.rates as Record<string, number> : {};

    const start = propertyDayOrdinal(now, property.timezone);
    const days = Math.min(property.occupancyLookaheadDays, CHANNEX_ARI_FULL_SYNC_DAYS);
    const { nightlyRates } = await calculateDirectBookingPricingWithDependencies({
      propertyId, checkIn: new Date(start), checkOut: new Date(start + days * 86400000),
      includeAuditEntries: false,
    }, { db: tx, now: () => now });

    const rates: Record<string, number> = {};
    const dateKeys: string[] = [];
    for (const night of nightlyRates) {
      // Manual prices already have their own producer.
      if (night.pricingBreakdown[0]?.rule === "CUSTOM_RATE") continue;
      if (!Number.isFinite(night.rate) || night.rate <= 0) throw new Error("INVALID_OCCUPANCY_RATE");
      rates[night.date] = night.rate;
      if (priorRates[night.date] !== night.rate) dateKeys.push(night.date);
    }
    if (dateKeys.length) {
      await createChannexAriOutboxEvent(tx, {
        organizationId, propertyId, now, messageKind: "RATES_RESTRICTIONS",
        trigger: "OCCUPANCY_WINDOW_REFRESH", changedFields: ["rate"], dateKeys,
        sourceEntityType: "PROPERTY", sourceEntityId: propertyId,
      });
    }
    if (dateKeys.length || !previous || previous.mappingKey !== mappingKey ||
        previous.organizationId !== organizationId || Object.keys(priorRates).length !== Object.keys(rates).length) {
      const data = { organizationId, mappingKey, rates };
      await tx.occupancyRateWindow.upsert({
        where: { propertyId }, create: { propertyId, ...data }, update: data,
      });
    }
    return dateKeys.length ? "queued" : "unchanged";
  });
}
