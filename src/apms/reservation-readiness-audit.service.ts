import type { ApmsAuditEntry, Prisma, PrismaClient } from "@prisma/client";
import type { AuditEntry } from "./audit-types";
import { persistAuditEntry } from "./audit-persistence.service";

type Observation = { status: string; confirmationId: string | null; confirmationStatus: string | null };
type AuditReader = Pick<PrismaClient, "$queryRaw">;
const prefix = "reservation-complete-flow:";
const revisionMarker = ":v2:";

// These values describe polling/observation volume, not a new operational outcome.
// Keep them in the immutable stored evidence, but do not generate a new revision
// solely because a poll refreshed an unchanged result.
const observationOnly = new Set([
  "messageDispatchLogCount", "messageLogCount", "auditEntryCount",
  "lastReconciledAt", "lastHardwareSyncAt", "hostPayoutLastSyncedAt",
  "distributionLastSyncedAt", "lastAppliedAt",
]);
function materialValue(value: unknown): unknown {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(materialValue);
  if (typeof value === "object") {
    const row = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(row).sort()
      .filter(key => !observationOnly.has(key))
      .map(key => [key, materialValue(row[key])]));
  }
  return value;
}
function materialEvidence(entry: {
  status: string; severity?: string | null; reason?: string | null;
  eventType?: string | null; summary?: string | null;
  recommendedAction?: string | null; decisions?: unknown; metadata?: unknown;
}) {
  return JSON.stringify(materialValue({
    status: entry.status, severity: entry.severity ?? null, reason: entry.reason ?? null,
    eventType: entry.eventType ?? null, summary: entry.summary ?? null,
    recommendedAction: entry.recommendedAction ?? null,
    decisions: entry.decisions ?? null, metadata: entry.metadata ?? null,
  }));
}

/**
 * Serialize the append and projection for one reservation. The previous
 * immutable evidence is never overwritten. Comparing only the current revision
 * makes A -> B -> A a new episode, not a replay of the first A.
 * A stale assessment must not replace a later observation or reopen attention.
 */
export async function persistReservationReadinessAudit(
  db: PrismaClient,
  entry: AuditEntry,
  observed: Observation | null,
  project?: (tx: Prisma.TransactionClient, persisted: ApmsAuditEntry) => Promise<void>,
): Promise<ApmsAuditEntry | null> {
  const reservationId = entry.metadata?.reservationId;
  if (typeof reservationId !== "string" || entry.decisionId !== prefix + reservationId)
    throw new Error("RESERVATION_READINESS_AUDIT_SCOPE_INVALID");
  const root = entry.decisionId;
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${root}, 0))`;
    const latest = await tx.apmsAuditEntry.findFirst({
      where: { reservationId, engine: "Reservation", OR: [
        { decisionId: root }, { decisionId: { startsWith: root + revisionMarker } },
      ] },
      // Fixed-width numeric suffix orders revisions independently of clocks.
      orderBy: { decisionId: "desc" },
    });
    if (latest?.startedAt && entry.startedAt && latest.startedAt > entry.startedAt) return null;
    const live = await tx.reservation.findUnique({
      where: { id: reservationId }, select: { status: true, propertyId: true, property: { select: { organizationId: true } } },
    });
    if (observed) {
      if (!live || live.status !== observed.status || live.status === "CANCELLED" ||
          live.propertyId !== entry.metadata?.propertyId ||
          live.property.organizationId !== entry.metadata?.organizationId) return null;
      const offer = await tx.cleaningConfirmation.findFirst({
        where: { reservationId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true, status: true },
      });
      if ((offer?.id ?? null) !== observed.confirmationId ||
          (offer?.status ?? null) !== observed.confirmationStatus) return null;
    } else if (live) return null; // A not-found assessment is already obsolete.

    let persisted: ApmsAuditEntry;
    if (latest && materialEvidence(latest) === materialEvidence(entry)) {
      persisted = latest;
    } else {
      const previousRevision = latest?.decisionId.startsWith(root + revisionMarker)
        ? Number(latest.decisionId.slice((root + revisionMarker).length)) : 0;
      if (!Number.isSafeInteger(previousRevision) || previousRevision < 0 || previousRevision >= 999999999999)
        throw new Error("RESERVATION_READINESS_AUDIT_REVISION_INVALID");
      const decisionId = latest ? root + revisionMarker + String(previousRevision + 1).padStart(12, "0") : root;
      persisted = await persistAuditEntry(tx, { ...entry, decisionId });
    }
    if (project) await project(tx, persisted);
    return persisted;
  });
}

/**
 * The 25-row history cap is intentional for display, not for current state.
 * Fetch one current readiness revision per relevant reservation in the same
 * authenticated organization/property. Include unresolved stays after checkout;
 * no issue projection or message/access action occurs here.
 */
export async function readCurrentReservationReadinessAudits(
  db: AuditReader, organizationId: string, propertyId: string, at: Date,
) {
  return db.$queryRaw<ApmsAuditEntry[]>`
    SELECT DISTINCT ON (a."reservationId") a.*
    FROM "ApmsAuditEntry" a
    JOIN "Reservation" r ON r.id = a."reservationId" AND r."propertyId" = ${propertyId}
    WHERE a."organizationId" = ${organizationId} AND a."propertyId" = ${propertyId}
      AND a.engine = 'Reservation' AND r.status = 'ACTIVE'
      AND (a."decisionId" = 'reservation-complete-flow:' || r.id
        OR left(a."decisionId", length('reservation-complete-flow:' || r.id || ':v2:'))
          = 'reservation-complete-flow:' || r.id || ':v2:')
      AND (r."checkOut" >= ${at} OR EXISTS (
        SELECT 1 FROM "OperationalIssue" i
        WHERE i."organizationId" = ${organizationId} AND i."propertyId" = ${propertyId}
          AND i."reservationId" = r.id AND i."workflowState" <> 'RESOLVED'
      ))
    ORDER BY a."reservationId", a."decisionId" DESC
  `;
}
