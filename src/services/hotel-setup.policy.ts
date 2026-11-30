export type HotelSetupIssue = { field: string; code: string; message: string };

export class HotelSetupError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly issues: HotelSetupIssue[] = [],
  ) {
    super(message);
    this.name = "HotelSetupError";
  }
}

export type HotelSetupProfile = {
  name: string;
  address1: string | null;
  city: string | null;
  region: string | null;
  country: string | null;
  postalCode: string | null;
  timezone: string | null;
  checkInTime: string | null;
  checkOutTime: string | null;
  ownerName: string | null;
  ownerEmail: string | null;
};
export type HotelSetupCategoryInput = { key: string; name: string; capacity: number };
export type HotelSetupRoomInput = { key: string; label: string; categoryKey: string; floor: string | null };
export type HotelSetupStructure = {
  profile: HotelSetupProfile;
  categories: HotelSetupCategoryInput[];
  rooms: HotelSetupRoomInput[];
};
export type HotelSetupCreateInput = HotelSetupStructure & {
  clientRequestId: string;
  organization: { id: string } | { name: string };
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROFILE_FIELDS = ["name", "address1", "city", "region", "country", "postalCode", "timezone", "checkInTime", "checkOutTime", "ownerName", "ownerEmail"];

function invalid(field: string, message: string, code = "INVALID_VALUE"): never {
  throw new HotelSetupError(400, "HOTEL_SETUP_INPUT_INVALID", message, [{ field, code, message }]);
}

export function hotelSetupObject(value: unknown, fields: readonly string[], field = "body"): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(field, "Se requiere un objeto válido.");
  const object = value as Record<string, unknown>;
  for (const key of Object.keys(object)) {
    if (!fields.includes(key)) invalid(`${field}.${key}`, "Este campo no se puede modificar aquí.", "UNKNOWN_FIELD");
  }
  return object;
}

export function normalizedHotelText(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/gu, " ");
}

export function hotelSetupText(value: unknown, field: string, max: number, min = 1): string {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/u.test(value)) invalid(field, "Introduce un texto válido en una sola línea.");
  const text = normalizedHotelText(value);
  if (text.length < min || text.length > max) invalid(field, `Debe contener entre ${min} y ${max} caracteres.`);
  return text;
}

function optionalText(value: unknown, field: string, max: number, min = 1): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "string" && !value.trim()) return null;
  return hotelSetupText(value, field, max, min);
}

function uuid(value: unknown, field: string): string {
  if (typeof value !== "string" || !UUID.test(value.trim())) invalid(field, "Se requiere un identificador UUID válido.");
  return value.trim().toLowerCase();
}

export function hotelSetupVersion(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value >= 2_147_483_647) {
    invalid("version", "Se requiere la versión actual del borrador.");
  }
  return value;
}

function profileInput(value: unknown): HotelSetupProfile {
  const p = hotelSetupObject(value, PROFILE_FIELDS, "profile");
  const timezone = optionalText(p.timezone, "profile.timezone", 100);
  if (timezone) {
    // Newer Intl versions also accept offset-only zones; a hotel needs an IANA
    // identifier so its local schedule follows the zone's calendar rules.
    if (!/^[A-Za-z][A-Za-z0-9._+-]*(?:\/[A-Za-z0-9._+-]+)*$/.test(timezone)) invalid("profile.timezone", "Selecciona una zona horaria IANA válida.");
    try { new Intl.DateTimeFormat("en", { timeZone: timezone }).format(0); }
    catch { invalid("profile.timezone", "Selecciona una zona horaria IANA válida."); }
  }
  const time = (key: "checkInTime" | "checkOutTime") => {
    const result = optionalText(p[key], `profile.${key}`, 5);
    if (result && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(result)) invalid(`profile.${key}`, "Usa el formato HH:mm.");
    return result;
  };
  const ownerEmail = optionalText(p.ownerEmail, "profile.ownerEmail", 320)?.toLowerCase() ?? null;
  if (ownerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ownerEmail)) invalid("profile.ownerEmail", "Introduce un correo electrónico válido.");
  return {
    name: hotelSetupText(p.name, "profile.name", 120, 2),
    address1: optionalText(p.address1, "profile.address1", 255),
    city: optionalText(p.city, "profile.city", 100),
    region: optionalText(p.region, "profile.region", 100),
    country: optionalText(p.country, "profile.country", 100),
    postalCode: optionalText(p.postalCode, "profile.postalCode", 32),
    timezone, checkInTime: time("checkInTime"), checkOutTime: time("checkOutTime"),
    ownerName: optionalText(p.ownerName, "profile.ownerName", 120, 2), ownerEmail,
  };
}

function array(value: unknown, field: string, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) invalid(field, `Se admite una lista de hasta ${max} elementos.`);
  return value;
}

export function hotelSetupStructure(value: Record<string, unknown>): HotelSetupStructure {
  const categoryKeys = new Set<string>(), categoryNames = new Set<string>();
  const categories = array(value.categories, "categories", 100).map((entry, index) => {
    const field = `categories[${index}]`;
    const c = hotelSetupObject(entry, ["key", "name", "capacity"], field);
    const key = uuid(c.key, `${field}.key`), name = hotelSetupText(c.name, `${field}.name`, 120);
    if (categoryKeys.has(key) || categoryNames.has(name.toLowerCase())) invalid(field, "La categoría está repetida.", "DUPLICATE");
    if (typeof c.capacity !== "number" || !Number.isInteger(c.capacity) || c.capacity < 1 || c.capacity > 50) invalid(`${field}.capacity`, "La capacidad debe ser un entero entre 1 y 50.");
    categoryKeys.add(key); categoryNames.add(name.toLowerCase());
    return { key, name, capacity: c.capacity };
  });
  const roomKeys = new Set<string>(), labels = new Set<string>();
  const rooms = array(value.rooms, "rooms", 500).map((entry, index) => {
    const field = `rooms[${index}]`;
    const r = hotelSetupObject(entry, ["key", "label", "categoryKey", "floor"], field);
    const key = uuid(r.key, `${field}.key`), label = hotelSetupText(r.label, `${field}.label`, 40);
    const categoryKey = uuid(r.categoryKey, `${field}.categoryKey`);
    if (roomKeys.has(key) || labels.has(label.toLowerCase())) invalid(field, "La habitación está repetida.", "DUPLICATE");
    if (!categoryKeys.has(categoryKey)) invalid(`${field}.categoryKey`, "La categoría debe pertenecer a este borrador.", "CATEGORY_NOT_FOUND");
    roomKeys.add(key); labels.add(label.toLowerCase());
    return { key, label, categoryKey, floor: optionalText(r.floor, `${field}.floor`, 40) };
  });
  return { profile: profileInput(value.profile), categories, rooms };
}

export function parseHotelSetupCreate(value: unknown): HotelSetupCreateInput {
  const body = hotelSetupObject(value, ["clientRequestId", "organization", "profile", "categories", "rooms"]);
  const org = hotelSetupObject(body.organization, ["id", "name"], "organization");
  if (Object.keys(org).length !== 1) invalid("organization", "Selecciona una organización existente o indica el nombre de una nueva.");
  const organization = "id" in org ? { id: hotelSetupText(org.id, "organization.id", 128) }
    : { name: hotelSetupText(org.name, "organization.name", 120, 2) };
  return { clientRequestId: uuid(body.clientRequestId, "clientRequestId"), organization, ...hotelSetupStructure(body) };
}

export function parseHotelSetupUpdate(value: unknown): HotelSetupStructure & { version: number } {
  const body = hotelSetupObject(value, ["version", "profile", "categories", "rooms"]);
  return { version: hotelSetupVersion(body.version), ...hotelSetupStructure(body) };
}

export function hotelSetupValidationIssues(structure: HotelSetupStructure): HotelSetupIssue[] {
  const issues: HotelSetupIssue[] = [];
  for (const key of ["name", "address1", "city", "country", "timezone", "checkInTime", "checkOutTime", "ownerName", "ownerEmail"] as const) {
    if (!structure.profile[key]) issues.push({ field: `profile.${key}`, code: "REQUIRED", message: "Completa este dato antes de pasar a conexiones pendientes." });
  }
  if (!structure.categories.length) issues.push({ field: "categories", code: "REQUIRED", message: "Añade al menos una categoría." });
  if (!structure.rooms.length) issues.push({ field: "rooms", code: "REQUIRED", message: "Añade al menos una habitación física." });
  const occupiedCategories = new Set(structure.rooms.map(room => room.categoryKey));
  structure.categories.forEach((category, index) => {
    if (!occupiedCategories.has(category.key)) issues.push({ field: `categories[${index}]`, code: "ROOMS_REQUIRED", message: "Añade al menos una habitación a esta categoría." });
  });
  return issues;
}
