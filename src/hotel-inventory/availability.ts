import {
  hotelDateKeys,
  validateHotelBookings,
  validateHotelConfiguration,
  validateHotelRoomBlocks,
} from "./configuration.js";
import {
  HotelInventoryError,
  type HotelBooking,
  type HotelConfiguration,
  type HotelInventoryDay,
  type HotelRoomBlock,
} from "./model.js";

export { hotelDateKeys } from "./configuration.js";

export type HotelAvailabilityInput = Readonly<{
  configuration: HotelConfiguration;
  bookings: readonly HotelBooking[];
  blocks: readonly HotelRoomBlock[];
  fromDate: string;
  toDate: string;
}>;

export function calculateHotelAvailability(input: HotelAvailabilityInput): HotelInventoryDay[] {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new HotelInventoryError("HOTEL_INVENTORY_INVALID");
  const { configuration, bookings, blocks } = input;
  validateHotelConfiguration(configuration);
  validateHotelBookings(configuration, bookings);
  validateHotelRoomBlocks(configuration, blocks);
  const dates = hotelDateKeys(input.fromDate, input.toDate);
  const categories = [...configuration.categories].sort((a, b) => a.id.localeCompare(b.id));
  const roomCategory = new Map(configuration.rooms.map(room => [room.id, room.categoryId]));
  const capacities = new Map(categories.map(category => [category.id,
    configuration.rooms.filter(room => room.categoryId === category.id).length]));
  const result: HotelInventoryDay[] = [];

  for (const date of dates) {
    const unavailableRooms = new Set(blocks.filter(block => block.fromDate <= date && date < block.toDate).map(block => block.roomId));
    const bookedByCategory = new Map<string, number>();
    for (const booking of bookings) {
      if (booking.status !== "CONFIRMED") continue;
      for (const stay of booking.rooms) {
        if (stay.arrivalDate <= date && date < stay.departureDate) {
          bookedByCategory.set(stay.categoryId, (bookedByCategory.get(stay.categoryId) ?? 0) + 1);
        }
      }
    }
    for (const category of categories) {
      const capacity = capacities.get(category.id)!;
      const blockedUnits = [...unavailableRooms].filter(roomId => roomCategory.get(roomId) === category.id).length;
      const reservedUnits = bookedByCategory.get(category.id) ?? 0;
      const remaining = capacity - blockedUnits - reservedUnits;
      result.push({ categoryId: category.id, date, capacity, blockedUnits, reservedUnits,
        sellableUnits: Math.max(0, remaining), overbookedUnits: Math.max(0, -remaining) });
    }
  }
  return result;
}

/** Compute from the complete scoped input so days from another hotel cannot be
 * relabelled with this hotel's mapping. This remains disconnected from the
 * certified sender; declared parent bindings do not imply remote verification. */
export function buildHotelAvailabilityPreview(input: HotelAvailabilityInput) {
  const days = calculateHotelAvailability(input);
  const { configuration } = input;
  if (!configuration.channexMapping) throw new HotelInventoryError("HOTEL_MAPPING_INCOMPLETE");
  const mapping = configuration.channexMapping;
  const roomTypes = new Map(mapping.roomTypes.map(item => [item.categoryId, item.roomTypeId.toLowerCase()]));
  const ordered = [...days].sort((a, b) => a.date.localeCompare(b.date) || a.categoryId.localeCompare(b.categoryId));
  return {
    kind: "HOTEL_PREVIEW_ONLY" as const,
    configurationVersion: configuration.version,
    scope: { ...configuration.scope },
    timeZone: configuration.timezone,
    payload: { values: ordered.map(day => ({ property_id: mapping.propertyId.toLowerCase(),
      room_type_id: roomTypes.get(day.categoryId)!, date: day.date, availability: day.sellableUnits })) },
    overbookings: ordered.filter(day => day.overbookedUnits > 0).map(day => ({
      categoryId: day.categoryId, date: day.date, overbookedUnits: day.overbookedUnits,
    })),
  };
}
