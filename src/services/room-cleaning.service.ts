import { Prisma, type PrismaClient } from "@prisma/client";

type Cleaner = { id: string; organizationId: string };
type RoomTask = { id: string; roomId: string; label: string; propertyName: string;
  departure: Date; timezone: string; cleanedAt: Date | null };
type RoomContext = { roomId: string; departure: string };

// The same eligibility query powers the cleaner's list and rechecks every write.
async function dueRooms(db: Pick<PrismaClient, "$queryRaw">, staff: Cleaner, now: Date, stayId?: string) {
  return db.$queryRaw<RoomTask[]>(Prisma.sql`
    SELECT s.id, room.id AS "roomId", room.label, p.name AS "propertyName",
      r."checkOut" AS departure, p.timezone,
      CASE WHEN s."cleanedRoomId" = room.id AND s."cleanedDeparture" = r."checkOut"
        THEN s."cleanedAt" END AS "cleanedAt"
    FROM "ReservationRoomStay" s
    JOIN "PropertyRoom" room ON room.id = s."roomId" AND room."categoryId" = s."categoryId"
    JOIN "PropertyRoomCategory" cat ON cat.id = room."categoryId"
    JOIN "Reservation" r ON r.id = s."reservationId" AND r."propertyId" = cat."propertyId"
    JOIN "Property" p ON p.id = r."propertyId"
    JOIN "PropertyStaff" ps ON ps."propertyId" = p.id AND ps."staffMemberId" = ${staff.id}
    JOIN "StaffMember" sm ON sm.id = ps."staffMemberId" AND sm."organizationId" = p."organizationId"
    LEFT JOIN LATERAL (
      SELECT c."staffMemberId", c.status FROM "CleaningConfirmation" c
      WHERE c."propertyId" = p.id AND c."reservationId" = r.id
      ORDER BY c."createdAt" DESC, c.id DESC LIMIT 1
    ) offer ON true
    WHERE p."organizationId" = ${staff.organizationId} AND p.status = 'ACTIVE'
      AND sm."isActive" AND ps."isActive" AND r.status = 'ACTIVE'
      AND CASE WHEN offer.status IS NOT NULL THEN offer.status = 'CONFIRMED' AND offer."staffMemberId" = sm.id
        ELSE ps.id = (SELECT a.id FROM "PropertyStaff" a JOIN "StaffMember" m ON m.id = a."staffMemberId"
          WHERE a."propertyId" = p.id AND a."isActive" AND m."isActive" AND m."organizationId" = p."organizationId"
          AND EXISTS (SELECT FROM "DashboardUser" u WHERE u.id = m."dashboardUserId" AND u."isActive"
            AND u."organizationId" = p."organizationId" AND u.role = 'CLEANER')
          ORDER BY CASE WHEN a.role = 'PRIMARY' THEN 0 ELSE 1 END, a."backupOrder" NULLS LAST, a.id LIMIT 1) END
      AND r."checkOut" + p."cleaningStartOffsetMinutes" * interval '1 minute' <= ${now}
      AND NOT EXISTS (
        SELECT 1 FROM "Reservation" other WHERE other."propertyId" = p.id AND other.id <> r.id
          AND other.status = 'ACTIVE' AND other."checkOut" > r."checkOut" AND other."checkIn" <= ${now}
          AND (NOT EXISTS (SELECT FROM "ReservationRoomStay" x WHERE x."reservationId" = other.id)
            OR EXISTS (SELECT FROM "ReservationRoomStay" x WHERE x."reservationId" = other.id
              AND (x."roomId" IS NULL OR x."roomId" = room.id))))
      ${stayId ? Prisma.sql`AND s.id = ${stayId}` : Prisma.sql`AND (s."cleanedAt" IS NULL OR s."cleanedRoomId" IS DISTINCT FROM room.id
        OR s."cleanedDeparture" IS DISTINCT FROM r."checkOut" OR s."cleanedAt" >= ${new Date(now.getTime()-86400000)})`}
    ORDER BY r."checkOut", p.name, room.label, s.id`);
}

export function listRoomCleanings(db: PrismaClient, staff: Cleaner, now = new Date()) {
  return dueRooms(db, staff, now);
}

export async function completeRoomCleaning(db: PrismaClient, staff: Cleaner, stayId: string, expected: RoomContext, now = new Date()) {
  return db.$transaction(async tx => {
    const [task] = await dueRooms(tx, staff, now, stayId);
    if (!task || task.roomId !== expected.roomId || task.departure.toISOString() !== expected.departure) return null;
    if (task.cleanedAt) return task.cleanedAt;
    await tx.reservationRoomStay.update({ where: { id: task.id }, data: {
      cleanedAt: now, cleanedByStaffId: staff.id, cleanedDeparture: task.departure, cleanedRoomId: task.roomId,
    } });
    return now;
  }, { isolationLevel: "Serializable" });
}
