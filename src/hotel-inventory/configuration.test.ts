import assert from "node:assert/strict";
import test from "node:test";
import { describeHotelSetup, validateHotelConfiguration } from "./configuration.js";
import { buildHotelAvailabilityPreview, calculateHotelAvailability, hotelDateKeys, type HotelAvailabilityInput } from "./availability.js";
import type { HotelBooking, HotelConfiguration, HotelRoomBlock } from "./model.js";
import { ARRIVAL, DEPARTURE, IDS, bookedRoom, day, deepFreeze, hotelConfiguration, rejectsHotel, roomBlock } from "./fixtures.test-support.js";

test("hotel setup describes one establishment, two categories and four plans without multiplying units", () => {
  const config = deepFreeze(hotelConfiguration());
  validateHotelConfiguration(config);
  const plan = describeHotelSetup(config);
  assert.equal(plan.kind, "REVIEW_ONLY");
  assert.equal(plan.configurationVersion, 1);
  assert.deepEqual(plan.scope, config.scope);
  assert.deepEqual(plan.property, { title: config.title, property_type: "hotel", currency: "USD", timezone: "America/Puerto_Rico" });
  assert.equal(plan.roomTypes.length, 2);
  assert.equal(plan.roomTypes.find(category => category.categoryId === IDS.double)?.count_of_rooms, 6);
  assert.equal(plan.roomTypes.find(category => category.categoryId === IDS.suite)?.count_of_rooms, 2);
  assert.equal(plan.roomTypes.find(category => category.categoryId === IDS.double)?.roomIds.length, 6);
  assert.equal(plan.ratePlans.length, 4);
  assert.equal(plan.ratePlans.filter(rate => rate.categoryId === IDS.double).length, 2);
  assert.equal(plan.ratePlans.filter(rate => rate.categoryId === IDS.suite).length, 2);
  assert.ok(plan.ratePlans.every(rate => rate.sell_mode === "per_room" && rate.currency === "USD"));
});

test("unmapped configuration can be reviewed but cannot produce an externally addressed availability preview", () => {
  const config = hotelConfiguration({ channexMapping: undefined });
  validateHotelConfiguration(config);
  assert.equal(describeHotelSetup(config).roomTypes.length, 2);
  rejectsHotel(() => buildHotelAvailabilityPreview({ configuration: config, bookings: [], blocks: [],
    fromDate: ARRIVAL, toDate: DEPARTURE }), "HOTEL_MAPPING_INCOMPLETE");
});

test("configuration rejects invalid identity, capacity, occupancy, timezone and category references", () => {
  const config = hotelConfiguration();
  const variations: HotelConfiguration[] = [
    { ...config, scope: { ...config.scope, hotelId: "" } },
    { ...config, version: 0 },
    { ...config, currency: "US" },
    { ...config, timezone: "Unknown/Place" },
    { ...config, timezone: "+04:00" },
    { ...config, timezone: "+01:00" },
    { ...config, categories: [] },
    { ...config, categories: [...config.categories, config.categories[0]!] },
    { ...config, rooms: [...config.rooms, config.rooms[0]!] },
    { ...config, rooms: config.rooms.filter(room => room.categoryId !== IDS.suite) },
    { ...config, rooms: [{ ...config.rooms[0]!, categoryId: "another-category" }, ...config.rooms.slice(1)] },
    { ...config, ratePlans: [...config.ratePlans, config.ratePlans[0]!] },
    { ...config, ratePlans: [config.ratePlans[0]!, config.ratePlans[1]!,
      { ...config.ratePlans[2]!, title: "  DOBLE — FLEXIBLE  " }, config.ratePlans[3]!] },
    { ...config, ratePlans: [{ ...config.ratePlans[0]!, categoryId: "another-category" }, ...config.ratePlans.slice(1)] },
    { ...config, ratePlans: [{ ...config.ratePlans[0]!, occupancy: 3 }, ...config.ratePlans.slice(1)] },
  ];
  for (const variation of variations) rejectsHotel(() => validateHotelConfiguration(variation));
});

test("declared Channex mappings must be complete, unique and attached to the right hotel and category", () => {
  const config = hotelConfiguration(), mapping = config.channexMapping!;
  const foreignProperty = "10000000-0000-4000-8000-000000000099";
  const variations: HotelConfiguration[] = [
    { ...config, channexMapping: { ...mapping, propertyId: "not-a-uuid" } },
    { ...config, channexMapping: { ...mapping, roomTypes: mapping.roomTypes.slice(0, 1) } },
    { ...config, channexMapping: { ...mapping, ratePlans: mapping.ratePlans.slice(0, 3) } },
    { ...config, channexMapping: { ...mapping, roomTypes: [...mapping.roomTypes, mapping.roomTypes[0]!] } },
    { ...config, channexMapping: { ...mapping, roomTypes: [mapping.roomTypes[0]!, { ...mapping.roomTypes[1]!, roomTypeId: IDS.externalDouble }] } },
    { ...config, channexMapping: { ...mapping, roomTypes: [{ ...mapping.roomTypes[0]!, propertyId: foreignProperty }, mapping.roomTypes[1]!] } },
    { ...config, channexMapping: { ...mapping, ratePlans: [{ ...mapping.ratePlans[0]!, propertyId: foreignProperty }, ...mapping.ratePlans.slice(1)] } },
    { ...config, channexMapping: { ...mapping, ratePlans: [{ ...mapping.ratePlans[0]!, roomTypeId: IDS.externalSuite }, ...mapping.ratePlans.slice(1)] } },
    { ...config, channexMapping: { ...mapping, ratePlans: [mapping.ratePlans[0]!, { ...mapping.ratePlans[1]!, externalRatePlanId: mapping.ratePlans[0]!.externalRatePlanId }, ...mapping.ratePlans.slice(2)] } },
    { ...config, channexMapping: { ...mapping, ratePlans: [{ ...mapping.ratePlans[0]!, ratePlanId: "foreign-local-plan" }, ...mapping.ratePlans.slice(1)] } },
  ];
  for (const variation of variations) rejectsHotel(() => validateHotelConfiguration(variation));
});

test("hotel date keys use strict local calendar nights and exclude checkout", () => {
  assert.deepEqual(hotelDateKeys(ARRIVAL, DEPARTURE), ["2030-06-01", "2030-06-02"]);
  assert.deepEqual(hotelDateKeys("2032-02-28", "2032-03-01"), ["2032-02-28", "2032-02-29"]);
  assert.deepEqual(hotelDateKeys("2030-12-31", "2031-01-02"), ["2030-12-31", "2031-01-01"]);
  for (const [from, to] of [
    ["2030-02-29", "2030-03-02"], ["2030-13-01", "2031-01-01"],
    ["2030-06-1", DEPARTURE], [`${ARRIVAL}T15:00:00-04:00`, DEPARTURE],
    [ARRIVAL, ARRIVAL], [DEPARTURE, ARRIVAL], ["2030-01-01", "2033-01-01"],
  ]) rejectsHotel(() => hotelDateKeys(from!, to!));
});

test("availability covers every requested category and night and shares units across its rate plans", () => {
  const configuration = hotelConfiguration();
  const booking: HotelBooking = { id: "booking-shared-rates", scope: configuration.scope, version: 1,
    source: "DIRECT", status: "CONFIRMED", rooms: [
      bookedRoom("room-flex"), bookedRoom("room-nonref", { ratePlanId: IDS.doubleNonRefundable }),
    ] };
  const days = calculateHotelAvailability({ configuration, bookings: [booking], blocks: [], fromDate: ARRIVAL, toDate: "2030-06-05" });
  assert.equal(days.length, 8);
  assert.deepEqual(day(days, IDS.double), { categoryId: IDS.double, date: ARRIVAL, capacity: 6,
    blockedUnits: 0, reservedUnits: 2, sellableUnits: 4, overbookedUnits: 0 });
  assert.equal(day(days, IDS.double, "2030-06-02").sellableUnits, 4);
  assert.equal(day(days, IDS.double, DEPARTURE).sellableUnits, 6);
  for (const date of [ARRIVAL, "2030-06-02", DEPARTURE, "2030-06-04"]) {
    assert.equal(day(days, IDS.suite, date).capacity, 2);
    assert.equal(day(days, IDS.suite, date).sellableUnits, 2);
  }
  assert.ok(days.every(value => value.date !== "2030-06-05"));
});

test("overlapping blocks consume each physical room once per night; cleaning is not a sale block", () => {
  const configuration = hotelConfiguration();
  const blocks = [
    roomBlock("block-1", "physical-101"),
    roomBlock("block-2", "physical-101", { fromDate: "2030-06-02", toDate: "2030-06-04" }),
    roomBlock("block-3", "physical-102", { fromDate: "2030-06-02", toDate: DEPARTURE, reason: "OWNER_BLOCK" }),
  ];
  const input = { configuration, bookings: [], blocks, fromDate: ARRIVAL, toDate: "2030-06-05" };
  const days = calculateHotelAvailability(input);
  assert.deepEqual([ARRIVAL, "2030-06-02", DEPARTURE, "2030-06-04"].map(date => day(days, IDS.double, date).sellableUnits), [5, 4, 5, 6]);
  assert.deepEqual([ARRIVAL, "2030-06-02", DEPARTURE, "2030-06-04"].map(date => day(days, IDS.double, date).blockedUnits), [1, 2, 1, 0]);
  for (const block of [
    { ...blocks[0]!, reason: "CLEANING" } as unknown as HotelRoomBlock,
    { ...blocks[0]!, roomId: "room-in-another-hotel" },
    { ...blocks[0]!, scope: { ...configuration.scope, hotelId: "another-hotel" } },
  ]) rejectsHotel(() => calculateHotelAvailability({ ...input, blocks: [block] }));
});

test("availability preview keeps absolute multiunit counts and exact hotel/category IDs outside transport", () => {
  const configuration = hotelConfiguration();
  const preview = buildHotelAvailabilityPreview({ configuration, bookings: [], blocks: [roomBlock("repair", "physical-101")],
    fromDate: ARRIVAL, toDate: DEPARTURE });
  assert.equal(preview.kind, "HOTEL_PREVIEW_ONLY");
  assert.equal(preview.configurationVersion, 1);
  assert.deepEqual(preview.scope, configuration.scope);
  assert.equal(preview.timeZone, "America/Puerto_Rico");
  assert.equal(preview.payload.values.length, 4, "two categories times two nights, not four rate plans times two nights");
  assert.deepEqual(new Set(preview.payload.values.map(value => `${value.room_type_id}:${value.date}:${value.availability}`)), new Set([
    `${IDS.externalDouble}:2030-06-01:5`, `${IDS.externalDouble}:2030-06-02:5`,
    `${IDS.externalSuite}:2030-06-01:2`, `${IDS.externalSuite}:2030-06-02:2`,
  ]));
  assert.ok(preview.payload.values.every(value => value.property_id === IDS.externalProperty));
  assert.ok(preview.payload.values.every(value => !Object.hasOwn(value, "rate_plan_id")));
  assert.deepEqual(preview.overbookings, []);
});

test("preview derives its rows only from validated bookings, blocks and local date ranges", () => {
  const configuration = hotelConfiguration();
  const booking: HotelBooking = { id: "preview-booking", scope: configuration.scope, version: 1,
    source: "DIRECT", status: "CONFIRMED", rooms: [bookedRoom("preview-stay")] };
  const block = roomBlock("preview-block", "physical-101");
  const input: HotelAvailabilityInput = { configuration, bookings: [booking], blocks: [block],
    fromDate: ARRIVAL, toDate: DEPARTURE };
  const invalidInputs: HotelAvailabilityInput[] = [
    { ...input, fromDate: DEPARTURE },
    { ...input, fromDate: "2030-02-30" },
    { ...input, bookings: [booking, booking] },
    { ...input, bookings: [{ ...booking, rooms: [booking.rooms[0]!, booking.rooms[0]!] }] },
    { ...input, bookings: [{ ...booking, rooms: [{ ...booking.rooms[0]!, categoryId: "unknown-category" }] }] },
    { ...input, bookings: [{ ...booking, rooms: [{ ...booking.rooms[0]!, ratePlanId: IDS.suiteFlexible }] }] },
    { ...input, blocks: [block, block] },
    { ...input, blocks: [{ ...block, roomId: "unknown-room" }] },
    { ...input, blocks: [{ ...block, reason: "CLEANING" } as unknown as HotelRoomBlock] },
  ];
  for (const invalid of invalidInputs) rejectsHotel(() => buildHotelAvailabilityPreview(invalid));
});

test("matching category IDs and capacities cannot relabel another hotel's bookings or blocks", () => {
  const hotelA = hotelConfiguration(), mappingA = hotelA.channexMapping!;
  const bookingA: HotelBooking = { id: "booking-hotel-a", scope: hotelA.scope, version: 1,
    source: "DIRECT", status: "CONFIRMED", rooms: [bookedRoom("a-stay-1"), bookedRoom("a-stay-2")] };
  const blockA = roomBlock("block-hotel-a", "physical-101");
  const previewA = buildHotelAvailabilityPreview({ configuration: hotelA, bookings: [bookingA], blocks: [blockA],
    fromDate: ARRIVAL, toDate: DEPARTURE });
  assert.equal(previewA.payload.values.find(value => value.room_type_id === IDS.externalDouble)?.availability, 3);

  for (const scopeB of [
    { ...hotelA.scope, hotelId: "hotel-b" },
    { ...hotelA.scope, organizationId: "organization-b" },
  ]) {
    const propertyB = "10000000-0000-4000-8000-000000000002";
    const doubleB = "20000000-0000-4000-8000-000000000011";
    const suiteB = "20000000-0000-4000-8000-000000000012";
    const hotelB = hotelConfiguration({ scope: scopeB, channexMapping: {
      propertyId: propertyB,
      roomTypes: mappingA.roomTypes.map(mapping => ({ ...mapping, propertyId: propertyB,
        roomTypeId: mapping.categoryId === IDS.double ? doubleB : suiteB })),
      ratePlans: mappingA.ratePlans.map((mapping, index) => ({ ...mapping, propertyId: propertyB,
        roomTypeId: mapping.roomTypeId === IDS.externalDouble ? doubleB : suiteB,
        externalRatePlanId: `30000000-0000-4000-8000-00000000001${index + 1}` })),
    } });
    assert.deepEqual(hotelB.categories, hotelA.categories);
    assert.deepEqual(hotelB.rooms, hotelA.rooms, "same physical labels and local IDs cannot establish tenant ownership");
    const base: HotelAvailabilityInput = { configuration: hotelB, bookings: [], blocks: [],
      fromDate: ARRIVAL, toDate: DEPARTURE };
    rejectsHotel(() => buildHotelAvailabilityPreview({ ...base, bookings: [bookingA] }), "HOTEL_SCOPE_MISMATCH");
    rejectsHotel(() => buildHotelAvailabilityPreview({ ...base, blocks: [blockA] }), "HOTEL_SCOPE_MISMATCH");
    rejectsHotel(() => buildHotelAvailabilityPreview({ ...base, bookings: [bookingA], blocks: [blockA] }), "HOTEL_SCOPE_MISMATCH");

    const bookingB: HotelBooking = { ...bookingA, id: "booking-hotel-b", scope: scopeB,
      rooms: [bookedRoom("b-suite", { categoryId: IDS.suite, ratePlanId: IDS.suiteFlexible })] };
    const blockB: HotelRoomBlock = { ...blockA, id: "block-hotel-b", scope: scopeB, roomId: "physical-102" };
    const validB = buildHotelAvailabilityPreview({ ...base, bookings: [bookingB], blocks: [blockB] });
    assert.deepEqual(validB.scope, scopeB);
    assert.ok(validB.payload.values.every(value => value.property_id === propertyB));
    assert.deepEqual(new Set(validB.payload.values.map(value => `${value.room_type_id}:${value.date}:${value.availability}`)), new Set([
      `${doubleB}:2030-06-01:5`, `${doubleB}:2030-06-02:5`,
      `${suiteB}:2030-06-01:1`, `${suiteB}:2030-06-02:1`,
    ]));
    rejectsHotel(() => buildHotelAvailabilityPreview({ ...base, bookings: [bookingB], blocks: [blockA] }), "HOTEL_SCOPE_MISMATCH");
    rejectsHotel(() => buildHotelAvailabilityPreview({ ...base, bookings: [bookingA], blocks: [blockB] }), "HOTEL_SCOPE_MISMATCH");
  }
});
