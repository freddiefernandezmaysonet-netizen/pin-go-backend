import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { prisma } from "../lib/prisma";
import { startDistributionWithOccupancy } from "./distribution-occupancy.process";

type Options = Parameters<typeof startDistributionWithOccupancy>[0];
const env = {
  NODE_ENV: "production", CHANNEX_ARI_DISPATCH_ENABLED: "true",
  OTA_CONNECTION_PROVIDER_API_ORIGIN: "https://app.channex.io",
  OTA_CONNECTION_API_KEY: "synthetic",
};
function fixture() {
  const jobs = new Map<number, () => void>();
  const trace: string[] = [];
  const options: Options = {
    env, db: prisma,
    disconnect: async () => { trace.push("disconnect"); },
    setIntervalFn: ((fn: () => void, ms: number) => {
      jobs.set(ms, fn);
      return ms;
    }) as unknown as typeof setInterval,
    clearIntervalFn: ((id: number) => jobs.delete(id)) as unknown as typeof clearInterval,
    createWorker: input => ({
      async start() { trace.push("start"); },
      async tick() {},
      async stop() { trace.push("stop"); await input.disconnect?.(); },
      isRunning: () => false, isStopping: () => false,
    }),
    logger: { info() {}, error(message) { trace.push(message); } },
    loadRates: async () => ({
      occupancyRefreshIds: async () => ["first", "second"],
      refreshOccupancyRates: async (_, id) => { trace.push(id); return "unchanged" as const; },
    }),
  };
  return { jobs, options, trace };
}

test("disabled dispatcher keeps pricing idle", async () => {
  const { options, jobs, trace } = fixture();
  const app = await startDistributionWithOccupancy({ ...options, env: {} });
  assert.equal(jobs.has(60000), false);
  await app.stop();
  assert.deepEqual(trace, ["start","stop","disconnect"]);
  assert.equal(jobs.size, 0);
});

test("invalid production origin fails before scheduling or dispatch", async () => {
  const { options, jobs, trace } = fixture();
  await assert.rejects(startDistributionWithOccupancy({
    ...options, env: { ...env, OTA_CONNECTION_PROVIDER_API_ORIGIN: "https://example.invalid" },
  }), /PRODUCTION_ORIGIN_REQUIRED/);
  assert.equal(jobs.size, 0);
  assert.deepEqual(trace, []);
});

test("a failed scan or property does not stop dispatch or the next scan", async () => {
  const { options, jobs, trace } = fixture();
  let attempt = 0;
  const app = await startDistributionWithOccupancy({ ...options, loadRates: async () => {
    if (!attempt++) throw new Error("temporary");
    return {
      occupancyRefreshIds: async () => ["first", "second"],
      refreshOccupancyRates: async (_, id) => {
        if (id === "first") throw new Error("unavailable");
        trace.push(id);
        return "queued" as const;
      },
    };
  } });
  await flush();
  jobs.get(60000)!();
  await flush();
  assert.deepEqual(trace, ["start","occupancy discovery failed","occupancy property refresh failed","second"]);
  await app.stop();
  assert.equal(jobs.size, 0);
});

test("overlap and shutdown never duplicate a scan or disconnect mid-write", async () => {
  const { options, jobs, trace } = fixture();
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const app = await startDistributionWithOccupancy({ ...options, loadRates: async () => ({
    occupancyRefreshIds: async () => ["first", "second"],
    refreshOccupancyRates: async (_, id) => {
      trace.push(id);
      await wait;
      return "queued" as const;
    },
  }) });
  await flush();
  jobs.get(60000)!();
  await flush();
  const stop = app.stop();
  await flush();
  assert.deepEqual(trace, ["start","first","stop"]);
  assert.equal(jobs.size, 0);
  release();
  await Promise.all([stop, app.stop()]);
  assert.deepEqual(trace, ["start","first","stop","disconnect"]);
});

test("distribution timer follows stays and midnight without Tuya or external HTTP",
  { skip: !process.env.OCCUPANCY_TEST_DATABASE_URL, timeout: 20000 }, async t => {
    const url = process.env.OCCUPANCY_TEST_DATABASE_URL!;
    assert.equal(process.env.NODE_ENV, "test");
    const target = new URL(url);
    assert.equal(target.protocol, "postgresql:");
    assert.equal(target.hostname, "127.0.0.1");
    assert.equal(target.pathname, "/occupancy_test");
    assert.equal(target.search, "");
    assert.equal(url, process.env.DATABASE_URL);
    const { PrismaClient } = await import("@prisma/client");
    const db = new PrismaClient({ datasourceUrl: url });
    const { randomUUID } = await import("node:crypto");
    const organizationId = randomUUID(), propertyId = randomUUID();
    const where = { propertyId };
    const date = (key: string) => new Date(key + "T00:00:00Z");
    const rates = await import("../services/occupancy-rate-refresh.service");
    const { jobs, options, trace } = fixture();
    const events = () => db.distributionOutboxEvent.findMany({ where });
    const price = async () => (await db.occupancyRateWindow.findUniqueOrThrow({ where }))
      .rates as Record<string, number>;
    let at = new Date("2027-02-01T12:00Z"), scans = 0;
    let app: Awaited<ReturnType<typeof startDistributionWithOccupancy>> | undefined;
    t.after(async () => {
      await app?.stop();
      try {
        await db.distributionOutboxEvent.deleteMany({ where });
        await db.occupancyRateWindow.deleteMany({ where });
        await db.reservation.deleteMany({ where });
        await db.propertyNightlyRate.deleteMany({ where });
        await db.otaChannelConnection.deleteMany({ where });
        await db.distributionProperty.deleteMany({ where });
        await db.pmsListing.deleteMany({ where });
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
    const conn = await db.pmsConnection.create({ data: { organizationId, provider: "CHANNEX" } });
    await db.pmsListing.create({ data: {
      connectionId: conn.id, propertyId, externalListingId: "room",
      metadata: { provider: "CHANNEX", channexPropertyId: "ext", channexRatePlanId: "rate" },
    } });
    const dp = await db.distributionProperty.create({ data: {
      organizationId, propertyId, provisioningStatus: "READY", externalPropertyId: "ext",
      externalPrimaryRoomTypeId: "room", externalPrimaryRatePlanId: "rate",
    } });
    await db.otaChannelConnection.create({ data: {
      organizationId, propertyId, distributionPropertyId: dp.id, provider: "AIRBNB",
      status: "ACTIVE", distributionReadiness: "READY", externalConnectionId: "channel",
    } });
    await db.propertyNightlyRate.create({ data: { propertyId, date: date("2027-02-16"), rate: 190 } });
    // Preserve the pre-cutover checkpoint. Do not publish the window twice.
    assert.equal(await rates.refreshOccupancyRates(db, propertyId, at), "queued");
    app = await startDistributionWithOccupancy({ ...options, db, loadRates: async () => ({
      occupancyRefreshIds: async client => (await rates.occupancyRefreshIds(client)).filter(id => id === propertyId),
      refreshOccupancyRates: async (client, id) => {
        const result = await rates.refreshOccupancyRates(client, id, at);
        scans++;
        return result;
      },
    }) });
    async function step(n: number) {
      if (n > 1) jobs.get(60_000)!();
      for (let i = 0; i < 200 && scans < n; i++) await new Promise(r => setTimeout(r, 10));
      await flush();
      assert.equal(scans, n, JSON.stringify(trace));
    }
    await step(1);
    assert.equal((await events()).length, 1);
    assert.equal((await price())["2027-02-15"], 90);
    const stay = await db.reservation.create({ data: {
      propertyId, guestName: "Synthetic", checkIn: date("2027-02-02"), checkOut: date("2027-02-12"),
    } });
    await step(2);
    assert.equal((await price())["2027-02-15"], 100);
    await db.reservation.update({ where: { id: stay.id }, data: { status: "CANCELLED" } });
    await step(3);
    assert.equal((await price())["2027-02-15"], 90);
    at = new Date("2027-02-02T03:59Z");
    await step(4);
    assert.equal((await events()).length, 3);
    at = new Date("2027-02-02T04:00Z");
    await step(5);
    const requests = await events();
    assert.equal(requests.length, 4);
    assert.ok(requests.some(e => e.dateKeys.length === 1 && e.dateKeys[0] === "2027-03-03"));
    for (const e of requests) {
      assert.equal(e.messageKind, "RATES_RESTRICTIONS");
      assert.deepEqual(e.changedFields, ["rate"]);
      assert.equal(e.syncMode, "INCREMENTAL");
      assert.ok(!e.dateKeys.includes("2027-02-16"));
    }
  });
