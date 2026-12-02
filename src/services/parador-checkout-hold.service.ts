import { Prisma, type PrismaClient } from "@prisma/client";
import { checkPropertyAvailability } from "./availability.service.js";

export async function holdParadorRooms(db: PrismaClient,
  data: Prisma.DirectBookingPricingSnapshotUncheckedCreateInput, count: number, account: string) {
  return db.$transaction(async tx => {
    // Every checkout competes for the same physical category at this property.
    await tx.$queryRaw`SELECT id FROM "Property" WHERE id = ${data.propertyId} FOR UPDATE`;
    const result = await checkPropertyAvailability({ propertyId: data.propertyId,
      checkIn: new Date(data.checkIn), checkOut: new Date(data.checkOut), requestedDoubleRooms: count,
      categoryIds: Array.isArray(data.roomSelection) ? data.roomSelection.map(line =>
        line && typeof line === "object" && "categoryId" in line ? line.categoryId : null) : undefined }, tx);
    if (!result.available) return null;
    return tx.directBookingPricingSnapshot.create({ data: { ...data, heldRooms: count, holdAccountId: account } });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}

export async function expireParadorHold(db: PrismaClient, snapshotId: string, sessionId: string,
  propertyId: string, account: string) {
  const pending = await db.directBookingPricingSnapshot.findFirst({
    where: { id: snapshotId, propertyId, holdAccountId: account, heldRooms: { gt: 0 }, holdSessionId: null },
    select: { id: true },
  });
  if (pending) throw new Error("PARADOR_SESSION_BIND_PENDING");
  await db.directBookingPricingSnapshot.updateMany({
    where: { id: snapshotId, propertyId, holdSessionId: sessionId, holdAccountId: account, heldRooms: { gt: 0 } },
    data: { heldRooms: 0 },
  });
}

export async function consumeParadorHold<T>(db: PrismaClient, snapshotId: string, sessionId: string,
  propertyId: string, rooms: number, saveReservation: Prisma.PrismaPromise<T>) {
  const result = await db.$transaction([
    db.$queryRaw`SELECT id FROM "Property" WHERE id = ${propertyId} FOR UPDATE`,
    db.directBookingPricingSnapshot.update({
      where: { id: snapshotId, propertyId, heldRooms: rooms, holdSessionId: sessionId },
      data: { heldRooms: 0 },
    }),
    saveReservation,
  ]);
  return result[2];
}
