import assert from "node:assert/strict";
import test from "node:test";

import type { ChannexAriCoalescingPlan } from "../pms/outbound/channex-ari-coalescing.policy";
import type { ChannexAriDeliveryMapping } from "../pms/outbound/channex-ari-delivery.service";
import { readChannexAriSnapshot } from "../pms/outbound/channex-ari-snapshot.service";
import { calculateDirectBookingPricingWithDependencies } from "./direct-booking-pricing.service";

const SNAPSHOT_AT = new Date("2026-07-29T12:00:00.000Z");

function plan(
  overrides: Partial<ChannexAriCoalescingPlan> = {}
): ChannexAriCoalescingPlan {
  return {
    organizationId: "org-1",
    propertyId: "property-1",
    provider: "CHANNEX",
    messageKind: "AVAILABILITY",
    syncMode: "INCREMENTAL",
    scope: "EXACT_DATES",
    dateFrom: "2026-08-01",
    dateToExclusive: "2026-08-04",
    dateKeys: ["2026-08-01", "2026-08-03"],
    correlationId: "correlation-1",
    correlationIds: ["correlation-1"],
    mergedEventIds: ["event-1"],
    snapshotAt: SNAPSHOT_AT,
    ...overrides,
  };
}

function mapping(
  overrides: Partial<ChannexAriDeliveryMapping> = {}
): ChannexAriDeliveryMapping {
  return {
    connectionId: "connection-1",
    listingId: "listing-1",
    connectionProvider: "CHANNEX",
    connectionOrganizationId: "org-1",
    propertyOrganizationId: "org-1",
    propertyId: "property-1",
    externalRoomTypeId: "room-type-1",
    channexPropertyId: "channex-property-1",
    channexRatePlanId: "rate-plan-1",
    ...overrides,
  };
}

function property(overrides: Record<string, unknown> = {}) {
  return {
    id: "property-1",
    organizationId: "org-1",
    status: "ACTIVE",
    distributionEnabled: true,
    distributionStatus: "ACTIVE",
    timezone: "America/Puerto_Rico",
    minimumNights: 2,
    maximumNights: 14,
    ...overrides,
  };
}

function createDb(input: {
  property?: any;
  reservations?: any[];
  blockedDates?: any[];
  nightlyRestrictions?: any[];
} = {}) {
  const calls: Array<{ model: string; args: any }> = [];

  return {
    db: {
      property: {
        findFirst: async (args: any) => {
          calls.push({ model: "property", args });
          return input.property === undefined ? property() : input.property;
        },
      },
      reservation: {
        findMany: async (args: any) => {
          calls.push({ model: "reservation", args });
          return input.reservations ?? [];
        },
      },
      propertyBlockedDate: {
        findMany: async (args: any) => {
          calls.push({ model: "blockedDate", args });
          return input.blockedDates ?? [];
        },
      },
      propertyNightlyRestriction: {
        findMany: async (args: any) => {
          calls.push({ model: "nightlyRestriction", args });
          return input.nightlyRestrictions ?? [];
        },
      },
    } as any,
    calls,
  };
}

test("preserves the local last-minute window in both the direct quote and Channex rates", async () => {
  const mock = createDb();
  const selectedPlan = plan({
    messageKind: "RATES_RESTRICTIONS",
    dateFrom: "2026-12-06",
    dateToExclusive: "2026-12-09",
    dateKeys: ["2026-12-06", "2026-12-07", "2026-12-08"],
  });
  const input = {
    propertyId: "property-1",
    checkIn: new Date("2026-12-06T00:00:00Z"),
    checkOut: new Date("2026-12-09T00:00:00Z"),
  };
  const cases = [
    { now: "2026-12-07T00:30:00Z", window: 0, rates: [100, 100, 100] },
    { now: "2026-12-07T00:30:00Z", window: 1, rates: [90, 100, 100] },
    { now: "2026-12-07T00:30:00Z", window: 2, rates: [90, 90, 100] },
    { now: "2026-12-07T04:00:00Z", window: 1, rates: [100, 90, 100] },
  ];
  for (const example of cases) {
    const db = {
      property: {
        findUnique: async ({ select }: { select: Record<string, unknown> }) => {
          assert.equal(select.timezone, true);
          return {
            ...property(), baseNightlyRate: 100, dynamicPricingEnabled: true,
            leadTimePricingEnabled: true, leadTimeLastMinuteDays: example.window,
            leadTimeLastMinutePercent: -10, cleaningFee: 35,
            nightlyRates: [], seasons: [], holidayPricings: [], amenities: [], taxes: [],
          };
        },
      },
      reservation: { findMany: async () => [] },
      propertyBlockedDate: { findMany: async () => [] },
    } as unknown as NonNullable<Parameters<typeof calculateDirectBookingPricingWithDependencies>[1]>["db"];
    const quote = (value: Parameters<typeof calculateDirectBookingPricingWithDependencies>[0]) =>
      calculateDirectBookingPricingWithDependencies(value, { db, now: () => new Date(example.now) });
    // Dec. 6 at 21:00 Puerto Rico is already Dec. 7 in UTC.
    const pricing = await quote({
      ...input,
      checkIn: new Date("2026-12-07T01:00:00Z"),
      checkOut: new Date("2026-12-09T15:00:00Z"),
      stayDateKeys: { checkIn: "2026-12-06", checkOut: "2026-12-09" },
    });
    assert.equal(pricing.nights, 3);
    assert.deepEqual(pricing.nightlyRates.map(({ date }) => date), selectedPlan.dateKeys);
    assert.deepEqual(pricing.nightlyRates.map(({ rate }) => rate), example.rates);
    assert.deepEqual(
      pricing.nightlyRates.map(({ appliedRules }) => appliedRules.includes("LEAD_TIME_RULE")),
      example.rates.map((rate) => rate === 90),
    );
    assert.equal(pricing.cleaningFee, 35);

    const snapshot = await readChannexAriSnapshot(mock.db, {
      plan: selectedPlan, mapping: mapping(), calculatePricing: quote,
    });
    assert.equal(snapshot.messageKind, "RATES_RESTRICTIONS");
    assert.deepEqual(snapshot.data.payload.values.flatMap((row) =>
      row.date !== undefined ? [[row.date, row.rate]] :
        selectedPlan.dateKeys.filter((key) => key >= row.date_from && key <= row.date_to)
          .map((key) => [key, row.rate]),
    ), [
      ["2026-12-06", example.rates[0] * 100],
      ["2026-12-07", example.rates[1] * 100],
      ["2026-12-08", example.rates[2] * 100],
    ]);
    for (const row of snapshot.data.payload.values) {
      assert.equal(row.min_stay_arrival, 2);
      assert.equal(row.min_stay_through, 2);
      assert.equal(row.max_stay, 14);
    }
  }
});
