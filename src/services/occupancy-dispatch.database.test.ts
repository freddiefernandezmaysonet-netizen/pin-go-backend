// Run only against an isolated, migrated local database with no dispatcher.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { refreshOccupancyRates } from "./occupancy-rate-refresh.service";

import { materializeNextChannexAriOutboxBatch } from "../pms/outbound/channex-ari-outbox-materializer.service";
import { runChannexAriDispatchCycle } from "../pms/outbound/channex-ari-dispatch-cycle.service";
import { readChannexAriSnapshot } from "../pms/outbound/channex-ari-snapshot.service";
import { calculateDirectBookingPricingWithDependencies } from "./direct-booking-pricing.service";

import { inspectOccupancyRate } from "../scripts/occupancy-rate-evidence";

const url = process.env.OCCUPANCY_TEST_DATABASE_URL;
test("isolated rate delivery: 429, retry, task evidence and no duplicate", { skip: !url }, async t => {
  assert.ok(url);
  assert.equal(process.env.NODE_ENV, "test");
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
  t.after(async () => {
    try {
      await db.distributionOutboxEvent.deleteMany({ where: { propertyId } });
      await db.channexAriDelivery.deleteMany({ where: { propertyId } });
      await db.channexAriPropertyState.deleteMany({ where: { propertyId } });
      await db.propertySeason.deleteMany({ where: { propertyId } });
      await db.occupancyRateWindow.deleteMany({ where: { propertyId } });
      await db.reservation.deleteMany({ where: { propertyId } });
      await db.propertyNightlyRate.deleteMany({ where: { propertyId } });
      await db.pmsListing.deleteMany({ where: { propertyId } });
      await db.pmsConnection.deleteMany({ where: { organizationId } });
      await db.apmsAuditEntry.deleteMany({ where: { propertyId } });
      await db.otaChannelConnection.deleteMany({ where: { propertyId } });
      await db.distributionProperty.deleteMany({ where: { propertyId } });
      await db.property.deleteMany({ where: { id: propertyId } });
      await db.organization.deleteMany({ where: { id: organizationId } });
    } finally { await db.$disconnect(); }
  });
  assert.equal(await db.distributionOutboxEvent.count(), 0);
  assert.equal(await db.channexAriDelivery.count(), 0);
  await db.organization.create({ data: { id: organizationId, name: "Test" } });
  await db.property.create({ data: {
    id: propertyId, organizationId, name: "Test", timezone: "America/Puerto_Rico",
    distributionEnabled: true, distributionStatus: "ACTIVE", baseNightlyRate: 159, seasonalPricingEnabled: true,
    dynamicPricingEnabled: true, occupancyPricingEnabled: true, occupancyLookaheadDays: 30,
    occupancyLowThresholdPercent: 20, occupancyLowAdjustmentPercent: -10,
    occupancyHighThresholdPercent: 80, occupancyHighAdjustmentPercent: 20,
  } });
  assert.equal(await refresh(), "no_channel");
  assert.equal((await events()).length, 0);
  const connection = await db.pmsConnection.create({ data: { organizationId, provider: "CHANNEX",
    metadata: { connectionType: "WHITE_LABEL_GLOBAL", managedBy: "PinGo" } } });
  await db.pmsListing.create({ data: {
    connectionId: connection.id, propertyId, externalListingId: "test-room",
    metadata: { provider: "CHANNEX", channexPropertyId: "test-property", channexRatePlanId: "test-rate" },
  } });
  assert.equal(await refresh(), "no_channel");
  assert.equal((await events()).length, 0);
  const distribution = await db.distributionProperty.create({ data: {
    propertyId, organizationId, provisioningStatus: "READY", externalPropertyId: "test-property",
    externalPrimaryRoomTypeId: "test-room", externalPrimaryRatePlanId: "test-rate",
  } });
  await db.otaChannelConnection.create({ data: {
    organizationId, propertyId, distributionPropertyId: distribution.id, provider: "AIRBNB",
    externalConnectionId: "test-channel", status: "ACTIVE",
    distributionReadiness: "READY", authorizationReadiness: "READY", mappingReadiness: "READY",
  } });
  await db.propertySeason.create({ data: { propertyId, name: "Winter Peak", startMonth: 12,
    startDay: 15, endMonth: 4, endDay: 7, adjustmentPercent: 15 } });
  await db.reservation.createMany({ data: [[1, 12], [24, 27]].map(([a,b]) => ({
    propertyId, guestName: "Synthetic", checkIn: date("2027-02-" + String(a).padStart(2, "0")),
    checkOut: date("2027-02-" + String(b).padStart(2, "0")),
  })) });
  assert.equal(await refresh(), "queued");
  const [event] = await events();
  assert.ok(event);
  const ready = new Date(+event.availableAt + 1000);
  const batch = await materializeNextChannexAriOutboxBatch({
    db, now: ready, clock: () => ready,
    readSnapshot: (client, input) => readChannexAriSnapshot(client, {
      ...input, calculatePricing: args => calculateDirectBookingPricingWithDependencies(args, {
        db, now: () => ready,
      }),
    }),
  });
  assert.equal(batch.outcome, "MATERIALIZED", JSON.stringify(batch));
  const posts: Array<{ endpoint: string; payload: unknown }> = [];
  const dispatch = async (at: Date) => runChannexAriDispatchCycle({
    db, selection: { now: at, limit: 1 }, clock: () => at, globalApiKey: "synthetic-test-only",
    baseUrl: "https://staging.channex.io", jitterMs: 0, leaseMs: 90000,
    transport: { async post(endpoint, payload) {
      posts.push({ endpoint, payload });
      return posts.length === 1 ? { status: 429, headers: { "retry-after": "60" } }
        : posts.length === 2 ? { status: 200, data: { data: [{ type: "task", id: "synthetic-acceptance" }] } }
        : { status: 422, data: { errors: [{ title: "synthetic rejection" }] } };
    } },
  });
  const delivery = () => db.channexAriDelivery.findFirstOrThrow({ where: { propertyId } });
  await dispatch(ready);
  const pending = await inspectOccupancyRate(db, organizationId, propertyId, "2027-02-16", now);
  assert.equal(pending.comparison, "NO_SENT_RATE");
  assert.equal(pending.latestNonSent?.status, "RETRY_WAIT");
  const waiting = await delivery();
  assert.equal(waiting.status, "RETRY_WAIT");
  assert.equal(waiting.httpStatus, 429);
  assert.ok(waiting.nextAttemptAt);
  await dispatch(new Date(+ready + 1000));
  assert.equal(posts.length, 1);
  const retryAt = new Date(Math.max(+waiting.nextAttemptAt, +ready + 120000) + 1000);
  await dispatch(retryAt);
  const accepted = await delivery();
  assert.equal(accepted.status, "SENT");
  assert.equal(accepted.httpStatus, 200);
  assert.equal(accepted.warningCount, 0);
  assert.equal(accepted.channexTaskId, "synthetic-acceptance");
  assert.equal(accepted.attemptCount, 2);
  assert.ok(accepted.sentAt);
  assert.deepEqual(posts[0], posts[1]);
  assert.equal(posts[0]?.endpoint, "https://staging.channex.io/api/v1/restrictions");
  const { values } = posts[0]?.payload as { values: Array<Record<string, any>> };
  const targetNight = values.find(v => v.date === "2027-02-16" ||
    (v.date_from <= "2027-02-16" && v.date_to >= "2027-02-16"));
  assert.equal(targetNight?.rate, 18300);
  assert.equal(await refresh(retryAt), "unchanged");
  await dispatch(new Date(+retryAt + 180000));
  assert.equal(posts.length, 2);
  assert.equal((await events()).length, 1);
  const report = await inspectOccupancyRate(db, organizationId, propertyId, "2027-02-16", now);
  assert.equal(report.comparison, "MATCH_LAST_SENT");
  assert.equal(report.publicOtaPrice, "UNVERIFIED");
  assert.equal(report.lastSent?.cents, 18300);
  await db.reservation.updateMany({ where: { propertyId }, data: { status: "CANCELLED" } });
  const changed = await inspectOccupancyRate(db, organizationId, propertyId, "2027-02-16", now);
  assert.equal(changed.comparison, "DIFFERS_FROM_LAST_SENT");
  assert.equal(changed.expectedCents, 16500);
  const outside = await inspectOccupancyRate(db, organizationId, propertyId, "2027-03-15", now);
  assert.equal(outside.withinWindow, false);
  assert.equal(outside.comparison, "NO_SENT_RATE");
  assert.equal((await events()).length, 1);

  // Two rejected changes: the second has the same amount as an older receipt.
  // A matching historical receipt cannot establish success of the new event.
  const rejectNewChange = async (at: Date) => {
    assert.equal(await refresh(at), "queued");
    const queued = (await events()).filter(e => e.status === "PENDING");
    assert.equal(queued.length, 1);
    const queuedEvent = queued[0]!;
    assert.equal(queuedEvent.trigger, "OCCUPANCY_WINDOW_REFRESH");
    const dispatchAt = new Date(+queuedEvent.availableAt + 1000);
    const materialized = await materializeNextChannexAriOutboxBatch({
      db, now: dispatchAt, clock: () => dispatchAt,
      readSnapshot: (client, input) => readChannexAriSnapshot(client, {
        ...input, calculatePricing: args => calculateDirectBookingPricingWithDependencies(args, {
          db, now: () => dispatchAt,
        }),
      }),
    });
    assert.equal(materialized.outcome, "MATERIALIZED", JSON.stringify(materialized));
    await dispatch(dispatchAt);
    const exact = await db.distributionOutboxEvent.findUniqueOrThrow({
      where: { id: queuedEvent.id }, include: { delivery: true },
    });
    assert.equal(exact.status, "MERGED");
    assert.equal(exact.delivery?.status, "DEAD");
    assert.equal(exact.delivery?.httpStatus, 422);
    assert.equal(exact.delivery?.sentAt, null);
    assert.equal(exact.delivery?.channexTaskId, null);
    const count = (await events()).length;
    const attempts = posts.length;
    assert.equal(await refresh(new Date(+dispatchAt + 1000)), "unchanged");
    await dispatch(new Date(+dispatchAt + 1000));
    assert.equal((await events()).length, count);
    assert.equal(posts.length, attempts);
    return dispatchAt;
  };
  const rejectedAt = await rejectNewChange(new Date(+retryAt + 240000));
  await db.reservation.updateMany({ where: { propertyId }, data: { status: "ACTIVE" } });
  const replayAt = await rejectNewChange(new Date(+rejectedAt + 240000));
  const historical = await inspectOccupancyRate(db, organizationId, propertyId, "2027-02-16", replayAt);
  assert.equal(historical.expectedCents, 18300);
  assert.equal(historical.comparison, "MATCH_LAST_SENT");
  assert.equal(historical.latestNonSent?.status, "DEAD");
  assert.equal((await events()).length, 3);
  assert.equal(posts.length, 4);
});
