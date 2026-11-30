import type { PrismaClient } from "@prisma/client";

export type HotelOwnerActor = { id: string; orgId: string; role?: string | undefined };
export type HotelWorkspaceContext = { mode: "HOTEL_ONLY" | "MIXED"; hotelCount: number };

export class HotelWorkspaceError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "HotelWorkspaceError";
  }
}

const OWNER_ROLES = new Set(["ADMIN", "ORG_ADMIN"]);

/** Navigation context for an already authenticated actor; never authorization. */
export async function getHotelWorkspaceContext(
  db: PrismaClient,
  actor: { orgId: string; role?: string | undefined },
): Promise<HotelWorkspaceContext | null> {
  if (!actor.orgId || !actor.role || !OWNER_ROLES.has(actor.role)) return null;
  const hotelCount = await db.hotelSetup.count({ where: { organizationId: actor.orgId } });
  if (!hotelCount) return null;
  // Archived properties still establish a property-account history. Archiving
  // must not implicitly move an existing customer into a different workspace.
  const propertyCount = await db.property.count({ where: { organizationId: actor.orgId } });
  return { mode: propertyCount ? "MIXED" : "HOTEL_ONLY", hotelCount };
}

async function requireCurrentOwner(db: PrismaClient, actor: HotelOwnerActor) {
  if (!actor?.id || !actor.orgId || !actor.role || !OWNER_ROLES.has(actor.role)) {
    throw new HotelWorkspaceError(403, "HOTEL_OWNER_REQUIRED", "Se requiere acceso de administrador de la organización.");
  }
  const current = await db.dashboardUser.findUnique({
    where: { id: actor.id }, select: { id: true, organizationId: true, role: true, isActive: true },
  });
  if (!current?.isActive || current.organizationId !== actor.orgId || current.role !== actor.role || !OWNER_ROLES.has(current.role)) {
    throw new HotelWorkspaceError(403, "HOTEL_OWNER_REQUIRED", "La cuenta no tiene acceso a este espacio hotelero.");
  }
}

function inputError(message = "La solicitud no es válida."): never {
  throw new HotelWorkspaceError(400, "HOTEL_WORKSPACE_INPUT_INVALID", message);
}

function identifier(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 128) inputError();
  return value.trim();
}

export async function listOwnerHotels(db: PrismaClient, actor: HotelOwnerActor, raw: unknown = {}) {
  await requireCurrentOwner(db, actor);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) inputError();
  const query = raw as Record<string, unknown>;
  if (Object.keys(query).some(key => !["cursor", "limit"].includes(key))) inputError();
  const rawLimit = query.limit ?? "25";
  if ((typeof rawLimit !== "string" && typeof rawLimit !== "number") || !/^\d+$/.test(String(rawLimit))) inputError();
  const limit = Number(rawLimit);
  if (limit < 1 || limit > 50) inputError("El límite debe estar entre 1 y 50.");
  const cursor = query.cursor === undefined || query.cursor === "" ? null : identifier(query.cursor);
  if (cursor && !await db.hotelSetup.findFirst({ where: { id: cursor, organizationId: actor.orgId }, select: { id: true } })) {
    throw new HotelWorkspaceError(404, "HOTEL_CURSOR_NOT_FOUND", "No se encontró la página solicitada.");
  }
  const rows = await db.hotelSetup.findMany({
    where: { organizationId: actor.orgId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    select: { id: true, name: true, status: true, updatedAt: true, _count: { select: { categories: true, rooms: true } } },
  });
  const items = rows.slice(0, limit).map(({ _count, ...row }) => ({
    ...row, categoryCount: _count.categories, roomCount: _count.rooms,
  }));
  return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
}

export async function getOwnerHotel(db: PrismaClient, actor: HotelOwnerActor, rawId: string) {
  await requireCurrentOwner(db, actor);
  const row = await db.hotelSetup.findFirst({
    where: { id: identifier(rawId), organizationId: actor.orgId },
    select: {
      id: true, organization: { select: { id: true, name: true } },
      name: true, address1: true, city: true, region: true, country: true, postalCode: true,
      timezone: true, checkInTime: true, checkOutTime: true, status: true, updatedAt: true,
      categories: { orderBy: [{ position: "asc" }, { key: "asc" }], select: { key: true, name: true, capacity: true } },
      rooms: { orderBy: [{ position: "asc" }, { key: "asc" }], select: { key: true, label: true, categoryKey: true, floor: true } },
    },
  });
  if (!row) throw new HotelWorkspaceError(404, "HOTEL_NOT_FOUND", "No se encontró el hotel.");
  return {
    id: row.id, organization: row.organization,
    profile: { name: row.name, address1: row.address1, city: row.city, region: row.region,
      country: row.country, postalCode: row.postalCode, timezone: row.timezone,
      checkInTime: row.checkInTime, checkOutTime: row.checkOutTime },
    categories: row.categories, rooms: row.rooms, status: row.status, updatedAt: row.updatedAt,
  };
}
