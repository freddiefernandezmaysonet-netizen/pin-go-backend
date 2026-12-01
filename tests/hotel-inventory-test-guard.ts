import type { PrismaClient } from "@prisma/client";

export const HOTEL_INVENTORY_TEST_DATABASE = "pingo_hotel_inventory_test";
export const HOTEL_INVENTORY_TEST_PORT = "55450";
export type InventoryTestEnvironment = Readonly<Record<string, string | undefined>>;

function fail(code: string): never { throw new Error(code); }

/** Validate before constructing a client. There is no .env or fallback URL. */
export function assertHotelInventoryTestEnvironment(env: InventoryTestEnvironment): string {
  if (env.NODE_ENV !== "test" || env.HOTEL_INVENTORY_TEST_MODE !== "1") fail("HOTEL_INVENTORY_TEST_ENVIRONMENT_REQUIRED");
  const value = env.HOTEL_INVENTORY_TEST_DATABASE_URL;
  if (!value || value !== env.DATABASE_URL) fail("HOTEL_INVENTORY_TEST_DATABASE_MISMATCH");
  let url: URL;
  try { url = new URL(value); } catch { return fail("HOTEL_INVENTORY_TEST_DATABASE_INVALID"); }
  if (!["postgres:", "postgresql:"].includes(url.protocol) ||
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      url.port !== HOTEL_INVENTORY_TEST_PORT || url.pathname !== `/${HOTEL_INVENTORY_TEST_DATABASE}` || url.hash) {
    fail("HOTEL_INVENTORY_TEST_DATABASE_INVALID");
  }
  const seen = new Set<string>();
  for (const [key, item] of url.searchParams) {
    if (seen.has(key) || !((key === "schema" && item === "public") ||
      (["connection_limit", "pool_timeout"].includes(key) && /^\d+$/.test(item)))) {
      fail("HOTEL_INVENTORY_TEST_DATABASE_OVERRIDE_FORBIDDEN");
    }
    seen.add(key);
  }
  for (const [key, item] of Object.entries(env)) {
    if (!item) continue;
    if (/^(STRIPE_|TTLOCK_|CHANNEX_|TWILIO_|RESEND_)/.test(key)) fail("HOTEL_INVENTORY_TEST_PROVIDER_CONFIGURATION_FORBIDDEN");
    if (["DIRECT_URL", "SHADOW_DATABASE_URL", "PGHOST", "PGHOSTADDR", "PGSERVICE", "PGSERVICEFILE", "PGOPTIONS"].includes(key)) {
      fail("HOTEL_INVENTORY_TEST_DATABASE_OVERRIDE_FORBIDDEN");
    }
    if (key === "NODE_TEST_WORKER_ID" && /^\d+$/.test(item)) continue;
    if (/(^|_)WORKERS?(_|$)/.test(key) && !["0", "false", "off", "disabled"].includes(item.toLowerCase())) {
      fail("HOTEL_INVENTORY_TEST_WORKER_CONFIGURATION_FORBIDDEN");
    }
  }
  return value;
}

/** Check the server's identity before any fixture, cleanup or migration SQL. */
export async function assertHotelInventoryTestConnection(db: PrismaClient): Promise<void> {
  const [row] = await db.$queryRaw<Array<{ database: string; port: number; address: string | null }>>`
    SELECT current_database() AS database, inet_server_port() AS port, host(inet_server_addr()) AS address`;
  if (row?.database !== HOTEL_INVENTORY_TEST_DATABASE || row.port !== Number(HOTEL_INVENTORY_TEST_PORT) ||
      !["127.0.0.1", "::1"].includes(row.address ?? "")) fail("HOTEL_INVENTORY_TEST_SERVER_MISMATCH");
}
