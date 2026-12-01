import { Prisma, type PrismaClient } from "@prisma/client";
import type { HotelScope } from "../hotel-inventory/model.js";
import { HotelInventoryPersistenceError, type HotelInventoryActor } from "./model.js";

const validId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
function forbidden(): never { throw new HotelInventoryPersistenceError(403, "HOTEL_INVENTORY_FORBIDDEN"); }

/** Lock order: current actor, optional setup parent, then operational hotel.
 * The shared actor lock keeps deactivation/role changes outside this operation. */
export async function requireHotelInventoryActor(
  tx: Prisma.TransactionClient,
  actor: HotelInventoryActor,
  scope?: HotelScope,
  platformOnly = false,
): Promise<{ id: string; organizationId: string; role: string }> {
  if (!actor || typeof actor !== "object") forbidden();
  const identity = { id: actor.id, role: actor.role, orgId: actor.orgId };
  if (!validId(identity.id) || !identity.role ||
      !["PLATFORM_ADMIN", "ORG_ADMIN", "ADMIN"].includes(identity.role)) forbidden();
  if (scope !== undefined && (!scope || !validId(scope.organizationId) || !validId(scope.hotelId))) {
    throw new HotelInventoryPersistenceError(400, "HOTEL_INVENTORY_SCOPE_INVALID");
  }
  const requestedScope = scope === undefined ? undefined : { organizationId: scope.organizationId, hotelId: scope.hotelId };
  const rows = await tx.$queryRaw<Array<{
    id: string; organizationId: string; role: string; isActive: boolean;
  }>>(Prisma.sql`SELECT "id", "organizationId", "role"::text AS "role", "isActive"
    FROM "DashboardUser" WHERE "id" = ${identity.id} FOR SHARE`);
  const current = rows[0];
  if (!current || !current.isActive || current.role !== identity.role ||
      (identity.orgId !== undefined && identity.orgId !== current.organizationId)) forbidden();
  if (current.role === "PLATFORM_ADMIN") return current;
  if (platformOnly || !requestedScope || identity.orgId !== current.organizationId ||
      requestedScope.organizationId !== current.organizationId) forbidden();
  return current;
}

/** Explicit row locks protect the hotel aggregate. Every read after a waited
 * lock uses the freshly committed state under ReadCommitted. No provider work
 * belongs inside this callback; a retry repeats the complete DB operation. */
export async function withHotelInventoryTransaction<T>(
  db: PrismaClient,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.$transaction(work, {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        maxWait: 5_000,
        timeout: 15_000,
      });
    } catch (error) {
      const retryable = error instanceof Prisma.PrismaClientKnownRequestError &&
        (error.code === "P2034" || (error.code === "P2010" &&
          ["40001", "40P01"].includes(String(error.meta?.code ?? ""))));
      if (!retryable) throw error;
      if (attempt >= 2) throw new HotelInventoryPersistenceError(409, "HOTEL_INVENTORY_CONCURRENT_CHANGE");
    }
  }
}
