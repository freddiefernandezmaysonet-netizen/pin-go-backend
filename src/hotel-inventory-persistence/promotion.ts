import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { validateHotelConfiguration } from "../hotel-inventory/configuration.js";
import {
  HotelInventoryError,
  type HotelChannexMapping,
  type HotelConfiguration,
  type HotelRatePlan,
} from "../hotel-inventory/model.js";
import { hotelSetupValidationIssues } from "../services/hotel-setup.policy.js";
import { readRecord, structureOf } from "../services/hotel-setup.service.js";
import { requireHotelInventoryActor, withHotelInventoryTransaction } from "./access.js";
import {
  HotelInventoryPersistenceError,
  type HotelInventoryActor,
  type HotelInventoryPromotionInput,
  type HotelInventoryPromotionResult,
} from "./model.js";
import { readInventoryInTransaction } from "./repository.js";

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Local input budgets, not a declaration of a provider's contractual limits.
const MAX_RATE_PLANS = 200;
const MAX_CATEGORIES = 100;
const MAX_ROOMS = 500;
const MAX_INPUT_BYTES = 256 * 1024;
const compareText = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const fail = (status: number, code: string): never => {
  throw new HotelInventoryPersistenceError(status, code);
};
const invalid = (): never => fail(400, "HOTEL_INVENTORY_PROMOTION_INPUT_INVALID");

function object(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  const result = value as Record<string, unknown>;
  if (Object.keys(result).some(key => !required.includes(key) && !optional.includes(key)) ||
      required.some(key => !Object.hasOwn(result, key))) return invalid();
  return result;
}

function identifier(value: unknown): string {
  if (typeof value !== "string" || !ID.test(value)) return invalid();
  return value;
}

function uuid(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) return invalid();
  return value.toLowerCase();
}

function title(value: unknown): string {
  if (typeof value !== "string" || value.length > 200 || /[\u0000-\u001f\u007f]/u.test(value)) return invalid();
  const result = value.normalize("NFC").trim().replace(/\s+/gu, " ");
  if (!result || result.length > 200) return invalid();
  return result;
}

function list(value: unknown, maximum: number): unknown[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > maximum) return invalid();
  return value;
}

function mappingInput(value: unknown): HotelChannexMapping {
  const mapping = object(value, ["propertyId", "roomTypes", "ratePlans"]);
  const roomTypes = list(mapping.roomTypes, MAX_CATEGORIES).map(value => {
    const item = object(value, ["categoryId", "roomTypeId", "propertyId"]);
    return { categoryId: identifier(item.categoryId), roomTypeId: uuid(item.roomTypeId), propertyId: uuid(item.propertyId) };
  }).sort((a, b) => compareText(a.categoryId, b.categoryId));
  const ratePlans = list(mapping.ratePlans, MAX_RATE_PLANS).map(value => {
    const item = object(value, ["ratePlanId", "externalRatePlanId", "propertyId", "roomTypeId"]);
    return { ratePlanId: identifier(item.ratePlanId), externalRatePlanId: uuid(item.externalRatePlanId),
      propertyId: uuid(item.propertyId), roomTypeId: uuid(item.roomTypeId) };
  }).sort((a, b) => compareText(a.ratePlanId, b.ratePlanId));
  return { propertyId: uuid(mapping.propertyId), roomTypes, ratePlans };
}

/** Canonical values are copied before the first await. A caller cannot change
 * the fingerprint or stored configuration by mutating the original input. */
function promotionInput(raw: unknown): HotelInventoryPromotionInput {
  const input = object(raw, ["requestId", "expectedSetupVersion", "currency", "ratePlans"], ["channexMapping"]);
  if (typeof input.expectedSetupVersion !== "number" || !Number.isSafeInteger(input.expectedSetupVersion) ||
      input.expectedSetupVersion < 1 || input.expectedSetupVersion >= 2_147_483_647 ||
      typeof input.currency !== "string" || !/^[A-Z]{3}$/.test(input.currency)) return invalid();
  const ratePlans: HotelRatePlan[] = list(input.ratePlans, MAX_RATE_PLANS).map((value): HotelRatePlan => {
    const plan = object(value, ["id", "categoryId", "title", "sellMode", "occupancy"]);
    if (plan.sellMode !== "per_room" || typeof plan.occupancy !== "number" ||
        !Number.isSafeInteger(plan.occupancy) || plan.occupancy < 1 || plan.occupancy > 50) return invalid();
    return { id: identifier(plan.id), categoryId: identifier(plan.categoryId), title: title(plan.title),
      sellMode: "per_room", occupancy: plan.occupancy };
  }).sort((a, b) => compareText(a.id, b.id));
  const parsed: HotelInventoryPromotionInput = {
    requestId: identifier(input.requestId), expectedSetupVersion: input.expectedSetupVersion,
    currency: input.currency, ratePlans,
    ...(input.channexMapping === undefined ? {} : { channexMapping: mappingInput(input.channexMapping) }),
  };
  if (Buffer.byteLength(JSON.stringify(parsed), "utf8") > MAX_INPUT_BYTES) return invalid();
  return parsed;
}

/** Promote one immutable initial operational configuration. This does not open
 * sales, create provider resources, modify the draft or activate billing. */
export async function promoteHotelInventory(
  db: PrismaClient,
  actor: HotelInventoryActor,
  rawHotelId: string,
  rawInput: unknown,
): Promise<HotelInventoryPromotionResult> {
  const hotelId = identifier(rawHotelId);
  const input = promotionInput(rawInput);
  const actorSnapshot: HotelInventoryActor = { id: actor?.id, role: actor?.role, orgId: actor?.orgId };
  return withHotelInventoryTransaction(db, async tx => {
    const manager = await requireHotelInventoryActor(tx, actorSnapshot, undefined, true);
    const locked = await tx.$queryRaw<Array<{ id: string; organizationId: string }>>(Prisma.sql`
      SELECT "id", "organizationId" FROM "HotelSetup" WHERE "id" = ${hotelId} FOR UPDATE`);
    const parent = locked[0];
    if (!parent) return fail(404, "HOTEL_INVENTORY_SETUP_NOT_FOUND");
    const scope = { organizationId: parent.organizationId, hotelId: parent.id };
    const fingerprint = createHash("sha256").update(JSON.stringify({ actorId: manager.id, scope, input })).digest("hex");
    const existing = await tx.$queryRaw<Array<{ promotionRequestId: string; promotionFingerprint: string }>>(Prisma.sql`
      SELECT "promotionRequestId", "promotionFingerprint" FROM "HotelInventory"
      WHERE "organizationId" = ${scope.organizationId} AND "hotelId" = ${scope.hotelId}`);
    const prior = existing[0];
    if (prior) {
      if (prior.promotionRequestId !== input.requestId) return fail(409, "HOTEL_INVENTORY_ALREADY_PROMOTED");
      if (prior.promotionFingerprint !== fingerprint) return fail(409, "HOTEL_INVENTORY_PROMOTION_REQUEST_CONFLICT");
      // Replay precedes checking today's draft: the original operation remains
      // valid, while the returned inventory includes every later booking.
      return { ...await readInventoryInTransaction(tx, scope, "UPDATE"), replayed: true };
    }

    // Existing draft edits lock the parent before replacing child rows. Reading
    // after our parent lock observes a complete, committed structure.
    const setup = await readRecord(tx, scope.hotelId);
    if (setup.version !== input.expectedSetupVersion) return fail(409, "HOTEL_INVENTORY_SETUP_VERSION_CONFLICT");
    if (setup.status !== "PENDING_CONNECTIONS" || hotelSetupValidationIssues(structureOf(setup)).length ||
        !setup.timezone || setup.categories.length > MAX_CATEGORIES || setup.rooms.length > MAX_ROOMS) {
      return fail(409, "HOTEL_INVENTORY_SETUP_INCOMPLETE");
    }
    const configuration: HotelConfiguration = {
      schemaVersion: 1, version: 1, scope, title: setup.name, propertyType: "hotel",
      currency: input.currency, timezone: setup.timezone,
      categories: setup.categories.map(category => ({ id: category.key, title: category.name,
        maxOccupancy: category.capacity })).sort((a, b) => compareText(a.id, b.id)),
      rooms: setup.rooms.map(room => ({ id: room.key, categoryId: room.categoryKey,
        label: room.label })).sort((a, b) => compareText(a.id, b.id)),
      ratePlans: input.ratePlans,
      ...(input.channexMapping ? { channexMapping: input.channexMapping } : {}),
    };
    try { validateHotelConfiguration(configuration); }
    catch (error) {
      if (error instanceof HotelInventoryError) throw new HotelInventoryPersistenceError(400, error.code);
      throw error;
    }

    // The unique index arbitrates concurrent claims from different hotels.
    // Target this constraint explicitly instead of parsing database messages.
    const inserted = await tx.$executeRaw(Prisma.sql`INSERT INTO "HotelInventory" (
      "organizationId", "hotelId", "configuration", "configurationVersion", "sourceSetupVersion",
      "inventoryRevision", "blocks", "promotionRequestId", "promotionFingerprint", "promotedByUserId",
      "channexPropertyId", "createdAt", "updatedAt"
    ) VALUES (
      ${scope.organizationId}, ${scope.hotelId}, ${JSON.stringify(configuration)}::jsonb, 1, ${setup.version},
      0, '[]'::jsonb, ${input.requestId}, ${fingerprint}, ${manager.id},
      ${configuration.channexMapping?.propertyId ?? null}::uuid, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
    ) ON CONFLICT ("channexPropertyId") DO NOTHING`);
    if (inserted !== 1) return fail(409, "HOTEL_INVENTORY_CHANNEX_PROPERTY_CONFLICT");
    return { ...await readInventoryInTransaction(tx, scope, "UPDATE"), replayed: false };
  });
}
