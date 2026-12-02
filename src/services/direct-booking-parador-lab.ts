import type { Prisma } from "@prisma/client";

export function roomBookingPilotIds(): string[] {
  if (process.env.RAILWAY_PROJECT_ID === "0aabf62e-9ec6-49ae-9eaa-72e865a11987" &&
      process.env.RAILWAY_ENVIRONMENT_ID === "bbc2c009-b4a8-4f8e-bf8c-3798396399b4" &&
      (process.env.STRIPE_SECRET_KEY === "disabled_multiroom_lab" ||
       process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_"))) {
    return ["multiroom-lab-parador", "cmx6c1adl0001n418ehy0gp5g"];
  }
  if (process.env.NODE_ENV === "test" && process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_") &&
      process.env.MULTIROOM_LAB_PROPERTY_ID) return [process.env.MULTIROOM_LAB_PROPERTY_ID];
  return [];
}

export function isParadorLab(propertyId: string) {
  return roomBookingPilotIds().includes(propertyId);
}

type DoubleInventory = { categoryId: string; capacity: number };

export async function doubleInventory(db: Pick<Prisma.TransactionClient, "propertyRoomCategory">, propertyId: string) {
  if (!isParadorLab(propertyId)) return null;
  const categories = await db.propertyRoomCategory.findMany({
    where: { propertyId }, select: { id: true, name: true, maxOccupants: true, _count: { select: { rooms: true } } },
  });
  const [category] = categories;
  if (categories.length !== 1 || category.maxOccupants !== 2 || !category._count.rooms) {
    throw new Error("DOUBLE_ROOM_INVENTORY_UNAVAILABLE");
  }
  return { categoryId: category.id, name: category.name, capacity: category._count.rooms };
}

export function paradorSelection(inventory: DoubleInventory | null, count: unknown, guests: unknown, distribution?: unknown, expectedAdults?: number) {
  if (!inventory) return count === undefined && distribution === undefined ? [] : null;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1 || count > inventory.capacity ||
      typeof guests !== "number" || !Number.isSafeInteger(guests) || guests < count || guests > count * 2) return null;
  if (distribution !== undefined) {
    if (!Array.isArray(distribution) || distribution.length !== count) return null;
    let adults = 0, total = 0;
    const lines = [];
    for (const room of distribution) {
      if (!room || !Number.isSafeInteger(room.adults) || !Number.isSafeInteger(room.children) ||
          room.adults < 0 || room.children < 0) return null;
      const occupants = room.adults + room.children;
      if (occupants < 1 || occupants > 2) return null;
      adults += room.adults;
      total += occupants;
      lines.push({ categoryId: inventory.categoryId, lineId: `double-${lines.length + 1}`, occupants,
        adults: Number(room.adults), children: Number(room.children) });
    }
    return adults >= 1 && total === guests && (expectedAdults === undefined || expectedAdults === adults) ? lines : null;
  }
  return Array.from({ length: count }, (_, index) => ({
    categoryId: inventory.categoryId, lineId: `double-${index + 1}`, occupants: index < guests - count ? 2 : 1,
  }));
}
