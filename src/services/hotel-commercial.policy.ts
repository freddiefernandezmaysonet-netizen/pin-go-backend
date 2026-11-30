import { createHash } from "node:crypto";

export type HotelCommercialIssue = { field: string; code: string; message: string };
export class HotelCommercialError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly issues: HotelCommercialIssue[] = []) {
    super(message); this.name = "HotelCommercialError";
  }
}

export const HOTEL_COMMERCIAL_MAX_MINOR = 99_999_999;
export type HotelCommercialOfferInput = {
  currency: "USD";
  interval: "MONTH" | "YEAR";
  pricingModel: "FIXED" | "BASE_PLUS_ROOMS";
  fixedAmountMinor: number;
  baseAmountMinor: number;
  roomUnitAmountMinor: number;
  roomAllowance: number;
  recurringDiscountMinor: number;
  services: string[];
  oneTimeCharges: { label: string; amountMinor: number }[];
  termsText: string;
  validFrom: string | null;
  expiresAt: string | null;
  taxMode: "UNCONFIRMED" | "NONE" | "AUTOMATIC";
  taxBehavior: "EXCLUSIVE" | "INCLUSIVE";
};
export type HotelCommercialTotals = {
  recurringSubtotalMinor: number;
  recurringAmountMinor: number;
  oneTimeTotalMinor: number;
  initialSubtotalMinor: number;
};
export type HotelCommercialOfferStatus = "DRAFT" | "PUBLISHED" | "ACCEPTED" | "WITHDRAWN" | "SUPERSEDED";
export type HotelCommercialOfferDto = HotelCommercialOfferInput & HotelCommercialTotals & {
  id: string; revision: number; version: number; status: HotelCommercialOfferStatus;
  snapshotHash: string | null; acceptedAt: string | null; publishedAt: string | null;
  createdAt: string; updatedAt: string;
};
export type HotelCommercialContractDto = {
  id: string;
  status: "AWAITING_PAYMENT" | "ACTIVE" | "PAST_DUE" | "CANCELED" | "REQUIRES_REVIEW";
  stripeStatus: string | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  lastInvoiceStatus: string | null;
  latestCheckout: {
    id: string; requestId: string;
    status: "CREATING" | "OPEN" | "COMPLETED" | "EXPIRED" | "REQUIRES_RECONCILIATION";
    expiresAt: string | null;
  } | null;
};
export type HotelCommercialCapabilities = {
  canCreateDraft: boolean; canEditDraft: boolean; canPublish: boolean; canWithdraw: boolean;
  canAccept: boolean; canCheckout: boolean; canPortal: boolean; canReconcile: boolean;
  billingEnabled: boolean; automaticTaxReady: boolean; amendmentsSupported: false;
  blockReason: string | null;
};
export type HotelCommercialDto = {
  hotel: { id: string; name: string; organizationId: string };
  draftOffer?: HotelCommercialOfferDto | null;
  currentOffer: HotelCommercialOfferDto | null;
  acceptedOffer: HotelCommercialOfferDto | null;
  history?: HotelCommercialOfferDto[];
  contract: HotelCommercialContractDto | null;
  capabilities: HotelCommercialCapabilities;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OFFER_FIELDS = ["currency", "interval", "pricingModel", "fixedAmountMinor", "baseAmountMinor", "roomUnitAmountMinor", "roomAllowance", "recurringDiscountMinor", "services", "oneTimeCharges", "termsText", "validFrom", "expiresAt", "taxMode", "taxBehavior"] as const;

function invalid(field: string, message: string, code = "INVALID_VALUE"): never {
  throw new HotelCommercialError(400, "HOTEL_COMMERCIAL_INPUT_INVALID", message, [{ field, code, message }]);
}
export function hotelCommercialObject(value: unknown, fields: readonly string[], path = "body"): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(path, "Se requiere un objeto válido.");
  const result = value as Record<string, unknown>;
  for (const key of Object.keys(result)) if (!fields.includes(key)) invalid(`${path}.${key}`, "Este campo no se puede modificar aquí.", "UNKNOWN_FIELD");
  return result;
}
export function hotelCommercialIdentifier(value: unknown, field = "id"): string {
  if (typeof value !== "string" || !value.trim() || value.length > 128 || /[\u0000-\u0020\u007f]/u.test(value)) invalid(field, "El identificador no es válido.");
  return value;
}
export function hotelCommercialRequestId(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) invalid("requestId", "Se requiere un identificador UUID de solicitud.");
  return value.toLowerCase();
}
export function hotelCommercialVersion(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value >= 2_147_483_647) invalid("version", "Se requiere la versión actual de la oferta.");
  return value;
}
function money(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > HOTEL_COMMERCIAL_MAX_MINOR) invalid(field, "Introduce un importe entero válido en centavos.");
  return value;
}
function text(value: unknown, field: string, max: number, multiline = false): string {
  if (typeof value !== "string" || (multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u : /[\u0000-\u001f\u007f]/u).test(value)) invalid(field, "Introduce un texto válido.");
  const result = value.normalize("NFKC").trim();
  if (result.length > max || (!multiline && !result)) invalid(field, `El texto admite hasta ${max} caracteres.`);
  return result;
}
function date(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) invalid(field, "Usa una fecha ISO con zona horaria.");
  const [year, month, day, hour, minute, second] = value.slice(0, 19).split(/[-T:]/).map(Number);
  const calendar = new Date(Date.UTC(year!, month! - 1, day!));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month! - 1 || calendar.getUTCDate() !== day || hour! > 23 || minute! > 59 || second! > 59) invalid(field, "La fecha no existe en el calendario.");
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.getUTCFullYear() < 2020 || parsed.getUTCFullYear() > 2100) invalid(field, "La fecha no es válida.");
  return parsed.toISOString();
}
export function calculateHotelCommercialTotals(input: Pick<HotelCommercialOfferInput, "pricingModel" | "fixedAmountMinor" | "baseAmountMinor" | "roomUnitAmountMinor" | "roomAllowance" | "recurringDiscountMinor" | "oneTimeCharges">): HotelCommercialTotals {
  const recurringSubtotalMinor = input.pricingModel === "FIXED" ? input.fixedAmountMinor : input.baseAmountMinor + input.roomUnitAmountMinor * input.roomAllowance;
  const recurringAmountMinor = recurringSubtotalMinor - input.recurringDiscountMinor;
  const oneTimeTotalMinor = input.oneTimeCharges.reduce((sum, item) => sum + item.amountMinor, 0);
  const initialSubtotalMinor = recurringAmountMinor + oneTimeTotalMinor;
  if ([recurringSubtotalMinor, recurringAmountMinor, oneTimeTotalMinor, initialSubtotalMinor].some(amount => !Number.isSafeInteger(amount) || amount < 0 || amount > HOTEL_COMMERCIAL_MAX_MINOR)) invalid("offer", "El descuento o el total excede los límites permitidos.");
  return { recurringSubtotalMinor, recurringAmountMinor, oneTimeTotalMinor, initialSubtotalMinor };
}
export function parseHotelCommercialOffer(value: unknown): HotelCommercialOfferInput & HotelCommercialTotals {
  const input = hotelCommercialObject(value, OFFER_FIELDS, "offer");
  if (input.currency !== "USD") invalid("offer.currency", "La primera versión admite USD.");
  if (input.interval !== "MONTH" && input.interval !== "YEAR") invalid("offer.interval", "Selecciona cobro mensual o anual.");
  if (input.pricingModel !== "FIXED" && input.pricingModel !== "BASE_PLUS_ROOMS") invalid("offer.pricingModel", "Selecciona un modelo de precio válido.");
  if (input.taxMode !== "UNCONFIRMED" && input.taxMode !== "NONE" && input.taxMode !== "AUTOMATIC") invalid("offer.taxMode", "Confirma el tratamiento de impuestos.");
  if (input.taxBehavior !== "EXCLUSIVE" && input.taxBehavior !== "INCLUSIVE") invalid("offer.taxBehavior", "Indica si el precio incluye impuestos.");
  if (typeof input.roomAllowance !== "number" || !Number.isInteger(input.roomAllowance) || input.roomAllowance < 0 || input.roomAllowance > 500) invalid("offer.roomAllowance", "Las habitaciones contratadas deben estar entre 0 y 500.");
  if (!Array.isArray(input.services) || input.services.length > 30) invalid("offer.services", "Se admiten hasta 30 servicios.");
  const services = input.services.map((item, i) => text(item, `offer.services[${i}]`, 160));
  if (new Set(services.map(item => item.toLowerCase())).size !== services.length) invalid("offer.services", "Hay servicios repetidos.");
  if (!Array.isArray(input.oneTimeCharges) || input.oneTimeCharges.length > 20) invalid("offer.oneTimeCharges", "Se admiten hasta 20 cargos iniciales.");
  const oneTimeCharges = input.oneTimeCharges.map((item, i) => {
    const row = hotelCommercialObject(item, ["label", "amountMinor"], `offer.oneTimeCharges[${i}]`);
    return { label: text(row.label, `offer.oneTimeCharges[${i}].label`, 120), amountMinor: money(row.amountMinor, `offer.oneTimeCharges[${i}].amountMinor`) };
  });
  const result: HotelCommercialOfferInput = {
    currency: input.currency, interval: input.interval, pricingModel: input.pricingModel,
    fixedAmountMinor: money(input.fixedAmountMinor, "offer.fixedAmountMinor"), baseAmountMinor: money(input.baseAmountMinor, "offer.baseAmountMinor"),
    roomUnitAmountMinor: money(input.roomUnitAmountMinor, "offer.roomUnitAmountMinor"), roomAllowance: input.roomAllowance,
    recurringDiscountMinor: money(input.recurringDiscountMinor, "offer.recurringDiscountMinor"), services, oneTimeCharges,
    termsText: text(input.termsText, "offer.termsText", 12000, true), validFrom: date(input.validFrom, "offer.validFrom"), expiresAt: date(input.expiresAt, "offer.expiresAt"),
    taxMode: input.taxMode, taxBehavior: input.taxBehavior,
  };
  if (result.pricingModel === "FIXED" && (result.baseAmountMinor !== 0 || result.roomUnitAmountMinor !== 0)) invalid("offer.pricingModel", "El precio fijo no debe contener importes por habitación o base.");
  if (result.pricingModel === "BASE_PLUS_ROOMS" && result.fixedAmountMinor !== 0) invalid("offer.fixedAmountMinor", "El precio base por habitaciones no debe contener un importe fijo adicional.");
  if (result.validFrom && result.expiresAt && result.validFrom >= result.expiresAt) invalid("offer.expiresAt", "El vencimiento debe ser posterior a la fecha de disponibilidad.");
  return { ...result, ...calculateHotelCommercialTotals(result) };
}
export function parseHotelCommercialCreate(value: unknown) {
  const body = hotelCommercialObject(value, ["requestId", "offer"]);
  return { requestId: hotelCommercialRequestId(body.requestId), offer: parseHotelCommercialOffer(body.offer) };
}
export function parseHotelCommercialUpdate(value: unknown) {
  const body = hotelCommercialObject(value, ["requestId", "version", "offer"]);
  return { requestId: hotelCommercialRequestId(body.requestId), version: hotelCommercialVersion(body.version), offer: parseHotelCommercialOffer(body.offer) };
}
export function parseHotelCommercialTransition(value: unknown) {
  const body = hotelCommercialObject(value, ["requestId", "version"]);
  return { requestId: hotelCommercialRequestId(body.requestId), version: hotelCommercialVersion(body.version) };
}
export function parseHotelCommercialAcceptance(value: unknown) {
  const body = hotelCommercialObject(value, ["requestId", "offerId", "version", "snapshotHash", "accepted"]);
  if (body.accepted !== true) invalid("accepted", "Debes aceptar las condiciones de esta versión.");
  if (typeof body.snapshotHash !== "string" || !/^[a-f0-9]{64}$/.test(body.snapshotHash)) invalid("snapshotHash", "Se requiere la huella de la oferta mostrada.");
  return { requestId: hotelCommercialRequestId(body.requestId), offerId: hotelCommercialIdentifier(body.offerId, "offerId"), version: hotelCommercialVersion(body.version), snapshotHash: body.snapshotHash, accepted: true as const };
}

export function hotelCommercialFingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export function hotelCommercialOfferSnapshot(offer: HotelCommercialOfferInput & HotelCommercialTotals, identity: { organizationId: string; hotelSetupId: string; offerId: string; revision: number }) {
  return { schemaVersion: 1, ...identity, ...offer };
}
export function hotelCommercialPublicationIssues(offer: HotelCommercialOfferInput & HotelCommercialTotals, now: Date, automaticTaxReady: boolean): HotelCommercialIssue[] {
  const issues: HotelCommercialIssue[] = [];
  const add = (field: string, code: string, message: string) => issues.push({ field, code, message });
  if (offer.recurringAmountMinor < 50) add("offer.recurringAmountMinor", "MINIMUM_AMOUNT", "El importe recurrente debe ser al menos 50 centavos USD.");
  if (offer.roomAllowance < 1) add("offer.roomAllowance", "REQUIRED", "Indica al menos una habitación contratada.");
  if (!offer.services.length) add("offer.services", "REQUIRED", "Indica los servicios incluidos.");
  if (!offer.termsText) add("offer.termsText", "REQUIRED", "Añade las condiciones comerciales.");
  if (offer.taxMode === "UNCONFIRMED") add("offer.taxMode", "TAX_UNCONFIRMED", "Confirma el tratamiento fiscal antes de publicar.");
  if (offer.taxMode === "AUTOMATIC" && !automaticTaxReady) add("offer.taxMode", "TAX_NOT_CONFIGURED", "La configuración de Stripe Tax debe estar preparada antes de publicar.");
  if (offer.expiresAt && new Date(offer.expiresAt) <= now) add("offer.expiresAt", "EXPIRED", "La oferta ya ha vencido.");
  offer.oneTimeCharges.forEach((item, i) => { if (item.amountMinor < 1) add(`offer.oneTimeCharges[${i}].amountMinor`, "MINIMUM_AMOUNT", "El cargo inicial debe ser mayor que cero."); });
  return issues;
}
