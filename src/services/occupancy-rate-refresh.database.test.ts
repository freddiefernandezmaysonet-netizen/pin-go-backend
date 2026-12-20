// Run only against an isolated, migrated local database with no dispatcher.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { refreshOccupancyRates, occupancyRefreshIds } from "./occupancy-rate-refresh.service";

import { buildChannexAriCoalescingPlan } from "../pms/outbound/channex-ari-coalescing.policy";
import { resolveChannexAriMapping } from "../pms/outbound/channex-ari-mapping.service";
import { readChannexAriSnapshot } from "../pms/outbound/channex-ari-snapshot.service";
import { calculateDirectBookingPricingWithDependencies } from "./direct-booking-pricing.service";

const url = process.env.OCCUPANCY_TEST_DATABASE_URL;
test("rate-only requests follow occupancy changes and local rollover", { skip: !url }, async t => {
  assert.ok(url);
  const target = new URL(url);
  assert.equal(target.hostname, "127.0.0.1");
  assert.equal(target.pathname, "/occupancy_test");
  assert.equal(target.search, "");
  const db = new PrismaClient({ datasourceUrl: url });
  const organizationId = randomUUID(), propertyId = randomUUID();
  process.env.OCCUPANCY_RATE_PROPERTY_IDS = propertyId;
  const date = (key: string) => new Date(key + "T00:00:00Z");
  const now = new Date("2027-02-01T12:00:00Z");
  const refresh = (at = now) => refreshOccupancyRates(db, propertyId, at);
  const events = () => db.distributionOutboxEvent.findMany({ where: { propertyId } });
  const saved = async () => (await db.occupancyRateWindow.findUniqueOrThrow({
    where: { propertyId },
  })).rates as Record<string, number>;
  t.after(async () => {
    try {
      await db.distributionOutboxEvent.deleteMany({ where: { propertyId } });
      await db.occupancyRateWindow.deleteMany({ where: { propertyId } });
      await db.reservation.deleteMany({ where: { propertyId } });
      await db.propertyNightlyRate.deleteMany({ where: { propertyId } });
      await db.pmsListing.deleteMany({ where: { propertyId } });
      await db.pmsConnection.deleteMany({ where: { organizationId } });
      await db.property.deleteMany({ where: { id: propertyId } });
      await db.organization.deleteMany({ where: { id: organizationId } });
    } finally { await db.$disconnect(); }
  });
  await db.organization.create({ data: { id: organizationId, name: "Test" } });
  await db.property.create({ data: {
    id: propertyId, organizationId, name: "Test", timezone: "America/Puerto_Rico",
    distributionEnabled: true, distributionStatus: "ACTIVE", baseNightlyRate: 100,
    dynamicPricingEnabled: true, occupancyPricingEnabled: true, occupancyLookaheadDays: 30,
    occupancyLowThresholdPercent: 20, occupancyLowAdjustmentPercent: -10,
    occupancyHighThresholdPercent: 80, occupancyHighAdjustmentPercent: 20,
  } });
  assert.ok((await occupancyRefreshIds(db)).includes(propertyId));
  await assert.rejects(refresh(), /CONNECTION_NOT_FOUND/);
  assert.equal((await events()).length, 0);
  const connection = await db.pmsConnection.create({ data: { organizationId, provider: "CHANNEX" } });
  await db.pmsListing.create({ data: {
    connectionId: connection.id, propertyId, externalListingId: "test-room",
    metadata: { provider: "CHANNEX", channexPropertyId: "test-property", channexRatePlanId: "test-rate" },
  } });
  await db.propertyNightlyRate.create({ data: { propertyId, date: date("2027-02-16"), rate: 190 } });
  await Promise.all([refresh(), refresh()]);
  const initial = await events();
  assert.equal(initial.length, 1);
  assert.equal(initial[0]?.dateKeys.length, 29);
  assert.equal(initial[0]?.dateKeys.includes("2027-02-16"), false);
  assert.equal(await refresh(), "unchanged");
  const reservation = await db.reservation.create({ data: {
    propertyId, guestName: "Test", checkIn: date("2027-02-02"), checkOut: date("2027-02-12"),
  } });
  assert.equal(await refresh(), "queued");
  assert.equal((await saved())["2027-02-15"], 100);
  assert.equal((await events()).find(e => e.dateKeys.length === 27)?.dateKeys.every(k => k.startsWith("2027-02")), true);
  const delta = (await events()).find(e => e.dateKeys.length === 27);
  assert.ok(delta);
  const plan = buildChannexAriCoalescingPlan({
    events: [{ ...delta, changedFields: ["rate"] }], snapshotAt: new Date(+delta.availableAt + 1000),
  });
  const mapping = await resolveChannexAriMapping(db, { propertyId, organizationId });
  const snapshot = await readChannexAriSnapshot(db, {
    plan, mapping,
    calculatePricing: input => calculateDirectBookingPricingWithDependencies(input, { db, now: () => now }),
  });
  assert.equal(snapshot.messageKind, "RATES_RESTRICTIONS");
  const values = snapshot.data.payload.values;
  assert.ok(values.length > 0);
  for (const value of values) {
    assert.equal(value.rate, 10000);
    assert.ok(Object.keys(value).every(k => ["date", "date_from", "date_to", "rate", "rate_plan_id", "property_id"].includes(k)));
  }
  await db.reservation.update({ where: { id: reservation.id }, data: {
    checkIn: date("2027-03-05"), checkOut: date("2027-03-30"),
  } });
  assert.equal(await refresh(), "queued");
  assert.equal((await saved())["2027-02-15"], 90);
  assert.equal((await saved())["2027-03-01"], 120);
  await db.reservation.update({ where: { id: reservation.id }, data: { status: "CANCELLED" } });
  assert.equal(await refresh(), "queued");
  assert.equal((await saved())["2027-03-01"], 90);
  assert.equal(await refresh(new Date("2027-02-02T03:59Z")), "unchanged");
  assert.equal(await refresh(new Date("2027-02-02T04:00Z")), "queued");
  const all = await events();
  assert.equal(all.length, 5);
  assert.ok(all.some(e => e.dateKeys.length === 1 && e.dateKeys[0] === "2027-03-03"));
  for (const e of all) {
    assert.equal(e.messageKind, "RATES_RESTRICTIONS");
    assert.equal(e.syncMode, "INCREMENTAL");
    assert.deepEqual(e.changedFields, ["rate"]);
    assert.ok(!e.dateKeys.includes("2027-02-16"));
  }
  await db.property.update({ where: { id: propertyId }, data: { occupancyPricingEnabled: false } });
  assert.ok((await occupancyRefreshIds(db)).includes(propertyId));
  assert.equal(await refresh(), "disabled");
  assert.ok(!(await occupancyRefreshIds(db)).includes(propertyId));
  await db.property.update({ where: { id: propertyId }, data: { occupancyPricingEnabled: true, distributionEnabled: false } });
  assert.ok(!(await occupancyRefreshIds(db)).includes(propertyId));
  assert.equal((await events()).length, 5);
});
