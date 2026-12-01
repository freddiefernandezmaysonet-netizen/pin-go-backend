import {
  HotelInventoryError,
  type HotelBooking,
  type HotelConfiguration,
  type HotelRoomBlock,
  type HotelScope,
} from "./model.js";

const DAY_MS = 86_400_000;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function fail(code: string, field?: string): never {
  throw new HotelInventoryError(code, field ? { field } : {});
}

function requireId(value: unknown, code: string, field: string): asserts value is string {
  if (typeof value !== "string" || !ID.test(value)) fail(code, field);
}

function requireText(value: unknown, code: string, field: string): asserts value is string {
  if (typeof value !== "string" || value.length > 200 || !value.trim()) fail(code, field);
}

function requirePositiveInteger(value: unknown, code: string, field: string): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) fail(code, field);
}

function requireUuid(value: unknown, field: string): string {
  if (typeof value !== "string" || !UUID.test(value)) fail("HOTEL_MAPPING_INVALID", field);
  return value.toLowerCase();
}

function claimUnique(seen: Set<string>, value: string, field: string): void {
  if (seen.has(value)) fail("HOTEL_DUPLICATE_ID", field);
  seen.add(value);
}

function validateScope(scope: unknown, expected?: HotelScope): void {
  if (!object(scope)) fail("HOTEL_CONFIGURATION_INVALID", "scope");
  requireId(scope.organizationId, "HOTEL_CONFIGURATION_INVALID", "organizationId");
  requireId(scope.hotelId, "HOTEL_CONFIGURATION_INVALID", "hotelId");
  if (expected && (scope.organizationId !== expected.organizationId || scope.hotelId !== expected.hotelId)) {
    fail("HOTEL_SCOPE_MISMATCH");
  }
}

/** A date key is a hotel-local calendar night, not a UTC timestamp. */
export function assertHotelDate(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail("HOTEL_DATE_INVALID");
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== value) {
    fail("HOTEL_DATE_INVALID");
  }
}

/** UTC arithmetic is used only to enumerate already-local date keys, never to
 * infer hotel dates from guest or server timestamps. Departure is exclusive. */
export function hotelDateKeys(fromDate: string, toDate: string): string[] {
  assertHotelDate(fromDate);
  assertHotelDate(toDate);
  const start = Date.parse(`${fromDate}T00:00:00.000Z`);
  const end = Date.parse(`${toDate}T00:00:00.000Z`);
  const count = (end - start) / DAY_MS;
  if (!Number.isSafeInteger(count) || count < 1 || count > 730) fail("HOTEL_DATE_RANGE_INVALID");
  return Array.from({ length: count }, (_, offset) =>
    new Date(start + offset * DAY_MS).toISOString().slice(0, 10));
}

export function validateHotelConfiguration(configuration: HotelConfiguration): void {
  const code = "HOTEL_CONFIGURATION_INVALID";
  if (!object(configuration) || configuration.schemaVersion !== 1 || configuration.propertyType !== "hotel") fail(code);
  requirePositiveInteger(configuration.version, code, "version");
  validateScope(configuration.scope);
  requireText(configuration.title, code, "title");
  if (typeof configuration.currency !== "string" || !/^[A-Z]{3}$/.test(configuration.currency)) fail(code, "currency");
  if (typeof configuration.timezone !== "string" || !configuration.timezone.trim() ||
      configuration.timezone !== configuration.timezone.trim() || /^[+-]/.test(configuration.timezone)) fail(code, "timezone");
  try { new Intl.DateTimeFormat("en-US", { timeZone: configuration.timezone }).format(0); }
  catch { fail(code, "timezone"); }
  if (!Array.isArray(configuration.categories) || configuration.categories.length === 0 ||
      !Array.isArray(configuration.rooms) || !Array.isArray(configuration.ratePlans)) fail(code, "collections");

  const categories = new Map<string, number>();
  const categoryIds = new Set<string>();
  for (const category of configuration.categories) {
    if (!object(category)) fail(code, "category");
    requireId(category.id, code, "category.id");
    requireText(category.title, code, "category.title");
    requirePositiveInteger(category.maxOccupancy, code, "category.maxOccupancy");
    claimUnique(categoryIds, category.id, "category.id");
    categories.set(category.id, category.maxOccupancy);
  }

  const roomIds = new Set<string>();
  const roomLabels = new Set<string>();
  const roomCounts = new Map<string, number>();
  for (const room of configuration.rooms) {
    if (!object(room)) fail(code, "room");
    requireId(room.id, code, "room.id");
    requireId(room.categoryId, code, "room.categoryId");
    requireText(room.label, code, "room.label");
    claimUnique(roomIds, room.id, "room.id");
    claimUnique(roomLabels, room.label.trim().normalize("NFC").toLowerCase(), "room.label");
    if (!categories.has(room.categoryId)) fail(code, "room.categoryId");
    roomCounts.set(room.categoryId, (roomCounts.get(room.categoryId) ?? 0) + 1);
  }

  const plans = new Map<string, string>();
  const planIds = new Set<string>();
  const planTitles = new Set<string>();
  const planCounts = new Map<string, number>();
  for (const plan of configuration.ratePlans) {
    if (!object(plan)) fail(code, "ratePlan");
    requireId(plan.id, code, "ratePlan.id");
    requireId(plan.categoryId, code, "ratePlan.categoryId");
    requireText(plan.title, code, "ratePlan.title");
    requirePositiveInteger(plan.occupancy, code, "ratePlan.occupancy");
    claimUnique(planIds, plan.id, "ratePlan.id");
    // Channex rate-plan titles are unique within their Property, including
    // plans for different room categories. This is a configuration contract.
    claimUnique(planTitles, plan.title.trim().normalize("NFC").toLowerCase(), "ratePlan.title");
    const maximum = categories.get(plan.categoryId);
    if (maximum === undefined || plan.occupancy > maximum || plan.sellMode !== "per_room") fail(code, "ratePlan.categoryOrOccupancy");
    plans.set(plan.id, plan.categoryId);
    planCounts.set(plan.categoryId, (planCounts.get(plan.categoryId) ?? 0) + 1);
  }
  for (const categoryId of categoryIds) {
    if (!roomCounts.get(categoryId) || !planCounts.get(categoryId)) fail(code, "category.inventoryOrRatePlanMissing");
  }

  const mapping = configuration.channexMapping;
  if (mapping === undefined) return;
  if (!object(mapping) || !Array.isArray(mapping.roomTypes) || !Array.isArray(mapping.ratePlans)) fail("HOTEL_MAPPING_INVALID");
  const propertyId = requireUuid(mapping.propertyId, "mapping.propertyId");
  const mappedCategories = new Map<string, string>();
  const externalRooms = new Set<string>();
  for (const item of mapping.roomTypes) {
    if (!object(item)) fail("HOTEL_MAPPING_INVALID", "mapping.roomType");
    requireId(item.categoryId, "HOTEL_MAPPING_INVALID", "mapping.categoryId");
    if (!categories.has(item.categoryId)) fail("HOTEL_MAPPING_INVALID", "mapping.categoryId");
    if (requireUuid(item.propertyId, "mapping.roomType.propertyId") !== propertyId) fail("HOTEL_MAPPING_INVALID", "mapping.roomType.propertyId");
    const external = requireUuid(item.roomTypeId, "mapping.roomTypeId");
    if (mappedCategories.has(item.categoryId) || externalRooms.has(external)) fail("HOTEL_MAPPING_INVALID", "mapping.duplicateRoomType");
    mappedCategories.set(item.categoryId, external);
    externalRooms.add(external);
  }
  const mappedPlans = new Set<string>();
  const externalPlans = new Set<string>();
  for (const item of mapping.ratePlans) {
    if (!object(item)) fail("HOTEL_MAPPING_INVALID", "mapping.ratePlan");
    requireId(item.ratePlanId, "HOTEL_MAPPING_INVALID", "mapping.ratePlanId");
    if (!plans.has(item.ratePlanId)) fail("HOTEL_MAPPING_INVALID", "mapping.ratePlanId");
    if (requireUuid(item.propertyId, "mapping.ratePlan.propertyId") !== propertyId) fail("HOTEL_MAPPING_INVALID", "mapping.ratePlan.propertyId");
    const roomTypeId = requireUuid(item.roomTypeId, "mapping.ratePlan.roomTypeId");
    if (roomTypeId !== mappedCategories.get(plans.get(item.ratePlanId)!)) fail("HOTEL_MAPPING_INVALID", "mapping.ratePlan.categoryMismatch");
    const external = requireUuid(item.externalRatePlanId, "mapping.externalRatePlanId");
    if (mappedPlans.has(item.ratePlanId) || externalPlans.has(external)) fail("HOTEL_MAPPING_INVALID", "mapping.duplicateRatePlan");
    mappedPlans.add(item.ratePlanId);
    externalPlans.add(external);
  }
  if (mappedCategories.size !== categories.size || mappedPlans.size !== plans.size) fail("HOTEL_MAPPING_INCOMPLETE");
}

export function validateHotelBooking(configuration: HotelConfiguration, booking: HotelBooking): void {
  validateHotelConfiguration(configuration);
  const code = "HOTEL_BOOKING_INVALID";
  if (!object(booking)) fail(code);
  requireId(booking.id, code, "booking.id");
  validateScope(booking.scope, configuration.scope);
  requirePositiveInteger(booking.version, code, "booking.version");
  if (!["DIRECT", "OTA"].includes(booking.source) || !["CONFIRMED", "CANCELLED"].includes(booking.status) || !Array.isArray(booking.rooms)) fail(code);
  if ((booking.status === "CONFIRMED" && booking.rooms.length === 0) ||
      (booking.status === "CANCELLED" && booking.rooms.length !== 0)) fail(code, "booking.rooms");
  const categories = new Map(configuration.categories.map(category => [category.id, category]));
  const plans = new Map(configuration.ratePlans.map(plan => [plan.id, plan]));
  const stayIds = new Set<string>();
  for (const room of booking.rooms) {
    if (!object(room)) fail(code, "booking.room");
    requireId(room.id, code, "booking.room.id");
    claimUnique(stayIds, room.id, "booking.room.id");
    requireId(room.categoryId, code, "booking.room.categoryId");
    requireId(room.ratePlanId, code, "booking.room.ratePlanId");
    const category = categories.get(room.categoryId);
    const plan = plans.get(room.ratePlanId);
    if (!category || !plan || plan.categoryId !== category.id) fail(code, "booking.room.categoryOrPlan");
    requirePositiveInteger(room.occupants, code, "booking.room.occupants");
    if (room.occupants > category.maxOccupancy) fail(code, "booking.room.occupants");
    assertHotelDate(room.arrivalDate);
    assertHotelDate(room.departureDate);
    hotelDateKeys(room.arrivalDate, room.departureDate);
  }
}

export function validateHotelBookings(configuration: HotelConfiguration, bookings: readonly HotelBooking[]): void {
  validateHotelConfiguration(configuration);
  if (!Array.isArray(bookings)) fail("HOTEL_BOOKING_INVALID");
  const bookingIds = new Set<string>();
  const stayIds = new Set<string>();
  for (const booking of bookings) {
    validateHotelBooking(configuration, booking);
    claimUnique(bookingIds, booking.id, "booking.id");
    for (const room of booking.rooms) claimUnique(stayIds, room.id, "booking.room.id");
  }
}

export function validateHotelRoomBlocks(configuration: HotelConfiguration, blocks: readonly HotelRoomBlock[]): void {
  validateHotelConfiguration(configuration);
  if (!Array.isArray(blocks)) fail("HOTEL_BLOCK_INVALID");
  const rooms = new Set(configuration.rooms.map(room => room.id));
  const blockIds = new Set<string>();
  for (const block of blocks) {
    if (!object(block)) fail("HOTEL_BLOCK_INVALID");
    requireId(block.id, "HOTEL_BLOCK_INVALID", "block.id");
    claimUnique(blockIds, block.id, "block.id");
    validateScope(block.scope, configuration.scope);
    requireId(block.roomId, "HOTEL_BLOCK_INVALID", "block.roomId");
    if (!rooms.has(block.roomId) || typeof block.reason !== "string" || !["OUT_OF_SERVICE", "OWNER_BLOCK"].includes(block.reason)) fail("HOTEL_BLOCK_INVALID");
    assertHotelDate(block.fromDate);
    assertHotelDate(block.toDate);
    hotelDateKeys(block.fromDate, block.toDate);
  }
}

/** A review description, not complete Channex POST bodies or a provisioning action. */
export function describeHotelSetup(configuration: HotelConfiguration) {
  validateHotelConfiguration(configuration);
  return {
    kind: "REVIEW_ONLY" as const,
    configurationVersion: configuration.version,
    scope: { ...configuration.scope },
    property: { title: configuration.title, property_type: configuration.propertyType,
      currency: configuration.currency, timezone: configuration.timezone },
    roomTypes: [...configuration.categories].sort((a, b) => a.id.localeCompare(b.id)).map(category => ({
      categoryId: category.id,
      title: category.title,
      count_of_rooms: configuration.rooms.filter(room => room.categoryId === category.id).length,
      maxOccupancy: category.maxOccupancy,
      roomIds: configuration.rooms.filter(room => room.categoryId === category.id).map(room => room.id).sort(),
    })),
    ratePlans: [...configuration.ratePlans].sort((a, b) => a.id.localeCompare(b.id)).map(plan => ({
      ratePlanId: plan.id, categoryId: plan.categoryId, title: plan.title,
      sell_mode: plan.sellMode, occupancy: plan.occupancy, currency: configuration.currency,
    })),
  };
}
