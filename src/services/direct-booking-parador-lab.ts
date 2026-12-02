// The synthetic parador uses one double category and the property's rate per room.
export function isParadorLab(propertyId: string) {
  return process.env.NODE_ENV === "test" && !!propertyId &&
    propertyId === process.env.MULTIROOM_LAB_PROPERTY_ID &&
    process.env.STRIPE_SECRET_KEY?.trim().startsWith("sk_test_") === true;
}

export function paradorSelection(propertyId: string, count: unknown, guests: unknown) {
  if (!isParadorLab(propertyId)) return count === undefined ? [] : null;
  if ((count !== 1 && count !== 2) || typeof guests !== "number" ||
      !Number.isInteger(guests) || guests < count || guests > count * 2) return null;
  return Array.from({ length: count }, (_, index) => ({
    categoryId: "double", lineId: `double-${index + 1}`, occupants: index < guests - count ? 2 : 1,
  }));
}
