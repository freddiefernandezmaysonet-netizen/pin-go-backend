import type { Prisma, PrismaClient } from "@prisma/client";
import {
  HotelSetupError, hotelSetupObject, hotelSetupText, hotelSetupValidationIssues, hotelSetupVersion,
} from "./hotel-setup.policy.js";
import {
  itemOf, readRecord, requireActivePlatformAdmin, structureOf, type HotelSetupActor,
} from "./hotel-setup.service.js";
import {
  createOrganizationOwnerInvitationInTransaction, OrganizationInvitationError,
} from "./branding/organization-invitation.service.js";

type Db = PrismaClient | Prisma.TransactionClient;
type Setup = Awaited<ReturnType<typeof readRecord>>;
type Invitation = {
  id: string; expiresAt: Date; createdAt: Date; acceptedAt: Date | null; revokedAt: Date | null;
};
export type HotelOwnerAccess = {
  state: "NOT_READY" | "INVITABLE" | "PENDING" | "EXPIRED" | "REVOKED" | "HAS_ACCESS" | "ACCOUNT_CONFLICT";
  email: string | null;
  reason?: "OTHER_ORGANIZATION" | "INACTIVE" | "ROLE_MISMATCH";
  invitation?: Invitation;
};

const invitationSelect = { id: true, expiresAt: true, createdAt: true, acceptedAt: true, revokedAt: true } as const;

async function accessFor(db: Db, setup: Setup): Promise<HotelOwnerAccess> {
  const email = setup.ownerEmail;
  if (!email) return { state: "NOT_READY", email: null };
  // Case-insensitive lookup also protects older accounts whose email predates
  // normalization. A contact address never becomes an authorization identity.
  const existing = await db.dashboardUser.findFirst({
    where: { email: { equals: email, mode: "insensitive" } },
    select: { organizationId: true, role: true, isActive: true },
  });
  if (existing) {
    if (existing.organizationId !== setup.organizationId) return { state: "ACCOUNT_CONFLICT", email, reason: "OTHER_ORGANIZATION" };
    if (!existing.isActive) return { state: "ACCOUNT_CONFLICT", email, reason: "INACTIVE" };
    if (!["ORG_ADMIN", "ADMIN"].includes(existing.role)) return { state: "ACCOUNT_CONFLICT", email, reason: "ROLE_MISMATCH" };
    return { state: "HAS_ACCESS", email };
  }
  const invitation = await db.organizationInvitation.findFirst({
    where: { hotelSetupId: setup.id, organizationId: setup.organizationId, email },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: invitationSelect,
  });
  if (invitation && !invitation.acceptedAt) {
    if (invitation.revokedAt) return { state: "REVOKED", email, invitation };
    if (invitation.expiresAt.getTime() <= Date.now()) return { state: "EXPIRED", email, invitation };
    return { state: "PENDING", email, invitation };
  }
  return {
    state: setup.status === "PENDING_CONNECTIONS" && !hotelSetupValidationIssues(structureOf(setup)).length ? "INVITABLE" : "NOT_READY",
    email,
  };
}

function currentVersion(raw: unknown): number {
  return hotelSetupVersion(hotelSetupObject(raw, ["version"]).version);
}

function versionConflict(): never {
  throw new HotelSetupError(409, "HOTEL_SETUP_VERSION_CONFLICT", "La preparación cambió. Recarga el hotel antes de continuar.");
}

function translateConflict(error: unknown): never {
  if (error instanceof OrganizationInvitationError) {
    if (error.code === "ORGANIZATION_INVITATION_EMAIL_REGISTERED") {
      throw new HotelSetupError(409, "HOTEL_OWNER_ACCOUNT_CONFLICT", "El correo ya pertenece a una cuenta. Recarga el estado de acceso para revisarla.");
    }
    if (error.code === "ORGANIZATION_INVITATION_RETRY_REQUIRED") versionConflict();
  }
  if (error && typeof error === "object" && "code" in error && ["P2002", "P2034"].includes(String(error.code))) versionConflict();
  throw error;
}

export async function getHotelOwnerAccess(db: PrismaClient, actor: HotelSetupActor, rawId: string) {
  await requireActivePlatformAdmin(db, actor);
  const setup = await readRecord(db, hotelSetupText(rawId, "id", 128));
  return accessFor(db, setup);
}

export async function createHotelOwnerInvitation(db: PrismaClient, actor: HotelSetupActor, rawId: string, raw: unknown) {
  await requireActivePlatformAdmin(db, actor);
  const id = hotelSetupText(rawId, "id", 128), version = currentVersion(raw);
  try {
    return await db.$transaction(async tx => {
      const manager = await requireActivePlatformAdmin(tx, actor);
      const setup = await readRecord(tx, id);
      if (setup.version !== version) versionConflict();
      const issues = hotelSetupValidationIssues(structureOf(setup));
      if (setup.status !== "PENDING_CONNECTIONS" || issues.length || !setup.ownerEmail) {
        throw new HotelSetupError(409, "HOTEL_OWNER_NOT_READY", "Guarda y completa la estructura antes de preparar el acceso del propietario.", issues);
      }
      const access = await accessFor(tx, setup);
      if (access.state === "HAS_ACCESS") {
        throw new HotelSetupError(409, "HOTEL_OWNER_ALREADY_HAS_ACCESS", "El propietario ya tiene acceso a esta cuenta. Debe usar su inicio de sesión existente.");
      }
      if (access.state === "ACCOUNT_CONFLICT") {
        throw new HotelSetupError(409, "HOTEL_OWNER_ACCOUNT_CONFLICT", "El correo está asociado a otra cuenta o a un usuario que requiere revisión.");
      }
      const claim = await tx.hotelSetup.updateMany({
        where: { id, version }, data: { version: { increment: 1 }, updatedByUserId: manager.id },
      });
      if (claim.count !== 1) versionConflict();
      const created = await createOrganizationOwnerInvitationInTransaction(tx, {
        actor: { userId: manager.id }, organizationId: setup.organizationId,
        email: setup.ownerEmail, hotelSetupId: setup.id,
      });
      await tx.hotelSetupActivity.create({ data: {
        hotelSetupId: id, version: version + 1, action: "OWNER_INVITATION_CREATED",
        actorUserId: manager.id, actorName: manager.name,
      } });
      const current = await readRecord(tx, id);
      return { item: itemOf(current), access: await accessFor(tx, current), token: created.token };
    }, { isolationLevel: "Serializable" });
  } catch (error) { return translateConflict(error); }
}

export async function revokeHotelOwnerInvitation(db: PrismaClient, actor: HotelSetupActor, rawId: string, rawInvitationId: string, raw: unknown) {
  await requireActivePlatformAdmin(db, actor);
  const id = hotelSetupText(rawId, "id", 128), invitationId = hotelSetupText(rawInvitationId, "invitationId", 128);
  const version = currentVersion(raw);
  try {
    return await db.$transaction(async tx => {
      const manager = await requireActivePlatformAdmin(tx, actor);
      const setup = await readRecord(tx, id);
      if (setup.version !== version) versionConflict();
      const invitation = await tx.organizationInvitation.findFirst({
        where: { id: invitationId, hotelSetupId: id, organizationId: setup.organizationId }, select: invitationSelect,
      });
      if (!invitation) throw new HotelSetupError(404, "HOTEL_OWNER_INVITATION_NOT_FOUND", "No se encontró esa invitación para este hotel.");
      if (invitation.acceptedAt) throw new HotelSetupError(409, "HOTEL_OWNER_INVITATION_ACCEPTED", "La invitación ya fue aceptada. Revocarla no puede retirar una cuenta existente.");
      if (invitation.revokedAt) return { item: itemOf(setup), access: await accessFor(tx, setup) };
      const claim = await tx.hotelSetup.updateMany({
        where: { id, version }, data: { version: { increment: 1 }, updatedByUserId: manager.id },
      });
      if (claim.count !== 1) versionConflict();
      const revoked = await tx.organizationInvitation.updateMany({
        where: { id: invitationId, hotelSetupId: id, organizationId: setup.organizationId, acceptedAt: null, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      if (revoked.count !== 1) versionConflict();
      await tx.hotelSetupActivity.create({ data: {
        hotelSetupId: id, version: version + 1, action: "OWNER_INVITATION_REVOKED",
        actorUserId: manager.id, actorName: manager.name,
      } });
      const current = await readRecord(tx, id);
      return { item: itemOf(current), access: await accessFor(tx, current) };
    }, { isolationLevel: "Serializable" });
  } catch (error) { return translateConflict(error); }
}
