import { Prisma, type PrismaClient, type HotelCommercialOffer, type HotelBillingContract, type HotelCheckoutAttempt } from "@prisma/client";
import { requireActivePlatformAdmin, type HotelSetupActor } from "./hotel-setup.service.js";
import { getHotelCommercialBillingCapabilities } from "./hotel-commercial-stripe.config.js";
import {
  HotelCommercialError, hotelCommercialFingerprint, hotelCommercialIdentifier,
  hotelCommercialOfferSnapshot, hotelCommercialPublicationIssues, parseHotelCommercialAcceptance,
  parseHotelCommercialCreate, parseHotelCommercialOffer, parseHotelCommercialTransition, parseHotelCommercialUpdate,
  type HotelCommercialDto, type HotelCommercialOfferDto, type HotelCommercialOfferInput,
  type HotelCommercialTotals,
} from "./hotel-commercial.policy.js";

export { HotelCommercialError } from "./hotel-commercial.policy.js";
export type HotelCommercialDb = PrismaClient | Prisma.TransactionClient;
export type HotelCommercialOwnerActor = { id: string; orgId: string; role?: string };
export type HotelCommercialOptions = {
  now?: () => Date;
  billingEnabled?: boolean;
  automaticTaxReady?: boolean;
  portalConfigured?: boolean;
};
type Hotel = { id: string; name: string; organizationId: string; status: "PREPARING" | "PENDING_CONNECTIONS" };
type Contract = HotelBillingContract & { acceptedOffer: HotelCommercialOffer; checkoutAttempts: HotelCheckoutAttempt[] };
const hotelSelect = { id: true, name: true, organizationId: true, status: true } as const;
const OWNER_ROLES = new Set(["ADMIN", "ORG_ADMIN"]);
const iso = (value: Date | null) => value?.toISOString() ?? null;

function settings(options: HotelCommercialOptions) {
  const configured = getHotelCommercialBillingCapabilities();
  return {
    now: options.now?.() ?? new Date(),
    billingEnabled: options.billingEnabled ?? configured.billingEnabled,
    automaticTaxReady: options.automaticTaxReady ?? configured.automaticTaxReady,
    portalConfigured: options.portalConfigured ?? configured.portalConfigured,
  };
}
export async function requireHotelCommercialOwner(db: HotelCommercialDb, actor: HotelCommercialOwnerActor, rawHotelId: string): Promise<Hotel> {
  if (!actor?.id || !actor.orgId || !actor.role || !OWNER_ROLES.has(actor.role)) {
    throw new HotelCommercialError(403, "HOTEL_OWNER_REQUIRED", "Se requiere acceso de administrador de la organización.");
  }
  const current = await db.dashboardUser.findUnique({ where: { id: actor.id }, select: { id: true, organizationId: true, role: true, isActive: true } });
  if (!current?.isActive || current.organizationId !== actor.orgId || current.role !== actor.role || !OWNER_ROLES.has(current.role)) {
    throw new HotelCommercialError(403, "HOTEL_OWNER_REQUIRED", "La cuenta no tiene acceso a este espacio hotelero.");
  }
  const hotel = await db.hotelSetup.findFirst({ where: { id: hotelCommercialIdentifier(rawHotelId, "hotelId"), organizationId: actor.orgId }, select: hotelSelect });
  if (!hotel) throw new HotelCommercialError(404, "HOTEL_NOT_FOUND", "No se encontró el hotel.");
  return hotel;
}
async function requireAdminHotel(db: HotelCommercialDb, actor: HotelSetupActor, rawHotelId: string): Promise<Hotel> {
  await requireActivePlatformAdmin(db, actor);
  const hotel = await db.hotelSetup.findUnique({ where: { id: hotelCommercialIdentifier(rawHotelId, "hotelId") }, select: hotelSelect });
  if (!hotel) throw new HotelCommercialError(404, "HOTEL_NOT_FOUND", "No se encontró el hotel.");
  return hotel;
}

/** Only these persisted values participate in the legal/pricing snapshot. */
export function hotelCommercialInputOf(row: HotelCommercialOffer): HotelCommercialOfferInput & HotelCommercialTotals {
  return parseHotelCommercialOffer({
    currency: row.currency, interval: row.interval, pricingModel: row.pricingModel,
    fixedAmountMinor: row.fixedAmountMinor, baseAmountMinor: row.baseAmountMinor,
    roomUnitAmountMinor: row.roomUnitAmountMinor, roomAllowance: row.roomAllowance,
    recurringDiscountMinor: row.recurringDiscountMinor, services: row.services,
    oneTimeCharges: row.oneTimeCharges, termsText: row.termsText,
    validFrom: iso(row.validFrom), expiresAt: iso(row.expiresAt), taxMode: row.taxMode, taxBehavior: row.taxBehavior,
  });
}
export function hotelCommercialSnapshotHash(row: HotelCommercialOffer): string {
  return hotelCommercialFingerprint(hotelCommercialOfferSnapshot(hotelCommercialInputOf(row), {
    organizationId: row.organizationId, hotelSetupId: row.hotelSetupId, offerId: row.id, revision: row.revision,
  }));
}
export function hotelCommercialOfferDto(row: HotelCommercialOffer): HotelCommercialOfferDto {
  return { ...hotelCommercialInputOf(row), id: row.id, revision: row.revision, version: row.version,
    status: row.status, snapshotHash: row.snapshotHash, acceptedAt: iso(row.acceptedAt),
    publishedAt: iso(row.publishedAt), createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() };
}
function offerData(input: HotelCommercialOfferInput & HotelCommercialTotals) {
  return { ...input, validFrom: input.validFrom ? new Date(input.validFrom) : null,
    expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
    services: input.services as Prisma.InputJsonValue, oneTimeCharges: input.oneTimeCharges as Prisma.InputJsonValue };
}

async function commercialDto(db: HotelCommercialDb, hotel: Hotel, isAdmin: boolean, options: HotelCommercialOptions): Promise<HotelCommercialDto> {
  const config = settings(options);
  const [offers, contract] = await Promise.all([
    db.hotelCommercialOffer.findMany({ where: { organizationId: hotel.organizationId, hotelSetupId: hotel.id }, orderBy: { revision: "desc" }, take: 50 }),
    db.hotelBillingContract.findUnique({ where: { hotelSetupId: hotel.id }, include: {
      acceptedOffer: true, checkoutAttempts: { orderBy: { createdAt: "desc" }, take: 1 },
    } }),
  ]);
  const draft = offers.find(offer => offer.status === "DRAFT") ?? null;
  const published = offers.find(offer => offer.status === "PUBLISHED") ?? null;
  const accepted = contract?.acceptedOffer ?? null;
  const visible = accepted ?? published;
  const expired = Boolean(visible?.expiresAt && visible.expiresAt <= config.now);
  const tooEarly = Boolean(visible?.validFrom && visible.validFrom > config.now);
  const last = contract?.checkoutAttempts[0] ?? null;
  // A completed attempt without its subscription binding is inconsistent. Only
  // reconciliation can resolve it; never advertise another initial Checkout.
  const checkoutNeedsReconciliation = last?.status === "REQUIRES_RECONCILIATION" || last?.status === "COMPLETED";
  const atRisk = contract?.status === "REQUIRES_REVIEW" || Boolean(contract?.reviewReason);
  const draftValid = draft ? hotelCommercialPublicationIssues(hotelCommercialInputOf(draft), config.now, config.automaticTaxReady).length === 0 : false;
  let blockReason: string | null = null;
  if (isAdmin && contract) blockReason = "AMENDMENT_REQUIRED";
  else if (isAdmin && hotel.status !== "PENDING_CONNECTIONS") blockReason = "HOTEL_STRUCTURE_REQUIRED";
  else if (isAdmin && draft && !draftValid) blockReason = "OFFER_INCOMPLETE";
  else if (!isAdmin && !visible) blockReason = "NO_PUBLISHED_OFFER";
  else if (!isAdmin && atRisk) blockReason = "REQUIRES_REVIEW";
  else if (!isAdmin && contract?.stripeSubscriptionId) blockReason = "SUBSCRIPTION_EXISTS";
  else if (!isAdmin && expired) blockReason = "OFFER_EXPIRED";
  else if (!isAdmin && tooEarly) blockReason = "NOT_YET_AVAILABLE";
  else if (!isAdmin && !config.billingEnabled) blockReason = "BILLING_DISABLED";
  else if (!isAdmin && visible?.taxMode === "AUTOMATIC" && !config.automaticTaxReady) blockReason = "TAX_NOT_CONFIGURED";
  else if (!isAdmin && checkoutNeedsReconciliation) blockReason = "CHECKOUT_RECONCILIATION_REQUIRED";
  else if (!isAdmin && !accepted) blockReason = "ACCEPTANCE_REQUIRED";
  const canCheckout = !isAdmin && Boolean(accepted && contract) && !contract?.stripeSubscriptionId && !atRisk && !expired && !tooEarly &&
    config.billingEnabled && (accepted?.taxMode !== "AUTOMATIC" || config.automaticTaxReady) && !checkoutNeedsReconciliation;
  return {
    hotel: { id: hotel.id, name: hotel.name, organizationId: hotel.organizationId },
    ...(isAdmin ? { draftOffer: draft ? hotelCommercialOfferDto(draft) : null, history: offers.slice(0, 20).map(hotelCommercialOfferDto) } : {}),
    currentOffer: published ? hotelCommercialOfferDto(published) : null,
    acceptedOffer: accepted ? hotelCommercialOfferDto(accepted) : null,
    contract: contract ? {
      id: contract.id, status: contract.status, stripeStatus: contract.stripeStatus,
      currentPeriodStart: iso(contract.currentPeriodStart), currentPeriodEnd: iso(contract.currentPeriodEnd),
      cancelAtPeriodEnd: contract.cancelAtPeriodEnd, lastInvoiceStatus: contract.lastInvoiceStatus,
      latestCheckout: last ? { id: last.id, requestId: last.requestId, status: last.status, expiresAt: iso(last.expiresAt) } : null,
    } : null,
    capabilities: {
      canCreateDraft: isAdmin && !draft, canEditDraft: isAdmin && Boolean(draft),
      canPublish: isAdmin && Boolean(draft) && draftValid && !contract && hotel.status === "PENDING_CONNECTIONS",
      canWithdraw: isAdmin && Boolean(published) && !contract,
      canAccept: !isAdmin && Boolean(published) && !contract && !expired && hotel.status === "PENDING_CONNECTIONS",
      canCheckout, canPortal: !isAdmin && Boolean(contract?.stripeCustomerId && contract?.stripeSubscriptionId) && config.portalConfigured,
      canReconcile: !isAdmin && Boolean(contract && (contract.stripeSubscriptionId || last)),
      billingEnabled: config.billingEnabled, automaticTaxReady: config.automaticTaxReady, amendmentsSupported: false, blockReason,
    },
  };
}
export async function getAdminHotelCommercial(db: PrismaClient, actor: HotelSetupActor, hotelId: string, options: HotelCommercialOptions = {}) {
  return commercialDto(db, await requireAdminHotel(db, actor, hotelId), true, options);
}
export async function getOwnerHotelCommercial(db: PrismaClient, actor: HotelCommercialOwnerActor, hotelId: string, options: HotelCommercialOptions = {}) {
  return commercialDto(db, await requireHotelCommercialOwner(db, actor, hotelId), false, options);
}

function conflict(code = "HOTEL_COMMERCIAL_VERSION_CONFLICT", message = "La oferta cambió. Recarga sus condiciones antes de continuar."): never {
  throw new HotelCommercialError(409, code, message);
}
function retryable(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && ["P2034", "P2002"].includes(error.code);
}
async function transaction<T>(db: PrismaClient, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await db.$transaction(work, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }); }
    catch (error) { if (attempt < 2 && retryable(error)) continue; throw error; }
  }
}
async function priorCommand(db: HotelCommercialDb, hotel: Hotel, actorId: string, requestId: string, action: string, payload: unknown) {
  const fingerprint = hotelCommercialFingerprint({ actorId, action, payload });
  const previous = await db.hotelCommercialCommand.findUnique({ where: { hotelSetupId_requestId: { hotelSetupId: hotel.id, requestId } } });
  if (previous && (previous.organizationId !== hotel.organizationId || previous.actorUserId !== actorId || previous.action !== action || previous.requestFingerprint !== fingerprint)) {
    conflict("HOTEL_COMMERCIAL_REQUEST_CONFLICT", "Esta solicitud ya se usó con otro contenido.");
  }
  return { previous, fingerprint };
}
async function saveCommand(db: HotelCommercialDb, hotel: Hotel, actorId: string, requestId: string, action: string, fingerprint: string, resultOfferId: string) {
  await db.hotelCommercialCommand.create({ data: {
    organizationId: hotel.organizationId, hotelSetupId: hotel.id, actorUserId: actorId,
    requestId, action, requestFingerprint: fingerprint, resultOfferId,
  } });
}
async function findOffer(db: HotelCommercialDb, hotel: Hotel, offerId: string) {
  const offer = await db.hotelCommercialOffer.findFirst({ where: { id: offerId, hotelSetupId: hotel.id, organizationId: hotel.organizationId } });
  if (!offer) throw new HotelCommercialError(404, "HOTEL_COMMERCIAL_OFFER_NOT_FOUND", "No se encontró la oferta.");
  return offer;
}
async function requireNoContract(db: HotelCommercialDb, hotel: Hotel) {
  if (await db.hotelBillingContract.findUnique({ where: { hotelSetupId: hotel.id }, select: { id: true } })) {
    conflict("HOTEL_COMMERCIAL_AMENDMENT_REQUIRED", "Esta oferta ya tiene un contrato aceptado. Los cambios requieren un proceso de modificación comercial.");
  }
}
async function result(db: PrismaClient, actor: HotelSetupActor, hotelId: string, replayed: boolean, options: HotelCommercialOptions) {
  return { commercial: await getAdminHotelCommercial(db, actor, hotelId, options), replayed };
}
export async function createHotelCommercialOffer(db: PrismaClient, actor: HotelSetupActor, hotelId: string, raw: unknown, options: HotelCommercialOptions = {}) {
  await requireAdminHotel(db, actor, hotelId);
  const input = parseHotelCommercialCreate(raw);
  const replayed = await transaction(db, async tx => {
    const hotel = await requireAdminHotel(tx, actor, hotelId);
    const command = await priorCommand(tx, hotel, actor.id, input.requestId, "CREATE", input);
    if (command.previous) return true;
    if (await tx.hotelCommercialOffer.findFirst({ where: { hotelSetupId: hotel.id, status: "DRAFT" }, select: { id: true } })) conflict("HOTEL_COMMERCIAL_DRAFT_EXISTS", "Ya existe un borrador comercial para este hotel.");
    const last = await tx.hotelCommercialOffer.findFirst({ where: { hotelSetupId: hotel.id }, orderBy: { revision: "desc" }, select: { revision: true } });
    const offer = await tx.hotelCommercialOffer.create({ data: {
      ...offerData(input.offer), organizationId: hotel.organizationId, hotelSetupId: hotel.id,
      revision: (last?.revision ?? 0) + 1, createdByUserId: actor.id, updatedByUserId: actor.id,
    } });
    await saveCommand(tx, hotel, actor.id, input.requestId, "CREATE", command.fingerprint, offer.id);
    return false;
  });
  return result(db, actor, hotelId, replayed, options);
}
export async function updateHotelCommercialOffer(db: PrismaClient, actor: HotelSetupActor, hotelId: string, rawOfferId: string, raw: unknown, options: HotelCommercialOptions = {}) {
  await requireAdminHotel(db, actor, hotelId);
  const offerId = hotelCommercialIdentifier(rawOfferId, "offerId"), input = parseHotelCommercialUpdate(raw);
  const replayed = await transaction(db, async tx => {
    const hotel = await requireAdminHotel(tx, actor, hotelId);
    const command = await priorCommand(tx, hotel, actor.id, input.requestId, "UPDATE", { offerId, ...input });
    if (command.previous) return true;
    const offer = await findOffer(tx, hotel, offerId);
    if (offer.status !== "DRAFT") conflict("HOTEL_COMMERCIAL_IMMUTABLE", "Una oferta publicada no se puede editar. Crea una nueva revisión.");
    const changed = await tx.hotelCommercialOffer.updateMany({ where: { id: offer.id, version: input.version, status: "DRAFT" }, data: {
      ...offerData(input.offer), updatedByUserId: actor.id, version: { increment: 1 },
    } });
    if (changed.count !== 1) conflict();
    await saveCommand(tx, hotel, actor.id, input.requestId, "UPDATE", command.fingerprint, offer.id);
    return false;
  });
  return result(db, actor, hotelId, replayed, options);
}
export async function publishHotelCommercialOffer(db: PrismaClient, actor: HotelSetupActor, hotelId: string, rawOfferId: string, raw: unknown, options: HotelCommercialOptions = {}) {
  await requireAdminHotel(db, actor, hotelId);
  const offerId = hotelCommercialIdentifier(rawOfferId, "offerId"), input = parseHotelCommercialTransition(raw), config = settings(options);
  const replayed = await transaction(db, async tx => {
    const hotel = await requireAdminHotel(tx, actor, hotelId);
    const command = await priorCommand(tx, hotel, actor.id, input.requestId, "PUBLISH", { offerId, ...input });
    if (command.previous) return true;
    await requireNoContract(tx, hotel);
    if (hotel.status !== "PENDING_CONNECTIONS") conflict("HOTEL_COMMERCIAL_STRUCTURE_REQUIRED", "Completa la preparación del hotel antes de publicar su oferta.");
    const offer = await findOffer(tx, hotel, offerId);
    if (offer.status !== "DRAFT" || offer.version !== input.version) conflict();
    const issues = hotelCommercialPublicationIssues(hotelCommercialInputOf(offer), config.now, config.automaticTaxReady);
    if (issues.length) throw new HotelCommercialError(400, "HOTEL_COMMERCIAL_NOT_READY", "Completa y revisa la oferta antes de publicarla.", issues);
    await tx.hotelCommercialOffer.updateMany({ where: { hotelSetupId: hotel.id, status: "PUBLISHED" }, data: { status: "SUPERSEDED", version: { increment: 1 }, updatedByUserId: actor.id } });
    const changed = await tx.hotelCommercialOffer.updateMany({ where: { id: offer.id, version: input.version, status: "DRAFT" }, data: {
      status: "PUBLISHED", snapshotHash: hotelCommercialSnapshotHash(offer), publishedAt: config.now,
      publishedByUserId: actor.id, updatedByUserId: actor.id, version: { increment: 1 },
    } });
    if (changed.count !== 1) conflict();
    await saveCommand(tx, hotel, actor.id, input.requestId, "PUBLISH", command.fingerprint, offer.id);
    return false;
  });
  return result(db, actor, hotelId, replayed, options);
}
export async function withdrawHotelCommercialOffer(db: PrismaClient, actor: HotelSetupActor, hotelId: string, rawOfferId: string, raw: unknown, options: HotelCommercialOptions = {}) {
  await requireAdminHotel(db, actor, hotelId);
  const offerId = hotelCommercialIdentifier(rawOfferId, "offerId"), input = parseHotelCommercialTransition(raw);
  const replayed = await transaction(db, async tx => {
    const hotel = await requireAdminHotel(tx, actor, hotelId);
    const command = await priorCommand(tx, hotel, actor.id, input.requestId, "WITHDRAW", { offerId, ...input });
    if (command.previous) return true;
    await requireNoContract(tx, hotel);
    const offer = await findOffer(tx, hotel, offerId);
    if (offer.status !== "PUBLISHED") conflict("HOTEL_COMMERCIAL_IMMUTABLE", "Solo se puede retirar una oferta publicada que aún no haya sido aceptada.");
    const changed = await tx.hotelCommercialOffer.updateMany({ where: { id: offer.id, version: input.version, status: "PUBLISHED" }, data: {
      status: "WITHDRAWN", updatedByUserId: actor.id, version: { increment: 1 },
    } });
    if (changed.count !== 1) conflict();
    await saveCommand(tx, hotel, actor.id, input.requestId, "WITHDRAW", command.fingerprint, offer.id);
    return false;
  });
  return result(db, actor, hotelId, replayed, options);
}
export async function acceptHotelCommercialOffer(db: PrismaClient, actor: HotelCommercialOwnerActor, hotelId: string, raw: unknown, options: HotelCommercialOptions = {}) {
  await requireHotelCommercialOwner(db, actor, hotelId);
  const input = parseHotelCommercialAcceptance(raw), config = settings(options);
  const replayed = await transaction(db, async tx => {
    const hotel = await requireHotelCommercialOwner(tx, actor, hotelId);
    const command = await priorCommand(tx, hotel, actor.id, input.requestId, "ACCEPT", input);
    if (command.previous) return true;
    const offer = await findOffer(tx, hotel, input.offerId);
    if (offer.status !== "PUBLISHED" || offer.version !== input.version || !offer.snapshotHash || offer.snapshotHash !== input.snapshotHash || hotelCommercialSnapshotHash(offer) !== input.snapshotHash) conflict();
    if (offer.expiresAt && offer.expiresAt <= config.now) conflict("HOTEL_COMMERCIAL_OFFER_EXPIRED", "La oferta ha vencido. Solicita una nueva propuesta.");
    if (hotel.status !== "PENDING_CONNECTIONS") conflict("HOTEL_COMMERCIAL_STRUCTURE_REQUIRED", "La preparación del hotel requiere revisión antes de aceptar.");
    await requireNoContract(tx, hotel);
    const changed = await tx.hotelCommercialOffer.updateMany({ where: { id: offer.id, status: "PUBLISHED", version: input.version, snapshotHash: input.snapshotHash }, data: {
      status: "ACCEPTED", acceptedAt: config.now, acceptedByUserId: actor.id, updatedByUserId: actor.id, version: { increment: 1 },
    } });
    if (changed.count !== 1) conflict();
    await tx.hotelBillingContract.create({ data: { organizationId: hotel.organizationId, hotelSetupId: hotel.id, acceptedOfferId: offer.id } });
    await saveCommand(tx, hotel, actor.id, input.requestId, "ACCEPT", command.fingerprint, offer.id);
    return false;
  });
  return { commercial: await getOwnerHotelCommercial(db, actor, hotelId, options), replayed };
}
