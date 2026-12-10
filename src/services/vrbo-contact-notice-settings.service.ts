import { DashboardUserRole, Prisma, type PrismaClient } from "@prisma/client";

import { firstOrganizationAdmins } from "./team-admin-one.service";

type Db = Prisma.TransactionClient;
const adminRoles: DashboardUserRole[] = [DashboardUserRole.ADMIN, DashboardUserRole.ORG_ADMIN];
type Settings = { ownerId: string; recipientIds: string[] };
export class VrboNoticeSettingsError extends Error {
  constructor(readonly code: string, readonly status: number) { super(code); }
}

export function isVrboContactSource(source: string | null | undefined) {
  const normalized = (source ?? "").toLowerCase().replace(/[^a-z]/g, "");
  return normalized === "vrbo" || normalized === "homeaway";
}

function eligibleWhere(organizationId: string) {
  return { organizationId, isActive: true, role: { in: adminRoles } };
}

function validEmail(value: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

async function eligibleUsers(db: Db, organizationId: string, ids?: string[]) {
  if (ids?.length === 0) return [];
  const users = await db.dashboardUser.findMany({
    where: { ...eligibleWhere(organizationId), ...(ids ? { id: { in: ids } } : {}) },
    orderBy: [{ fullName: "asc" }, { id: "asc" }],
    select: { id: true, email: true, fullName: true },
  });
  return users.filter(u => validEmail(u.email));
}

function additionalId(config: Settings) {
  return config.recipientIds.find(id => id !== config.ownerId);
}

async function settings(db: Db, orgId: string, lock = false) {
  const rows = await db.$queryRaw<Settings[]>`
    SELECT "ownerId", "recipientIds" FROM "VrboContactNoticeSettings"
    WHERE "organizationId" = ${orgId} ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
  return rows[0] ?? null;
}

export async function readVrboContactNoticeSettings(db: Db, orgId: string, actorId: string) {
  const config = await settings(db, orgId);
  const eligible = await eligibleUsers(db, orgId);
  const valid = new Set(eligible.map(u => u.id));
  const ownerReady = !!config && valid.has(config.ownerId);
  const canEdit = ownerReady && config.ownerId === actorId;
  const extra = ownerReady ? additionalId(config) : undefined;
  return {
    status: !ownerReady ? "OWNER_REQUIRED" : "READY",
    canEdit,
    selectedIds: canEdit && extra && valid.has(extra) ? [extra] : [],
    eligible: canEdit ? eligible.filter(u => u.id !== config.ownerId) : [],
    ...(!config && await isVrboOrganizationAdminOne(db, orgId, actorId)
      ? { initialOwnerChoices: eligible } : {}),
  };
}

// Identify the oldest administrator within the actor’s organization, not the oldest member.
// An inactive first administrator or equal timestamps never transfer authority.
async function isVrboOrganizationAdminOne(db: Db, orgId: string, actorId: string) {
  const first = await firstOrganizationAdmins(db, orgId);
  const [oldest, next] = first;
  return !!oldest && oldest.id === actorId && oldest.isActive && adminRoles.includes(oldest.role)
    && (!next || oldest.createdAt.getTime() !== next.createdAt.getTime());
}

export async function designateVrboContactNoticeOwner(prisma: PrismaClient, actorId: string, orgId: string, ownerId: string) {
  return prisma.$transaction(async db => {
    if (!(await isVrboOrganizationAdminOne(db, orgId, actorId))) {
      throw new VrboNoticeSettingsError("ORGANIZATION_ADMIN_ONE_REQUIRED", 403);
    }
    if (!(await eligibleUsers(db, orgId, [ownerId])).length) {
      throw new VrboNoticeSettingsError("OWNER_NOT_ELIGIBLE", 422);
    }
    const inserted = await db.$executeRaw`INSERT INTO "VrboContactNoticeSettings" ("organizationId", "ownerId")
      VALUES (${orgId}, ${ownerId}) ON CONFLICT ("organizationId") DO NOTHING`;
    if (inserted !== 1) throw new VrboNoticeSettingsError("OWNER_ALREADY_DESIGNATED", 409);
    return readVrboContactNoticeSettings(db, orgId, actorId);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export async function saveVrboContactNoticeRecipients(prisma: PrismaClient, orgId: string, actorId: string, input: unknown) {
  if (!Array.isArray(input) || input.length > 1
      || input.some(v => typeof v !== "string" || !v.trim() || v.length > 128)) {
    throw new VrboNoticeSettingsError("SELECT_ELIGIBLE_RECIPIENTS", 422);
  }
  const ids = input as string[];
  await prisma.$transaction(async db => {
    const config = await settings(db, orgId, true);
    if (config?.ownerId !== actorId || !(await eligibleUsers(db, orgId, [actorId])).length) {
      throw new VrboNoticeSettingsError("DESIGNATED_OWNER_REQUIRED", 403);
    }
    if (ids.includes(actorId) || (await eligibleUsers(db, orgId, ids)).length !== ids.length) {
      throw new VrboNoticeSettingsError("RECIPIENT_NOT_ELIGIBLE", 422);
    }
    await db.$executeRaw`UPDATE "VrboContactNoticeSettings" SET "recipientIds" = ARRAY[${ids[0] ? Prisma.sql`${ids[0]}` : Prisma.empty}]::TEXT[]
      WHERE "organizationId" = ${orgId} AND "ownerId" = ${actorId}`;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  return readVrboContactNoticeSettings(prisma, orgId, actorId);
}

export async function vrboContactNoticeRecipients(db: Db, orgId: string) {
  const config = await settings(db, orgId);
  if (!config) return [];
  const extra = additionalId(config);
  const users = await eligibleUsers(db, orgId, extra ? [config.ownerId, extra] : [config.ownerId]);
  const owner = users.find(u => u.id === config.ownerId);
  if (!owner) return [];
  const additional = users.find(u => u.id === extra && u.email.trim().toLowerCase() !== owner.email.trim().toLowerCase());
  return additional ? [owner, additional] : [owner];
}

/** Coordinate activation across API and the separate notice processes. */
export function vrboRecipientPolicyEnabled() {
  return process.env.VRBO_CONTACT_NOTICE_RECIPIENT_POLICY_V2 === "true";
}

async function adminOne(db: Db, orgId: string) {
  const [first, next] = await firstOrganizationAdmins(db, orgId);
  return first?.isActive && first.createdAt.getTime() !== next?.createdAt.getTime()
    ? first.id : undefined;
}

async function resolveVrboRecipients(db: Db, orgId: string) {
  const [first, config, eligible] = await Promise.all([adminOne(db, orgId), settings(db, orgId), eligibleUsers(db, orgId)]);
  const byId = new Map(eligible.map(u => [u.id, u]));
  const savedIds = config ? [config.ownerId, additionalId(config)].filter((id): id is string => !!id) : [];
  const activeSaved = savedIds.flatMap(id => byId.has(id) ? [byId.get(id)!] : []);
  const fallback = first ? byId.get(first) : undefined;
  const recipients = config ? activeSaved : fallback ? [fallback] : [];
  const seen = new Set<string>();
  return {
    first,
    eligible,
    unavailableSelection: !!config && activeSaved.length !== savedIds.length,
    defaultSelection: !config,
    recipients: recipients.filter(u => {
      const email = u.email.trim().toLowerCase();
      if (seen.has(email)) return false;
      seen.add(email);
      return true;
    }),
  };
}

export async function readVrboRecipientPolicy(db: Db, orgId: string, actorId: string) {
  const result = await resolveVrboRecipients(db, orgId);
  const canEdit = result.first === actorId;
  return {
    status: result.recipients.length ? "READY" as const : "NO_ELIGIBLE_RECIPIENT" as const,
    canEdit,
    defaultSelection: result.defaultSelection,
    unavailableSelection: result.unavailableSelection,
    adminOneId: canEdit ? result.first : undefined,
    selectedIds: canEdit ? result.recipients.map(u => u.id) : [],
    eligible: canEdit ? result.eligible : [],
  };
}

export async function saveVrboRecipientPolicy(prisma: PrismaClient, orgId: string, actorId: string, input: unknown) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 2 ||
      new Set(input).size !== input.length ||
      input.some(id => typeof id !== "string" || !id.trim() || id.length > 128)) {
    throw new VrboNoticeSettingsError("SELECT_ONE_OR_TWO_RECIPIENTS", 422);
  }
  const ids = input as string[];
  try {
    return await prisma.$transaction(async db => {
      if (await adminOne(db, orgId) !== actorId) {
        throw new VrboNoticeSettingsError("ORGANIZATION_ADMIN_ONE_REQUIRED", 403);
      }
      if (ids.length === 2 && !ids.includes(actorId)) {
        throw new VrboNoticeSettingsError("ADMIN_ONE_REQUIRED_FOR_TWO_RECIPIENTS", 422);
      }
      const recipients = await eligibleUsers(db, orgId, ids);
      if (recipients.length !== ids.length || new Set(recipients.map(u => u.email.trim().toLowerCase())).size !== ids.length) {
        throw new VrboNoticeSettingsError("RECIPIENT_NOT_ELIGIBLE", 422);
      }
      // Encode in the existing shape; pre-upgrade notice processes still understand saved choices.
      await db.$executeRaw`INSERT INTO "VrboContactNoticeSettings" ("organizationId", "ownerId", "recipientIds")
        VALUES (${orgId}, ${ids[0]}, ARRAY[${ids[1] ? Prisma.sql`${ids[1]}` : Prisma.empty}]::TEXT[])
        ON CONFLICT ("organizationId") DO UPDATE SET "ownerId" = EXCLUDED."ownerId",
        "recipientIds" = EXCLUDED."recipientIds"`;
      return readVrboRecipientPolicy(db, orgId, actorId);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034") {
      throw new VrboNoticeSettingsError("VRBO_NOTICE_SETTINGS_CONFLICT", 409);
    }
    throw error;
  }
}

export async function resolveVrboNoticeRecipients(db: Db, orgId: string) {
  return vrboRecipientPolicyEnabled() ? (await resolveVrboRecipients(db, orgId)).recipients
    : vrboContactNoticeRecipients(db, orgId);
}
