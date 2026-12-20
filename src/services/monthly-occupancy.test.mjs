// Run with node --test src/services/monthly-occupancy.test.mjs (Node 22.18+).
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";


process.env.OCCUPANCY_RATE_PROPERTY_IDS = "test";
const date = day => new Date(day + "T00:00:00Z");
const stay = (start, end, id = "r", status = "ACTIVE") =>
  ({ checkIn: date(start), checkOut: date(end), id, status });
let reservations, property;
const db = {
  property: { findUnique: async () => property },
  reservation: { findMany: async ({ where }) => {
    assert.equal(where.propertyId, "test");
    assert.equal(where.status, "ACTIVE");
    return reservations.filter(r => r.status === where.status && r.id !== where.id?.not &&
      r.checkIn < where.checkIn.lt && r.checkOut > where.checkOut.gt);
  } },
  propertyBlockedDate: { findMany: async () => [] },
};

// Load the pricing service with isolated dependencies and no database connection.
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === "@prisma/client") return { shortCircuit: true,
      url: "data:text/javascript,export class PrismaClient { constructor(){return globalThis.__pricingDB} }" };
    if (name === "../apms/revenue-audit.mapper") return { shortCircuit: true,
      url: "data:text/javascript,export function createRevenueAuditEntry(x){return x}" };
    return next(name, context);
  },
});
globalThis.__pricingDB = db;
const { calculateDirectBookingPricing } = await import("./direct-booking-pricing.service.ts");
hooks.deregister();
delete globalThis.__pricingDB;

async function price(start, end, options = {}) {
  const result = await calculateDirectBookingPricing({
    propertyId: "test", checkIn: date(start), checkOut: date(end), ...options,
  });
  return result.nightlyRates;
}
function setup(t, now) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(now) });
  property = {
    timezone: "America/Puerto_Rico", baseNightlyRate: 159, dynamicPricingEnabled: true,
    occupancyPricingEnabled: true, occupancyLookaheadDays: 30,
    occupancyLowThresholdPercent: 20, occupancyLowAdjustmentPercent: -10,
    occupancyHighThresholdPercent: 80, occupancyHighAdjustmentPercent: 20,
    seasonalPricingEnabled: true, seasons: [{ name: "Winter Peak", startMonth: 12,
      startDay: 15, endMonth: 4, endDay: 7, adjustmentPercent: 15 }],
    nightlyRates: [], amenities: [], taxes: [], holidayPricings: [],
  };
  reservations = [stay("2027-02-01", "2027-02-12"), stay("2027-02-24", "2027-02-27", "b")];
}

for (const [now, inWindow] of [["2026-12-20T01:42Z", false], ["2027-02-01T12:00Z", true]]) {
  test("Feb 16 uses 14/28 nights, same rate across ranges on " + now, async t => {
    setup(t, now);
    const [night] = await price("2027-02-16", "2027-02-17");
    const month = await price("2027-02-01", "2027-03-01", { includeOccupancyDetails: true });
    assert.equal(night.rate, 183);
    assert.equal(month[15].rate, night.rate);
    assert.equal(night.pricingBreakdown[0].metadata.occupancy, undefined);
    assert.deepEqual(month[15].pricingBreakdown[0].metadata.occupancy,
      { month: "2027-02", booked: 14, days: 28, percent: 50, low: 20, high: 80, windowDays: 30, inWindow });
  });
}
test("local today through day 29 only, including the UTC date change", async t => {
  setup(t, "2027-01-02T01:00Z");
  reservations = [];
  const rates = await price("2026-12-31", "2027-02-01");
  assert.deepEqual([0, 1, 30, 31].map(i => rates[i].rate), [183, 165, 165, 183]);
  property.nightlyRates = [{ date: date("2027-01-01"), rate: 190 }];
  assert.equal((await price("2027-01-01", "2027-01-02"))[0].rate, 190);
});
test("each night uses its own month, unique active nights and checkout excluded", async t => {
  setup(t, "2027-01-30T12:00Z");
  reservations = [stay("2026-12-25", "2027-01-26"), stay("2027-02-04", "2027-02-08"),
    stay("2027-02-04", "2027-02-08"), stay("2027-02-09", "2027-02-25", "c", "CANCELLED")];
  const rates = await price("2027-01-31", "2027-02-02");
  assert.deepEqual(rates.map(r => r.rate), [219, 165]);
});
test("inclusive thresholds, excluded reservation and disabled rule", async t => {
  setup(t, "2027-04-01T12:00Z");
  for (const [end, expected] of [[7, 143], [8, 159], [24, 159], [25, 191]]) {
    reservations = [stay("2027-04-01", "2027-04-" + String(end).padStart(2, "0"))];
    assert.equal((await price("2027-04-26", "2027-04-27"))[0].rate, expected);
  }
  assert.equal((await price("2027-04-26", "2027-04-27", { excludeReservationId: "r" }))[0].rate, 143);
  property.occupancyPricingEnabled = false;
  assert.equal((await price("2027-04-26", "2027-04-27"))[0].rate, 159);
});

test("empty February outside window stays at seasonal rate even for long calendar queries", async t => {
  setup(t, "2026-12-20T01:42Z");
  reservations = [];
  for (const includeOccupancyDetails of [true, false]) {
    const rates = await price("2026-12-19", "2027-03-01", { includeOccupancyDetails });
    assert.equal(rates.find(r => r.date === "2027-02-16").rate, 183);
  }
});
test("leap February uses 29 nights and calendar rounding", async t => {
  setup(t, "2028-02-01T14:00Z");
  reservations = [stay("2028-02-01", "2028-02-07")];
  const [night] = await price("2028-02-29", "2028-03-01", { includeOccupancyDetails: true });
  const occupancy = night.pricingBreakdown[0].metadata.occupancy;
  assert.equal(occupancy.days, 29);
  assert.equal(occupancy.percent, 21);
  assert.equal(night.rate, 183);
});

test("one local night only, even after UTC midnight and with explicit civil dates", async t => {
  setup(t, "2027-02-16T02:00Z");
  Object.assign(property, { seasonalPricingEnabled: false, baseNightlyRate: 100,
    occupancyPricingEnabled: false, leadTimePricingEnabled: true,
    leadTimeLastMinuteDays: 1, leadTimeLastMinutePercent: -10 });
  const nights = await price("2027-02-15", "2027-02-17");
  assert.deepEqual(nights.map(n => n.rate), [90, 100]);
  const local = await price("2027-02-16", "2027-02-18", {
    stayDateKeys: { checkIn: "2027-02-15", checkOut: "2027-02-17" },
  });
  assert.deepEqual(local.map(n => [n.date, n.rate]), [["2027-02-15", 90], ["2027-02-16", 100]]);
});

test("pilot retains deployed occupancy for a non-enrolled property", async t => {
  setup(t, "2026-12-20T01:42Z");
  const original = db.reservation.findMany;
  t.after(() => { db.reservation.findMany = original; });
  db.reservation.findMany = async ({where}) => { assert.equal(where.propertyId, "other"); return []; };
  const [other] = await price("2027-02-16", "2027-02-17", { propertyId: "other" });
  assert.equal(other.rate, 165);
  assert.equal(other.pricingBreakdown[0].metadata.monthlyOccupancy, undefined);
  db.reservation.findMany = original;
  const [pilot] = await price("2027-02-16", "2027-02-17");
  assert.equal(pilot.rate, 183);
  assert.equal(pilot.pricingBreakdown[0].metadata.monthlyOccupancy, true);
});
