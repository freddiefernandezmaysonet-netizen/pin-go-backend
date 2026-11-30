import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import {
  HotelSetupError, hotelSetupObject, hotelSetupText, hotelSetupValidationIssues,
  hotelSetupVersion, parseHotelSetupCreate, parseHotelSetupUpdate,
  type HotelSetupStructure,
} from "./hotel-setup.policy.js";

export { HotelSetupError } from "./hotel-setup.policy.js";
export type HotelSetupActor = { id: string; role?: string };
type Db = PrismaClient | Prisma.TransactionClient;

const organizationSelect = { id: true, name: true, slug: true } as const;
const detailInclude = {
  organization: { select: organizationSelect },
  categories: { orderBy: [{ position: "asc" as const }, { key: "asc" as const }] },
  rooms: { orderBy: [{ position: "asc" as const }, { key: "asc" as const }] },
  activity: { orderBy: { version: "desc" as const }, take: 50,
    select: { version: true, action: true, actorUserId: true, actorName: true, createdAt: true } },
} satisfies Prisma.HotelSetupInclude;
type SetupRecord = Prisma.HotelSetupGetPayload<{ include: typeof detailInclude }>;

export async function requireActivePlatformAdmin(db: Db, actor: HotelSetupActor) {
  if (!actor?.id || actor.role !== "PLATFORM_ADMIN") {
    throw new HotelSetupError(403, "PLATFORM_ADMIN_REQUIRED", "Se requiere un administrador de Pin&Go.");
  }
  const current = await db.dashboardUser.findUnique({
    where: { id: actor.id }, select: { id: true, role: true, isActive: true, fullName: true, email: true },
  });
  if (!current?.isActive || current.role !== "PLATFORM_ADMIN") {
    throw new HotelSetupError(403, "PLATFORM_ADMIN_REQUIRED", "Se requiere un administrador activo de Pin&Go.");
  }
  return { id: current.id, name: (current.fullName || current.email || current.id).slice(0, 320) };
}

export function structureOf(row: SetupRecord): HotelSetupStructure {
  return {
    profile: {
      name: row.name, address1: row.address1, city: row.city, region: row.region,
      country: row.country, postalCode: row.postalCode, timezone: row.timezone,
      checkInTime: row.checkInTime, checkOutTime: row.checkOutTime,
      ownerName: row.ownerName, ownerEmail: row.ownerEmail,
    },
    categories: row.categories.map(({ key, name, capacity }) => ({ key, name, capacity })),
    rooms: row.rooms.map(({ key, label, categoryKey, floor }) => ({ key, label, categoryKey, floor })),
  };
}

export function itemOf(row: SetupRecord) {
  const structure = structureOf(row);
  return {
    id: row.id, organization: row.organization, ...structure,
    status: row.status, version: row.version, createdAt: row.createdAt, updatedAt: row.updatedAt,
    validationIssues: hotelSetupValidationIssues(structure), activity: row.activity,
  };
}

export async function readRecord(db: Db, id: string): Promise<SetupRecord> {
  const row = await db.hotelSetup.findUnique({ where: { id }, include: detailInclude });
  if (!row) throw new HotelSetupError(404, "HOTEL_SETUP_NOT_FOUND", "No se encontró el borrador del hotel.");
  return row;
}

function conflict(): never {
  throw new HotelSetupError(409, "HOTEL_SETUP_VERSION_CONFLICT", "El borrador cambió. Actualiza los datos antes de guardar.");
}

function isUniqueConflict(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002");
}

/** Only the draft tables participate. Retained public keys keep their row IDs. */
async function replaceStructure(tx: Prisma.TransactionClient, id: string, structure: HotelSetupStructure) {
  const [oldCategories, oldRooms] = await Promise.all([
    tx.hotelSetupCategory.findMany({ where: { hotelSetupId: id }, select: { id: true, key: true } }),
    tx.hotelSetupRoom.findMany({ where: { hotelSetupId: id }, select: { id: true, key: true } }),
  ]);
  const categoryIds = new Map(oldCategories.map(row => [row.key, row.id]));
  const roomIds = new Map(oldRooms.map(row => [row.key, row.id]));
  // Replace inside the parent's version-locked transaction, so even label swaps
  // cannot violate uniqueness transiently and readers never see a partial plan.
  await tx.hotelSetupRoom.deleteMany({ where: { hotelSetupId: id } });
  await tx.hotelSetupCategory.deleteMany({ where: { hotelSetupId: id } });
  if (structure.categories.length) await tx.hotelSetupCategory.createMany({
    data: structure.categories.map((category, position) => ({
      ...(categoryIds.has(category.key) ? { id: categoryIds.get(category.key)! } : {}),
      hotelSetupId: id, ...category, nameKey: category.name.toLowerCase(), position,
    })),
  });
  if (structure.rooms.length) await tx.hotelSetupRoom.createMany({
    data: structure.rooms.map((room, position) => ({
      ...(roomIds.has(room.key) ? { id: roomIds.get(room.key)! } : {}),
      hotelSetupId: id, ...room, labelKey: room.label.toLowerCase(), position,
    })),
  });
}

export async function createHotelSetup(db: PrismaClient, actor: HotelSetupActor, raw: unknown) {
  await requireActivePlatformAdmin(db, actor);
  const input = parseHotelSetupCreate(raw);
  const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const replay = (row: SetupRecord) => {
    if (row.requestFingerprint !== fingerprint) {
      throw new HotelSetupError(409, "HOTEL_SETUP_REQUEST_CONFLICT", "Este identificador ya se utilizó con otros datos.");
    }
    return { item: itemOf(row), replayed: true };
  };
  try {
    return await db.$transaction(async tx => {
      const manager = await requireActivePlatformAdmin(tx, actor);
      const existing = await tx.hotelSetup.findUnique({ where: { clientRequestId: input.clientRequestId }, include: detailInclude });
      if (existing) return replay(existing);
      let organizationId: string;
      if ("id" in input.organization) {
        const org = await tx.organization.findUnique({ where: { id: input.organization.id }, select: { id: true } });
        if (!org) throw new HotelSetupError(404, "HOTEL_SETUP_ORGANIZATION_NOT_FOUND", "No se encontró la organización seleccionada.");
        organizationId = org.id;
      } else {
        // Empty account container only: no user, invitation, billing or Property.
        const org = await tx.organization.create({ data: {
          name: input.organization.name, publicBookingEnabled: false, pinAIEnabled: false,
        }, select: { id: true } });
        organizationId = org.id;
      }
      const created = await tx.hotelSetup.create({ data: {
        organizationId, clientRequestId: input.clientRequestId, requestFingerprint: fingerprint,
        ...input.profile, status: "PREPARING", version: 1,
        createdByUserId: manager.id, updatedByUserId: manager.id,
      }, select: { id: true } });
      await replaceStructure(tx, created.id, input);
      await tx.hotelSetupActivity.create({ data: {
        hotelSetupId: created.id, version: 1, action: "CREATED", actorUserId: manager.id, actorName: manager.name,
      } });
      return { item: itemOf(await readRecord(tx, created.id)), replayed: false };
    });
  } catch (error) {
    if (isUniqueConflict(error)) {
      // A competing create's unique claim rolls this entire transaction back,
      // including a newly created empty organization. Its committed row is truth.
      await requireActivePlatformAdmin(db, actor);
      const winner = await db.hotelSetup.findUnique({ where: { clientRequestId: input.clientRequestId }, include: detailInclude });
      if (winner) return replay(winner);
      throw new HotelSetupError(409, "HOTEL_SETUP_REQUEST_CONFLICT", "La solicitud entró en conflicto. Revisa los datos del borrador.");
    }
    throw error;
  }
}

export async function updateHotelSetup(db: PrismaClient, actor: HotelSetupActor, rawId: string, raw: unknown) {
  await requireActivePlatformAdmin(db, actor);
  const id = hotelSetupText(rawId, "id", 128), input = parseHotelSetupUpdate(raw);
  return db.$transaction(async tx => {
    const manager = await requireActivePlatformAdmin(tx, actor);
    const previous = await readRecord(tx, id);
    const updated = await tx.hotelSetup.updateMany({
      where: { id, version: input.version }, data: {
        ...input.profile, status: "PREPARING", version: { increment: 1 }, updatedByUserId: manager.id,
      },
    });
    if (updated.count !== 1) conflict();
    if (previous.ownerEmail !== input.profile.ownerEmail) {
      // A contact edit invalidates only unaccepted invitations originating from
      // this hotel. Existing accounts keep their identity, role and credentials.
      await tx.organizationInvitation.updateMany({
        where: { hotelSetupId: id, acceptedAt: null, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    await replaceStructure(tx, id, input);
    await tx.hotelSetupActivity.create({ data: {
      hotelSetupId: id, version: input.version + 1, action: "UPDATED", actorUserId: manager.id, actorName: manager.name,
    } });
    return itemOf(await readRecord(tx, id));
  });
}

export async function submitHotelSetupStructure(db: PrismaClient, actor: HotelSetupActor, rawId: string, raw: unknown) {
  await requireActivePlatformAdmin(db, actor);
  const id = hotelSetupText(rawId, "id", 128);
  const input = hotelSetupObject(raw, ["version"]), version = hotelSetupVersion(input.version);
  return db.$transaction(async tx => {
    const manager = await requireActivePlatformAdmin(tx, actor);
    const row = await readRecord(tx, id);
    if (row.version !== version) conflict();
    const issues = hotelSetupValidationIssues(structureOf(row));
    if (issues.length) throw new HotelSetupError(409, "HOTEL_SETUP_STRUCTURE_INCOMPLETE", "Completa la estructura del hotel antes de continuar.", issues);
    if (row.status === "PENDING_CONNECTIONS") return itemOf(row);
    const updated = await tx.hotelSetup.updateMany({
      where: { id, version }, data: { status: "PENDING_CONNECTIONS", version: { increment: 1 }, updatedByUserId: manager.id },
    });
    if (updated.count !== 1) conflict();
    await tx.hotelSetupActivity.create({ data: {
      hotelSetupId: id, version: version + 1, action: "STRUCTURE_SUBMITTED", actorUserId: manager.id, actorName: manager.name,
    } });
    return itemOf(await readRecord(tx, id));
  });
}

export async function getHotelSetup(db: PrismaClient, actor: HotelSetupActor, rawId: string) {
  await requireActivePlatformAdmin(db, actor);
  return itemOf(await readRecord(db, hotelSetupText(rawId, "id", 128)));
}

export async function listHotelSetups(db: PrismaClient, actor: HotelSetupActor, raw: unknown = {}) {
  await requireActivePlatformAdmin(db, actor);
  const query = hotelSetupObject(raw, ["cursor", "limit"], "query");
  const rawLimit = query.limit ?? "25";
  if ((typeof rawLimit !== "string" && typeof rawLimit !== "number") || !/^\d+$/.test(String(rawLimit))) {
    throw new HotelSetupError(400, "HOTEL_SETUP_INPUT_INVALID", "El límite de resultados no es válido.");
  }
  const limit = Number(rawLimit);
  if (limit < 1 || limit > 50) throw new HotelSetupError(400, "HOTEL_SETUP_INPUT_INVALID", "El límite debe estar entre 1 y 50.");
  const cursor = query.cursor === undefined || query.cursor === "" ? null : hotelSetupText(query.cursor, "cursor", 128);
  if (cursor && !await db.hotelSetup.findUnique({ where: { id: cursor }, select: { id: true } })) {
    throw new HotelSetupError(400, "HOTEL_SETUP_INPUT_INVALID", "La página solicitada no es válida.");
  }
  const rows = await db.hotelSetup.findMany({
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    select: { id: true, name: true, organization: { select: organizationSelect }, status: true,
      version: true, updatedAt: true, _count: { select: { categories: true, rooms: true } } },
  });
  const items = rows.slice(0, limit).map(({ _count, ...row }) => ({ ...row, categoryCount: _count.categories, roomCount: _count.rooms }));
  return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
}

export async function searchHotelSetupOrganizations(db: PrismaClient, actor: HotelSetupActor, raw: unknown) {
  await requireActivePlatformAdmin(db, actor);
  const query = hotelSetupObject(raw, ["query"], "query");
  const search = hotelSetupText(query.query, "query", 100, 2);
  return db.organization.findMany({
    where: { OR: [{ name: { contains: search, mode: "insensitive" } }, { slug: { contains: search, mode: "insensitive" } }] },
    orderBy: [{ name: "asc" }, { id: "asc" }], take: 20, select: organizationSelect,
  });
}
