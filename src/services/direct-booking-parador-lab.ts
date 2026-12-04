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

type Category = { categoryId: string; capacity: number; maxOccupants: number; name: string };
type DoubleInventory = { categoryId: string; capacity: number; categories?: Category[] };

export async function doubleInventory(db: Pick<Prisma.TransactionClient, "propertyRoomCategory">, propertyId: string) {
  if (!isParadorLab(propertyId)) return null;
  const categories = await db.propertyRoomCategory.findMany({
    where: { propertyId }, orderBy: [{name:"asc"},{id:"asc"}], select: { listingPhotoUrl: true, listingDescription: true, id: true, name: true, nightlyRate: true, maxOccupants: true, _count: { select: { rooms: true } } },
  });
  const options = categories.filter(c => c._count.rooms > 0).map(c => ({
    photoUrl:c.listingPhotoUrl, description:c.listingDescription, categoryId: c.id, capacity: c._count.rooms, maxOccupants: c.maxOccupants, name: c.name, nightlyRate: c.nightlyRate?.toNumber() ?? null,
  }));
  if (!options.length) throw new Error("ROOM_INVENTORY_UNAVAILABLE");
  const primary = options.find(c => /^(double|doble)$/i.test(c.name)) ?? options[0];
  return { categoryId: primary.categoryId, name: primary.name, categories: options,
    capacity: options.reduce((sum, c) => sum + c.capacity, 0) };
}

export function paradorSelection(inventory: DoubleInventory | null, count: unknown, guests: unknown, distribution?: unknown, expectedAdults?: number) {
  if (!inventory) return count === undefined && distribution === undefined ? [] : null;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1 || count > inventory.capacity ||
      typeof guests !== "number" || !Number.isSafeInteger(guests) || guests < count) return null;
  if (distribution !== undefined) {
    if (!Array.isArray(distribution) || distribution.length !== count) return null;
    let adults = 0, total = 0;
    const lines = [];
    const requested = new Map<string, number>();
    for (const room of distribution) {
      if (!room || !Number.isSafeInteger(room.adults) || !Number.isSafeInteger(room.children) ||
          room.adults < 0 || room.children < 0) return null;
      const occupants = room.adults + room.children;
      const categoryId = room.categoryId ?? inventory.categoryId;
      const category = inventory.categories?.find(c => c.categoryId === categoryId);
      if ((!category && categoryId !== inventory.categoryId) || occupants < 1 || occupants > (category?.maxOccupants ?? 2)) return null;
      const quantity = (requested.get(categoryId) ?? 0) + 1;
      if (quantity > (category?.capacity ?? inventory.capacity)) return null;
      requested.set(categoryId, quantity);
      adults += room.adults;
      total += occupants;
      lines.push({ categoryId, lineId: `double-${lines.length + 1}`, occupants,
        adults: Number(room.adults), children: Number(room.children) });
    }
    return adults >= 1 && total === guests && (expectedAdults === undefined || expectedAdults === adults) ? lines : null;
  }
  const primary = inventory.categories?.find(c => c.categoryId === inventory.categoryId);
  if (guests > count * Math.min(2, primary?.maxOccupants ?? 2) || count > (primary?.capacity ?? inventory.capacity)) return null;
  return Array.from({ length: count }, (_, index) => ({
    categoryId: inventory.categoryId, lineId: `double-${index + 1}`, occupants: index < guests - count ? 2 : 1,
  }));
}
