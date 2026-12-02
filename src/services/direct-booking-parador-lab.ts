// The synthetic parador uses one double category and the property's rate per room.
export function isParadorLab(propertyId: string) {
  if (process.env.RAILWAY_PROJECT_ID === "0aabf62e-9ec6-49ae-9eaa-72e865a11987" &&
      process.env.RAILWAY_ENVIRONMENT_ID === "bbc2c009-b4a8-4f8e-bf8c-3798396399b4") {
    return propertyId === "multiroom-lab-parador" &&
      (process.env.STRIPE_SECRET_KEY === "disabled_multiroom_lab" ||
       process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_") === true);
  }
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
