import { createHash, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { validatePasswordPolicy } from "../../lib/passwordPolicy.js";
import { prisma } from "../../lib/prisma.js";
import { requireBrandManagerRole } from "./brand-policy.js";

const INVITATION_LIFETIME_MS = 72 * 60 * 60 * 1000;
const INVITATION_TOKEN_BYTES = 32;
const INVITATION_TOKEN_LENGTH = 43;

export type OrganizationInvitationErrorCode =
  | "ORGANIZATION_INVITATION_INPUT_INVALID"
  | "ORGANIZATION_INVITATION_ACTOR_NOT_FOUND"
  | "ORGANIZATION_INVITATION_ACTOR_INACTIVE"
  | "ORGANIZATION_INVITATION_ORGANIZATION_NOT_FOUND"
  | "ORGANIZATION_INVITATION_NOT_FOUND"
  | "ORGANIZATION_INVITATION_ALREADY_ACCEPTED"
  | "ORGANIZATION_INVITATION_REVOKED"
  | "ORGANIZATION_INVITATION_EXPIRED"
  | "ORGANIZATION_INVITATION_ROLE_INVALID"
  | "ORGANIZATION_INVITATION_EMAIL_REGISTERED"
  | "ORGANIZATION_INVITATION_HOTEL_CONTACT_CHANGED"
  | "ORGANIZATION_INVITATION_RETRY_REQUIRED"
  | "ORGANIZATION_INVITATION_PASSWORD_WEAK";

export class OrganizationInvitationError extends Error {
  constructor(
    readonly code: OrganizationInvitationErrorCode,
    message: string,
    readonly context: Readonly<Record<string, unknown>> = {}
  ) {
    super(`${code}: ${message}`);
    this.name = "OrganizationInvitationError";
  }
}

export type OrganizationInvitationActorInput = {
  userId: string;
};

export type CreateOrganizationOwnerInvitationInput = {
  actor: OrganizationInvitationActorInput;
  organizationId: string;
  email: string;
  hotelSetupId?: string;
};

export type AcceptOrganizationOwnerInvitationInput = {
  token: string;
  fullName: string;
  password: string;
};

export type InspectOrganizationOwnerInvitationInput = {
  token: string;
};

export type RevokeOrganizationOwnerInvitationInput = {
  actor: OrganizationInvitationActorInput;
  invitationId: string;
};

export type OrganizationInvitationServiceOptions = {
  db?: typeof prisma;
  now?: () => Date;
  generateToken?: () => string;
  passwordHasher?: (password: string) => Promise<string>;
};

export type OrganizationInvitationTransactionClient = Pick<
  typeof prisma,
  "dashboardUser" | "organization" | "organizationInvitation" | "hotelSetup"
>;

type InvitationAcceptanceRecord = {
  id: string;
  organizationId: string;
  email: string;
  role: "ADMIN" | "MEMBER" | "PLATFORM_ADMIN" | "ORG_ADMIN";
  expiresAt: Date;
  acceptedAt: Date | null;
  revokedAt: Date | null;
  hotelSetupId?: string | null;
  hotelSetup?: {
    id: string;
    organizationId: string;
    name: string;
    ownerEmail: string | null;
  } | null;
  organization: {
    id: string;
    name: string;
  };
};

function invitationTransactionClient(
  transaction: unknown
): OrganizationInvitationTransactionClient {
  return transaction as OrganizationInvitationTransactionClient;
}

function requiredText(
  value: string | null | undefined,
  field: string
): string {
  const normalized = String(value ?? "").trim();
  if (!normalized) {
    throw new OrganizationInvitationError(
      "ORGANIZATION_INVITATION_INPUT_INVALID",
      `${field} is required.`,
      { field }
    );
  }
  return normalized;
}

function normalizeEmail(rawEmail: string): string {
  const email = requiredText(rawEmail, "email").toLowerCase();
  if (
    email.length > 320 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    throw new OrganizationInvitationError(
      "ORGANIZATION_INVITATION_INPUT_INVALID",
      "email must be a valid email address.",
      { field: "email" }
    );
  }
  return email;
}

function normalizeFullName(rawFullName: string): string {
  const fullName = requiredText(rawFullName, "fullName");
  if (
    fullName.length < 2 ||
    fullName.length > 120 ||
    /[\r\n]/.test(fullName)
  ) {
    throw new OrganizationInvitationError(
      "ORGANIZATION_INVITATION_INPUT_INVALID",
      "fullName must contain between 2 and 120 characters on one line.",
      { field: "fullName" }
    );
  }
  return fullName;
}

function generateOrganizationInvitationToken(): string {
  return randomBytes(INVITATION_TOKEN_BYTES).toString("base64url");
}

async function hashOrganizationOwnerPassword(
  password: string
): Promise<string> {
  return bcrypt.hash(String(password ?? "").trim(), 10);
}

function normalizeInvitationToken(rawToken: string): string {
  const token = requiredText(rawToken, "token");
  if (
    token.length !== INVITATION_TOKEN_LENGTH ||
    !/^[A-Za-z0-9_-]+$/.test(token)
  ) {
    throw new OrganizationInvitationError(
      "ORGANIZATION_INVITATION_INPUT_INVALID",
      "The invitation token format is invalid.",
      { field: "token" }
    );
  }
  return token;
}

function hashInvitationToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function rethrowInvitationConflict(error: unknown): never {
  if (error && typeof error === "object" && "code" in error &&
      ["P2002", "P2034"].includes(String(error.code))) {
    throw new OrganizationInvitationError(
      "ORGANIZATION_INVITATION_RETRY_REQUIRED",
      "The invitation changed concurrently. Retry the request."
    );
  }
  throw error;
}

function sameHotelContact(currentEmail: string | null, invitationEmail: string): boolean {
  return currentEmail !== null && currentEmail.trim().normalize("NFKC").toLowerCase() ===
    invitationEmail.trim().normalize("NFKC").toLowerCase();
}

function maskInvitationEmail(email: string): string {
  const separatorIndex = email.lastIndexOf("@");
  if (separatorIndex <= 0 || separatorIndex === email.length - 1) {
    return "***";
  }
  const localPart = email.slice(0, separatorIndex);
  const domain = email.slice(separatorIndex + 1);
  return `${localPart.slice(0, 1)}***@${domain}`;
}

function requireValidGeneratedToken(token: string): string {
  return normalizeInvitationToken(token);
}

async function requireActivePlatformAdmin(
  tx: OrganizationInvitationTransactionClient,
  rawUserId: string
): Promise<string> {
  const userId = requiredText(rawUserId, "actor.userId");
  const actor = await tx.dashboardUser.findUnique({
    where: { id: userId },
    select: {
      id: true,
      role: true,
      isActive: true,
    },
  });

  if (!actor) {
    throw new OrganizationInvitationError(
      "ORGANIZATION_INVITATION_ACTOR_NOT_FOUND",
      "The invitation manager account does not exist.",
      { userId }
    );
  }
  if (!actor.isActive) {
    throw new OrganizationInvitationError(
      "ORGANIZATION_INVITATION_ACTOR_INACTIVE",
      "The invitation manager account is inactive.",
      { userId }
    );
  }

  // CLEANER was added after the branding policy's narrower role type. It has
  // no invitation-management authority and must use the same denial path.
  requireBrandManagerRole(actor.role === "CLEANER" ? null : actor.role);
  return actor.id;
}

function requireOpenOwnerInvitation(
  invitation: InvitationAcceptanceRecord | null,
  now: Date
): InvitationAcceptanceRecord {
  if (!invitation) {
    throw new OrganizationInvitationError(
      "ORGANIZATION_INVITATION_NOT_FOUND",
      "The invitation does not exist."
    );
  }
  if (invitation.acceptedAt) {
    throw new OrganizationInvitationError(
      "ORGANIZATION_INVITATION_ALREADY_ACCEPTED",
      "The invitation has already been accepted.",
      { invitationId: invitation.id }
    );
  }
  if (invitation.revokedAt) {
    throw new OrganizationInvitationError(
      "ORGANIZATION_INVITATION_REVOKED",
      "The invitation has been revoked.",
      { invitationId: invitation.id }
    );
  }
  if (invitation.expiresAt.getTime() <= now.getTime()) {
    throw new OrganizationInvitationError(
      "ORGANIZATION_INVITATION_EXPIRED",
      "The invitation has expired.",
      { invitationId: invitation.id }
    );
  }
  if (invitation.role !== "ORG_ADMIN") {
    throw new OrganizationInvitationError(
      "ORGANIZATION_INVITATION_ROLE_INVALID",
      "The invitation is not an organization-owner invitation.",
      { invitationId: invitation.id, role: invitation.role }
    );
  }

  if (invitation.hotelSetupId && (!invitation.hotelSetup ||
      invitation.hotelSetup.id !== invitation.hotelSetupId ||
      invitation.hotelSetup.organizationId !== invitation.organizationId ||
      !sameHotelContact(invitation.hotelSetup.ownerEmail, invitation.email))) {
    throw new OrganizationInvitationError(
      "ORGANIZATION_INVITATION_HOTEL_CONTACT_CHANGED",
      "The hotel owner contact no longer matches this invitation."
    );
  }

  return invitation;
}

const INVITATION_ACCEPTANCE_SELECT = {
  id: true,
  organizationId: true,
  email: true,
  role: true,
  expiresAt: true,
  acceptedAt: true,
  revokedAt: true,
  hotelSetupId: true,
  hotelSetup: {
    select: { id: true, organizationId: true, name: true, ownerEmail: true },
  },
  organization: {
    select: {
      id: true,
      name: true,
    },
  },
} as const;

function prepareOwnerInvitation(
  input: CreateOrganizationOwnerInvitationInput,
  options: OrganizationInvitationServiceOptions = {}
) {
  const now = options.now ?? (() => new Date());
  const generateToken =
    options.generateToken ?? generateOrganizationInvitationToken;
  const organizationId = requiredText(
    input.organizationId,
    "organizationId"
  );
  const email = normalizeEmail(input.email);
  const hotelSetupId = input.hotelSetupId === undefined ? undefined : requiredText(input.hotelSetupId, "hotelSetupId");
  const token = requireValidGeneratedToken(generateToken());
  const tokenHash = hashInvitationToken(token);
  const createdAt = now();
  const expiresAt = new Date(
    createdAt.getTime() + INVITATION_LIFETIME_MS
  );

  return { organizationId, email, hotelSetupId, token, tokenHash, createdAt, expiresAt };
}

async function createPreparedOwnerInvitation(
  tx: OrganizationInvitationTransactionClient,
  input: CreateOrganizationOwnerInvitationInput,
  prepared: ReturnType<typeof prepareOwnerInvitation>
) {
  const { organizationId, email, hotelSetupId, token, tokenHash, createdAt, expiresAt } = prepared;
  const actorUserId = await requireActivePlatformAdmin(tx, input.actor.userId);
  const organization = await tx.organization.findUnique({
    where: { id: organizationId },
    select: { id: true, name: true },
  });
  if (!organization) {
    throw new OrganizationInvitationError(
      "ORGANIZATION_INVITATION_ORGANIZATION_NOT_FOUND",
      "The organization does not exist.",
      { organizationId }
    );
  }

  if (hotelSetupId) {
    const hotel = await tx.hotelSetup.findUnique({
      where: { id: hotelSetupId },
      select: { organizationId: true, ownerEmail: true },
    });
    if (!hotel || hotel.organizationId !== organizationId || !sameHotelContact(hotel.ownerEmail, email)) {
      throw new OrganizationInvitationError(
        "ORGANIZATION_INVITATION_HOTEL_CONTACT_CHANGED",
        "The hotel owner contact does not match the invitation."
      );
    }
  }

  const existingUser = hotelSetupId
    ? await tx.dashboardUser.findFirst({ where: { email: { equals: email, mode: "insensitive" } }, select: { id: true } })
    : await tx.dashboardUser.findUnique({ where: { email }, select: { id: true } });
  if (existingUser) {
    throw new OrganizationInvitationError(
      "ORGANIZATION_INVITATION_EMAIL_REGISTERED",
      "The invitation email already belongs to a dashboard user.",
      { email }
    );
  }

  await tx.organizationInvitation.updateMany({
    where: { organizationId, email, acceptedAt: null, revokedAt: null },
    data: { revokedAt: createdAt },
  });

  const invitation = await tx.organizationInvitation.create({
    data: {
      organizationId,
      email,
      ...(hotelSetupId ? { hotelSetupId } : {}),
      role: "ORG_ADMIN",
      tokenHash,
      expiresAt,
      createdByUserId: actorUserId,
    },
    select: {
      id: true,
      organizationId: true,
      email: true,
      role: true,
      expiresAt: true,
      createdAt: true,
    },
  });

  return { invitation, token };
}

/** The caller must use a Serializable transaction and handle commit conflicts. */
export async function createOrganizationOwnerInvitationInTransaction(
  tx: OrganizationInvitationTransactionClient,
  input: CreateOrganizationOwnerInvitationInput,
  options: Pick<OrganizationInvitationServiceOptions, "now" | "generateToken"> = {}
) {
  const prepared = prepareOwnerInvitation(input, options);
  return createPreparedOwnerInvitation(tx, input, prepared).catch(rethrowInvitationConflict);
}

export async function createOrganizationOwnerInvitation(
  input: CreateOrganizationOwnerInvitationInput,
  options: OrganizationInvitationServiceOptions = {}
) {
  const db = options.db ?? prisma;
  // Validate and create the opaque token before opening the transaction, as in
  // the existing organization invitation flow. A retry is a new request.
  const prepared = prepareOwnerInvitation(input, options);
  return db.$transaction(
    transaction => createPreparedOwnerInvitation(invitationTransactionClient(transaction), input, prepared),
    { isolationLevel: "Serializable" }
  ).catch(rethrowInvitationConflict);
}

export async function acceptOrganizationOwnerInvitation(
  input: AcceptOrganizationOwnerInvitationInput,
  options: OrganizationInvitationServiceOptions = {}
) {
  const db = options.db ?? prisma;
  const now = options.now ?? (() => new Date());
  const passwordHasher =
    options.passwordHasher ?? hashOrganizationOwnerPassword;
  const token = normalizeInvitationToken(input.token);
  const tokenHash = hashInvitationToken(token);
  const fullName = normalizeFullName(input.fullName);

  const initialInvitation = (await db.organizationInvitation.findUnique({
    where: { tokenHash },
    select: INVITATION_ACCEPTANCE_SELECT,
  })) as InvitationAcceptanceRecord | null;
  const invitation = requireOpenOwnerInvitation(
    initialInvitation,
    now()
  );

  const passwordPolicy = validatePasswordPolicy(input.password, {
    email: invitation.email,
    fullName,
    organizationName: invitation.organization.name,
  });
  if (!passwordPolicy.ok) {
    throw new OrganizationInvitationError(
      "ORGANIZATION_INVITATION_PASSWORD_WEAK",
      "The password does not meet the Pin&Go password policy.",
      { errors: passwordPolicy.errors }
    );
  }
  const passwordHash = await passwordHasher(input.password);

  return db.$transaction(
    async (transaction) => {
      const tx = invitationTransactionClient(transaction);
      const acceptedAt = now();
      const currentInvitation = (await tx.organizationInvitation.findUnique({
        where: { tokenHash },
        select: INVITATION_ACCEPTANCE_SELECT,
      })) as InvitationAcceptanceRecord | null;
      const current = requireOpenOwnerInvitation(
        currentInvitation,
        acceptedAt
      );

      const existingUser = current.hotelSetupId
        ? await tx.dashboardUser.findFirst({ where: { email: { equals: current.email, mode: "insensitive" } }, select: { id: true } })
        : await tx.dashboardUser.findUnique({ where: { email: current.email }, select: { id: true } });
      if (existingUser) {
        throw new OrganizationInvitationError(
          "ORGANIZATION_INVITATION_EMAIL_REGISTERED",
          "The invitation email already belongs to a dashboard user.",
          { email: current.email }
        );
      }

      const user = await tx.dashboardUser.create({
        data: {
          organizationId: current.organizationId,
          email: current.email,
          passwordHash,
          fullName,
          role: "ORG_ADMIN",
          isActive: true,
          tokenVersion: 1,
        },
        select: {
          id: true,
          organizationId: true,
          email: true,
          fullName: true,
          role: true,
          isActive: true,
          tokenVersion: true,
          createdAt: true,
        },
      });

      const consumed = await tx.organizationInvitation.updateMany({
        where: {
          id: current.id,
          tokenHash,
          acceptedAt: null,
          revokedAt: null,
          expiresAt: { gt: acceptedAt },
        },
        data: {
          acceptedAt,
          acceptedUserId: user.id,
        },
      });
      if (consumed.count !== 1) {
        throw new OrganizationInvitationError(
          "ORGANIZATION_INVITATION_ALREADY_ACCEPTED",
          "The invitation could not be consumed exactly once.",
          { invitationId: current.id }
        );
      }

      return {
        user,
        invitation: {
          id: current.id,
          organizationId: current.organizationId,
          acceptedAt,
        },
      };
    },
    { isolationLevel: "Serializable" }
  ).catch(rethrowInvitationConflict);
}

export async function inspectOrganizationOwnerInvitation(
  input: InspectOrganizationOwnerInvitationInput,
  options: OrganizationInvitationServiceOptions = {}
) {
  const db = options.db ?? prisma;
  const now = options.now ?? (() => new Date());
  const token = normalizeInvitationToken(input.token);
  const tokenHash = hashInvitationToken(token);
  const invitation = (await db.organizationInvitation.findUnique({
    where: { tokenHash },
    select: INVITATION_ACCEPTANCE_SELECT,
  })) as InvitationAcceptanceRecord | null;
  const openInvitation = requireOpenOwnerInvitation(invitation, now());

  return {
    organizationName: openInvitation.organization.name,
    ownerEmailHint: maskInvitationEmail(openInvitation.email),
    expiresAt: openInvitation.expiresAt,
    ...(openInvitation.hotelSetupId && openInvitation.hotelSetup
      ? { hotel: { name: openInvitation.hotelSetup.name } } : {}),
  };
}

export async function revokeOrganizationOwnerInvitation(
  input: RevokeOrganizationOwnerInvitationInput,
  options: OrganizationInvitationServiceOptions = {}
) {
  const db = options.db ?? prisma;
  const now = options.now ?? (() => new Date());
  const invitationId = requiredText(input.invitationId, "invitationId");

  return db.$transaction(
    async (transaction) => {
      const tx = invitationTransactionClient(transaction);
      await requireActivePlatformAdmin(tx, input.actor.userId);
      const invitation = await tx.organizationInvitation.findUnique({
        where: { id: invitationId },
        select: {
          id: true,
          acceptedAt: true,
          revokedAt: true,
        },
      });
      if (!invitation) {
        throw new OrganizationInvitationError(
          "ORGANIZATION_INVITATION_NOT_FOUND",
          "The invitation does not exist.",
          { invitationId }
        );
      }
      if (invitation.acceptedAt) {
        throw new OrganizationInvitationError(
          "ORGANIZATION_INVITATION_ALREADY_ACCEPTED",
          "An accepted invitation cannot be revoked.",
          { invitationId }
        );
      }
      if (invitation.revokedAt) return invitation;

      return tx.organizationInvitation.update({
        where: { id: invitation.id },
        data: { revokedAt: now() },
        select: {
          id: true,
          acceptedAt: true,
          revokedAt: true,
        },
      });
    },
    { isolationLevel: "Serializable" }
  ).catch(rethrowInvitationConflict);
}
