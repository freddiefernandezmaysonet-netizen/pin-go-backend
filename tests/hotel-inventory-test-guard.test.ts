import assert from "node:assert/strict";
import test from "node:test";
import { assertHotelInventoryTestEnvironment, type InventoryTestEnvironment } from "./hotel-inventory-test-guard.js";

const localUrl = "postgresql://inventory_test:synthetic-local-only@127.0.0.1:55450/pingo_hotel_inventory_test";
const valid = (): InventoryTestEnvironment => ({ NODE_ENV: "test", HOTEL_INVENTORY_TEST_MODE: "1",
  DATABASE_URL: localUrl, HOTEL_INVENTORY_TEST_DATABASE_URL: localUrl });

test("inventory database tests require explicit identity and identical dedicated URLs", () => {
  assert.equal(assertHotelInventoryTestEnvironment(valid()), localUrl);
  for (const variation of [
    { NODE_ENV: "production" }, { NODE_ENV: undefined }, { HOTEL_INVENTORY_TEST_MODE: undefined },
    { HOTEL_INVENTORY_TEST_MODE: "true" }, { DATABASE_URL: undefined },
    { HOTEL_INVENTORY_TEST_DATABASE_URL: undefined }, { DATABASE_URL: `${localUrl}?schema=public` },
  ]) assert.throws(() => assertHotelInventoryTestEnvironment({ ...valid(), ...variation }));
});

test("inventory tests reject remote, wrong database, wrong port and redirecting connection URLs", () => {
  for (const value of [
    localUrl.replace("127.0.0.1", "production.example.invalid"),
    localUrl.replace("55450", "5432"), localUrl.replace("pingo_hotel_inventory_test", "production"),
    `${localUrl}_extra`, `${localUrl}#fragment`, `${localUrl}?host=production.example.invalid`,
    `${localUrl}?schema=production`, `${localUrl}?options=-chost%3Dproduction.example.invalid`,
    `${localUrl}?schema=public&schema=public`, `${localUrl}?connection_limit=invalid`,
    "https://127.0.0.1:55450/pingo_hotel_inventory_test", "not-a-url",
  ]) {
    assert.throws(() => assertHotelInventoryTestEnvironment({ ...valid(), DATABASE_URL: value,
      HOTEL_INVENTORY_TEST_DATABASE_URL: value }), error => error instanceof Error &&
        error.message.startsWith("HOTEL_INVENTORY_TEST_") && !error.message.includes("synthetic-local-only"));
  }
});

test("inventory tests reject provider credentials, alternate database configuration and workers", () => {
  for (const key of ["STRIPE_SECRET_KEY", "TTLOCK_CLIENT_SECRET", "CHANNEX_API_KEY", "TWILIO_AUTH_TOKEN", "RESEND_API_KEY",
    "DIRECT_URL", "SHADOW_DATABASE_URL", "PGHOST", "PGHOSTADDR", "PGSERVICE", "PGSERVICEFILE", "PGOPTIONS",
    "RUN_WORKERS", "RESERVATION_WORKER_ENABLED", "NODE_TEST_WORKER_ID_EXTRA"]) {
    assert.throws(() => assertHotelInventoryTestEnvironment({ ...valid(), [key]: "sensitive-placeholder" }), error =>
      error instanceof Error && error.message.startsWith("HOTEL_INVENTORY_TEST_") && !error.message.includes("sensitive-placeholder"));
  }
  assert.equal(assertHotelInventoryTestEnvironment({ ...valid(), NODE_TEST_WORKER_ID: "1", RUN_WORKERS: "false" }), localUrl);
});

test("inventory guard accepts only inert public-schema and numeric pool parameters", () => {
  const value = `${localUrl}?schema=public&connection_limit=2&pool_timeout=10`;
  assert.equal(assertHotelInventoryTestEnvironment({ ...valid(), DATABASE_URL: value,
    HOTEL_INVENTORY_TEST_DATABASE_URL: value }), value);
});
