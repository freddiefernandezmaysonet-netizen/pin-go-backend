import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { PrismaClient, type DashboardUserRole } from "@prisma/client";
import {
  createHotelSetup, getHotelSetup, HotelSetupError,
  submitHotelSetupStructure, updateHotelSetup,
} from "../src/services/hotel-setup.service.js";
import {
  createHotelOwnerInvitation, getHotelOwnerAccess, revokeHotelOwnerInvitation,
} from "../src/services/hotel-owner-access.service.js";
import {
  acceptOrganizationOwnerInvitation, inspectOrganizationOwnerInvitation,
  OrganizationInvitationError,
} from "../src/services/branding/organization-invitation.service.js";
import {
  getHotelWorkspaceContext, getOwnerHotel, HotelWorkspaceError, listOwnerHotels,
} from "../src/services/hotel-workspace.service.js";

const databaseUrl = process.env.HOTEL_SETUP_TEST_DATABASE_URL;
const password = "Harbor!57Clouds#26";
type Setup = Awaited<ReturnType<typeof getHotelSetup>>;

function editOf(item: Setup) {
  return { version: item.version, profile: item.profile, categories: item.categories, rooms: item.rooms };
}

function hotelError(status: number, code?: string) {
  return (error: unknown) => error instanceof HotelSetupError && error.status === status && (!code || error.code === code);
}

function invitationError(...codes: string[]) {
  return (error: unknown) => error instanceof OrganizationInvitationError && codes.includes(error.code);
}

function workspaceError(status: number, code: string) {
  return (error: unknown) => error instanceof HotelWorkspaceError && error.status === status && error.code === code;
}

test("managed hotel owners: invitations preserve identity, tenant scope and inactive inventory", {
  skip: !databaseUrl,
  timeout: 90_000,
}, async t => {
  // Deliberately never use DATABASE_URL as a fallback. Only the named disposable
  // localhost database is eligible for these mutation and concurrency checks.
  const url = new URL(databaseUrl!);
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol));
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
  assert.equal(url.pathname, "/pingo_hotel_setup_test");
  const db = new PrismaClient({ datasources: { db: { url: databaseUrl! } } });
  const marker = `hotel-owner-test-${randomUUID()}`;
  const organizationIds = new Set<string>();
  t.after(async () => {
    try {
      const organizations = await db.organization.findMany({
        where: { name: { startsWith: marker } }, select: { id: true },
      });
      organizations.forEach(row => organizationIds.add(row.id));
      const ids = [...organizationIds];
      const setups = await db.hotelSetup.findMany({ where: { organizationId: { in: ids } }, select: { id: true } });
      const setupIds = setups.map(row => row.id);
      await db.organizationInvitation.deleteMany({ where: { organizationId: { in: ids } } });
      await db.hotelSetupActivity.deleteMany({ where: { hotelSetupId: { in: setupIds } } });
      await db.hotelSetupRoom.deleteMany({ where: { hotelSetupId: { in: setupIds } } });
      await db.hotelSetupCategory.deleteMany({ where: { hotelSetupId: { in: setupIds } } });
      await db.hotelSetup.deleteMany({ where: { organizationId: { in: ids } } });
      await db.property.deleteMany({ where: { organizationId: { in: ids } } });
      await db.dashboardUser.deleteMany({ where: { organizationId: { in: ids } } });
      await db.organization.deleteMany({ where: { id: { in: ids } } });
    } finally { await db.$disconnect(); }
  });

  const organization = async (suffix: string) => {
    const row = await db.organization.create({ data: { name: `${marker}-${suffix}` } });
    organizationIds.add(row.id);
    return row;
  };
  const platform = await organization("platform");
  const customer = await organization("customer");
  const other = await organization("other");
  const propertyCustomer = await organization("property-history");
  const uniqueEmail = () => `${randomUUID()}@example.invalid`;
  const user = (organizationId: string, role: DashboardUserRole, extra: { email?: string; isActive?: boolean } = {}) =>
    db.dashboardUser.create({ data: {
      organizationId, email: uniqueEmail(), passwordHash: "unchanged-synthetic-credential", fullName: "Synthetic Account",
      role, ...extra,
    } });
  const admin = await user(platform.id, "PLATFORM_ADMIN");
  const actor = { id: admin.id, role: "PLATFORM_ADMIN" };
  const owner = await user(customer.id, "ORG_ADMIN");
  const ownerActor = { id: owner.id, orgId: customer.id, role: "ORG_ADMIN" };
  const otherOwner = await user(other.id, "ORG_ADMIN");
  const archivedProperty = await db.property.create({ data: {
    organizationId: propertyCustomer.id, name: "Existing archived property", status: "ARCHIVED",
  } });
  const archivedBefore = await db.property.findUniqueOrThrow({ where: { id: archivedProperty.id } });
  const operationalCounts = async () => ({
    properties: await db.property.count(), reservations: await db.reservation.count(),
    locks: await db.lock.count(), access: await db.accessGrant.count(),
    subscriptions: await db.subscription.count(), cards: await db.nfcCard.count(),
    assignments: await db.nfcAssignment.count(), connections: await db.pmsConnection.count(),
    distribution: await db.distributionProperty.count(),
  });
  const baselineCounts = await operationalCounts();
  const organizationBefore = await db.organization.findUniqueOrThrow({ where: { id: customer.id } });

  const hotel = async (options: { organizationId?: string; email?: string; draft?: boolean } = {}) => {
    const categoryKey = randomUUID();
    const created = await createHotelSetup(db, actor, {
      clientRequestId: randomUUID(), organization: { id: options.organizationId ?? customer.id },
      profile: {
        name: `Synthetic Hotel ${randomUUID()}`, address1: "1 Synthetic Street", city: "San Juan", region: "PR",
        country: "Puerto Rico", postalCode: "00901", timezone: "America/Puerto_Rico",
        checkInTime: "15:00", checkOutTime: "11:00", ownerName: "Synthetic Hotel Owner", ownerEmail: options.email ?? uniqueEmail(),
      },
      categories: [{ key: categoryKey, name: "Standard", capacity: 2 }],
      rooms: [{ key: randomUUID(), label: "101", categoryKey, floor: "1" }],
    });
    return options.draft ? created.item : submitHotelSetupStructure(db, actor, created.item.id, { version: created.item.version });
  };
  const issue = (item: Setup) => createHotelOwnerInvitation(db, actor, item.id, { version: item.version });
  const inspect = (token: string) => inspectOrganizationOwnerInvitation({ token }, { db });
  const accept = (token: string) => acceptOrganizationOwnerInvitation({ token, fullName: "Pilot Owner", password }, { db });

  await t.test("only a complete saved pending structure can issue access; unknown recipient fields cannot override it", async () => {
    const item = await hotel({ draft: true });
    assert.equal((await getHotelOwnerAccess(db, actor, item.id)).state, "NOT_READY");
    await assert.rejects(issue(item), hotelError(409, "HOTEL_OWNER_NOT_READY"));
    assert.equal(await db.organizationInvitation.count({ where: { hotelSetupId: item.id } }), 0);
    assert.equal((await getHotelSetup(db, actor, item.id)).version, item.version);
    const incomplete = await updateHotelSetup(db, actor, item.id, { ...editOf(item), rooms: [] });
    // Exercise readiness independently of the status flag, including damaged data.
    await db.hotelSetup.update({ where: { id: item.id }, data: { status: "PENDING_CONNECTIONS" } });
    await assert.rejects(issue(incomplete), hotelError(409, "HOTEL_OWNER_NOT_READY"));
    const ready = await hotel();
    assert.equal((await getHotelOwnerAccess(db, actor, ready.id)).state, "INVITABLE");
    await assert.rejects(createHotelOwnerInvitation(db, actor, ready.id, {
      version: ready.version, email: otherOwner.email, organizationId: other.id, role: "PLATFORM_ADMIN",
    }), hotelError(400, "HOTEL_SETUP_INPUT_INVALID"));
    assert.equal(await db.organizationInvitation.count({ where: { hotelSetupId: ready.id } }), 0);
  });

  await t.test("issuance persists only a token hash, uses saved ownership and records one audit version", async () => {
    const item = await hotel();
    const created = await issue(item);
    assert.match(created.token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(created.access.state, "PENDING");
    assert.equal(created.access.email, item.profile.ownerEmail);
    assert.equal(created.item.version, item.version + 1);
    assert.equal(created.item.status, "PENDING_CONNECTIONS");
    assert.equal(created.item.activity[0]!.action, "OWNER_INVITATION_CREATED");
    assert.equal(created.item.activity[0]!.actorUserId, admin.id);
    const stored = await db.organizationInvitation.findUniqueOrThrow({ where: { id: created.access.invitation!.id } });
    assert.equal(stored.organizationId, customer.id);
    assert.equal(stored.hotelSetupId, item.id);
    assert.equal(stored.email, item.profile.ownerEmail);
    assert.equal(stored.role, "ORG_ADMIN");
    assert.equal(stored.tokenHash, createHash("sha256").update(created.token).digest("hex"));
    assert.notEqual(stored.tokenHash, created.token);
    assert.equal(stored.createdByUserId, admin.id);
    const access = await getHotelOwnerAccess(db, actor, item.id);
    assert.deepEqual(Object.keys(access.invitation!).sort(), ["acceptedAt", "createdAt", "expiresAt", "id", "revokedAt"]);
    assert.ok(!JSON.stringify(access).includes(created.token));
    assert.ok(!JSON.stringify(access).includes(stored.tokenHash));
    const preview = await inspect(created.token);
    assert.deepEqual(preview.hotel, { name: item.profile.name });
    assert.equal(preview.organizationName, customer.name);
    assert.notEqual(preview.ownerEmailHint, item.profile.ownerEmail);
    assert.deepEqual(Object.keys(preview).sort(), ["expiresAt", "hotel", "organizationName", "ownerEmailHint"]);
    assert.equal(await db.dashboardUser.count({ where: { email: stored.email } }), 0);
  });

  await t.test("fresh persisted platform role and active status protect all invitation admin operations", async () => {
    const item = await hotel();
    const inactive = await user(platform.id, "PLATFORM_ADMIN", { isActive: false });
    const deniedActors = [
      { id: owner.id, role: "PLATFORM_ADMIN" }, { id: inactive.id, role: "PLATFORM_ADMIN" },
      { id: "missing-user", role: "PLATFORM_ADMIN" }, { id: admin.id, role: "ORG_ADMIN" },
    ];
    for (const denied of deniedActors) {
      await assert.rejects(getHotelOwnerAccess(db, denied, item.id), hotelError(403));
      await assert.rejects(createHotelOwnerInvitation(db, denied, item.id, { version: item.version }), hotelError(403));
      await assert.rejects(revokeHotelOwnerInvitation(db, denied, item.id, "unreachable", { version: item.version }), hotelError(403));
    }
    await db.dashboardUser.update({ where: { id: admin.id }, data: { role: "MEMBER" } });
    try { await assert.rejects(issue(item), hotelError(403)); }
    finally { await db.dashboardUser.update({ where: { id: admin.id }, data: { role: "PLATFORM_ADMIN" } }); }
    assert.equal(await db.organizationInvitation.count({ where: { hotelSetupId: item.id } }), 0);
  });

  await t.test("simultaneous issuance and stale retries commit exactly one invitation and audit event", async () => {
    const item = await hotel();
    const attempts = await Promise.allSettled([issue(item), issue(item)]);
    const successful = attempts.filter((result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof issue>>> => result.status === "fulfilled");
    const failed = attempts.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    assert.equal(successful.length, 1);
    assert.equal(failed.length, 1);
    assert.ok(hotelError(409, "HOTEL_SETUP_VERSION_CONFLICT")(failed[0]!.reason));
    assert.equal(await db.organizationInvitation.count({ where: { hotelSetupId: item.id } }), 1);
    assert.equal(await db.hotelSetupActivity.count({ where: { hotelSetupId: item.id, action: "OWNER_INVITATION_CREATED" } }), 1);
    assert.equal((await getHotelSetup(db, actor, item.id)).version, item.version + 1);
    await assert.rejects(issue(item), hotelError(409, "HOTEL_SETUP_VERSION_CONFLICT"));
  });

  await t.test("a failed audit write rolls back replacement tokens and contact-change revocation together", async () => {
    const created = await issue(await hotel());
    const invitationBefore = await db.organizationInvitation.findUniqueOrThrow({ where: { id: created.access.invitation!.id } });
    // Reserve the next audit version to force a real unique-constraint failure
    // after the service has already changed the version and invitation rows.
    const blocker = await db.hotelSetupActivity.create({ data: {
      hotelSetupId: created.item.id, version: created.item.version + 1,
      action: "UPDATED", actorUserId: admin.id, actorName: "Rollback test fixture",
    } });
    try {
      await assert.rejects(issue(created.item), hotelError(409, "HOTEL_SETUP_VERSION_CONFLICT"));
      assert.equal(await db.organizationInvitation.count({ where: { hotelSetupId: created.item.id } }), 1);
      assert.deepEqual(await db.organizationInvitation.findUniqueOrThrow({ where: { id: invitationBefore.id } }), invitationBefore);
      assert.equal((await getHotelSetup(db, actor, created.item.id)).version, created.item.version);
      await assert.rejects(updateHotelSetup(db, actor, created.item.id, {
        ...editOf(created.item), profile: { ...created.item.profile, ownerEmail: uniqueEmail() },
      }), (error: unknown) => Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002"));
      const unchanged = await getHotelSetup(db, actor, created.item.id);
      assert.equal(unchanged.profile.ownerEmail, created.item.profile.ownerEmail);
      assert.equal(unchanged.status, "PENDING_CONNECTIONS");
      assert.equal(unchanged.version, created.item.version);
      assert.deepEqual(await db.organizationInvitation.findUniqueOrThrow({ where: { id: invitationBefore.id } }), invitationBefore);
      await inspect(created.token);
    } finally { await db.hotelSetupActivity.delete({ where: { id: blocker.id } }); }
  });

  await t.test("explicit replacement revokes the previous token and revoke is scoped and versioned", async () => {
    const item = await hotel();
    const first = await issue(item);
    const replacement = await issue(first.item);
    assert.notEqual(replacement.token, first.token);
    assert.equal(replacement.item.version, first.item.version + 1);
    assert.ok((await db.organizationInvitation.findUniqueOrThrow({ where: { id: first.access.invitation!.id } })).revokedAt);
    await assert.rejects(inspect(first.token), invitationError("ORGANIZATION_INVITATION_REVOKED"));
    await assert.rejects(accept(first.token), invitationError("ORGANIZATION_INVITATION_REVOKED"));
    await inspect(replacement.token);
    const foreign = await hotel({ organizationId: other.id });
    await assert.rejects(revokeHotelOwnerInvitation(db, actor, foreign.id, replacement.access.invitation!.id, {
      version: foreign.version,
    }), hotelError(404, "HOTEL_OWNER_INVITATION_NOT_FOUND"));
    await assert.rejects(revokeHotelOwnerInvitation(db, actor, item.id, replacement.access.invitation!.id, {
      version: first.item.version,
    }), hotelError(409, "HOTEL_SETUP_VERSION_CONFLICT"));
    assert.equal((await getHotelOwnerAccess(db, actor, item.id)).state, "PENDING");
    const revoked = await revokeHotelOwnerInvitation(db, actor, item.id, replacement.access.invitation!.id, {
      version: replacement.item.version,
    });
    assert.equal(revoked.access.state, "REVOKED");
    assert.equal(revoked.item.version, replacement.item.version + 1);
    assert.equal(revoked.item.activity[0]!.action, "OWNER_INVITATION_REVOKED");
    await assert.rejects(inspect(replacement.token), invitationError("ORGANIZATION_INVITATION_REVOKED"));
    const replay = await revokeHotelOwnerInvitation(db, actor, item.id, replacement.access.invitation!.id, { version: revoked.item.version });
    assert.equal(replay.item.version, revoked.item.version);
    assert.equal(await db.hotelSetupActivity.count({ where: { hotelSetupId: item.id, action: "OWNER_INVITATION_REVOKED" } }), 1);
  });

  await t.test("expired and stale-contact tokens cannot inspect or create an owner", async () => {
    const expired = await issue(await hotel());
    await db.organizationInvitation.update({ where: { id: expired.access.invitation!.id }, data: { expiresAt: new Date(Date.now() - 1_000) } });
    assert.equal((await getHotelOwnerAccess(db, actor, expired.item.id)).state, "EXPIRED");
    await assert.rejects(inspect(expired.token), invitationError("ORGANIZATION_INVITATION_EXPIRED"));
    await assert.rejects(accept(expired.token), invitationError("ORGANIZATION_INVITATION_EXPIRED"));
    const stale = await issue(await hotel());
    // Bypass the normal edit operation to prove acceptance independently rereads
    // the linked contact, even if an old token was not explicitly revoked.
    await db.hotelSetup.update({ where: { id: stale.item.id }, data: { ownerEmail: uniqueEmail() } });
    await assert.rejects(inspect(stale.token), invitationError("ORGANIZATION_INVITATION_HOTEL_CONTACT_CHANGED"));
    await assert.rejects(accept(stale.token), invitationError("ORGANIZATION_INVITATION_HOTEL_CONTACT_CHANGED"));
    assert.equal(await db.dashboardUser.count({ where: { email: { in: [expired.item.profile.ownerEmail!, stale.item.profile.ownerEmail!] } } }), 0);
  });

  await t.test("acceptance establishes the owner's chosen credential once and cannot activate the hotel", async () => {
    const created = await issue(await hotel());
    const accepted = await accept(created.token);
    assert.equal(accepted.user.organizationId, customer.id);
    assert.equal(accepted.user.email, created.item.profile.ownerEmail);
    assert.equal(accepted.user.role, "ORG_ADMIN");
    assert.equal(accepted.user.tokenVersion, 1);
    assert.equal(accepted.user.isActive, true);
    assert.deepEqual(Object.keys(accepted).sort(), ["invitation", "user"]);
    assert.equal("passwordHash" in accepted.user, false);
    const persisted = await db.dashboardUser.findUniqueOrThrow({ where: { id: accepted.user.id } });
    assert.ok(await bcrypt.compare(password, persisted.passwordHash));
    const consumed = await db.organizationInvitation.findUniqueOrThrow({ where: { id: created.access.invitation!.id } });
    assert.equal(consumed.acceptedUserId, persisted.id);
    assert.ok(consumed.acceptedAt);
    assert.equal(consumed.revokedAt, null);
    assert.equal((await getHotelOwnerAccess(db, actor, created.item.id)).state, "HAS_ACCESS");
    const after = await getHotelSetup(db, actor, created.item.id);
    assert.equal(after.version, created.item.version);
    assert.equal(after.status, "PENDING_CONNECTIONS");
    await assert.rejects(inspect(created.token), invitationError("ORGANIZATION_INVITATION_ALREADY_ACCEPTED"));
    await assert.rejects(accept(created.token), invitationError("ORGANIZATION_INVITATION_ALREADY_ACCEPTED"));
    await assert.rejects(issue(after), hotelError(409, "HOTEL_OWNER_ALREADY_HAS_ACCESS"));
    await assert.rejects(revokeHotelOwnerInvitation(db, actor, after.id, consumed.id, { version: after.version }),
      hotelError(409, "HOTEL_OWNER_INVITATION_ACCEPTED"));
    assert.deepEqual(await db.dashboardUser.findUniqueOrThrow({ where: { id: persisted.id } }), persisted);
  });

  await t.test("simultaneous acceptance consumes the token once and leaves one owner account", async () => {
    const created = await issue(await hotel());
    const attempts = await Promise.allSettled([accept(created.token), accept(created.token)]);
    const succeeded = attempts.filter(result => result.status === "fulfilled");
    const rejected = attempts.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    assert.equal(succeeded.length, 1);
    assert.equal(rejected.length, 1);
    assert.ok(invitationError("ORGANIZATION_INVITATION_ALREADY_ACCEPTED", "ORGANIZATION_INVITATION_EMAIL_REGISTERED", "ORGANIZATION_INVITATION_RETRY_REQUIRED")(rejected[0]!.reason));
    assert.equal(await db.dashboardUser.count({ where: { email: created.item.profile.ownerEmail! } }), 1);
    const invitation = await db.organizationInvitation.findUniqueOrThrow({ where: { id: created.access.invitation!.id } });
    assert.ok(invitation.acceptedUserId);
    assert.ok(invitation.acceptedAt);
  });

  await t.test("revocation during password hashing is rechecked before creating an account", async () => {
    const created = await issue(await hotel());
    let hashingStarted!: () => void;
    let finishHashing!: (hash: string) => void;
    const started = new Promise<void>(resolve => { hashingStarted = resolve; });
    const heldHash = new Promise<string>(resolve => { finishHashing = resolve; });
    const accepting = acceptOrganizationOwnerInvitation({ token: created.token, fullName: "Pilot Owner", password }, {
      db, passwordHasher: async () => { hashingStarted(); return heldHash; },
    });
    const rejected = assert.rejects(accepting, invitationError("ORGANIZATION_INVITATION_REVOKED"));
    await started;
    try {
      await revokeHotelOwnerInvitation(db, actor, created.item.id, created.access.invitation!.id, { version: created.item.version });
    } finally { finishHashing("synthetic-hash-never-persisted"); }
    await rejected;
    assert.equal(await db.dashboardUser.count({ where: { email: created.item.profile.ownerEmail! } }), 0);
  });

  await t.test("editing the contact revokes pending links atomically and never transfers accepted credentials", async () => {
    const pending = await issue(await hotel());
    const changedEmail = uniqueEmail();
    const changed = await updateHotelSetup(db, actor, pending.item.id, {
      ...editOf(pending.item), profile: { ...pending.item.profile, ownerEmail: changedEmail },
    });
    assert.equal(changed.status, "PREPARING");
    assert.equal((await getHotelOwnerAccess(db, actor, changed.id)).state, "NOT_READY");
    assert.ok((await db.organizationInvitation.findUniqueOrThrow({ where: { id: pending.access.invitation!.id } })).revokedAt);
    await assert.rejects(accept(pending.token), invitationError("ORGANIZATION_INVITATION_REVOKED"));
    const ready = await submitHotelSetupStructure(db, actor, changed.id, { version: changed.version });
    const replacement = await issue(ready);
    assert.equal(replacement.access.email, changedEmail);
    const accepted = await accept(replacement.token);
    const ownerBefore = await db.dashboardUser.findUniqueOrThrow({ where: { id: accepted.user.id } });
    const invitationBefore = await db.organizationInvitation.findUniqueOrThrow({ where: { id: replacement.access.invitation!.id } });
    await updateHotelSetup(db, actor, replacement.item.id, {
      ...editOf(replacement.item), profile: { ...replacement.item.profile, ownerEmail: uniqueEmail() },
    });
    assert.deepEqual(await db.dashboardUser.findUniqueOrThrow({ where: { id: accepted.user.id } }), ownerBefore);
    assert.deepEqual(await db.organizationInvitation.findUniqueOrThrow({ where: { id: invitationBefore.id } }), invitationBefore);
  });

  await t.test("existing accounts keep their organization, role, active state and password without implicit promotion", async () => {
    for (const fixture of [
      { organizationId: customer.id, role: "ORG_ADMIN", active: true, state: "HAS_ACCESS", reason: undefined },
      { organizationId: customer.id, role: "ADMIN", active: true, state: "HAS_ACCESS", reason: undefined },
      { organizationId: customer.id, role: "MEMBER", active: true, state: "ACCOUNT_CONFLICT", reason: "ROLE_MISMATCH" },
      { organizationId: customer.id, role: "CLEANER", active: true, state: "ACCOUNT_CONFLICT", reason: "ROLE_MISMATCH" },
      { organizationId: customer.id, role: "ORG_ADMIN", active: false, state: "ACCOUNT_CONFLICT", reason: "INACTIVE" },
      { organizationId: other.id, role: "ORG_ADMIN", active: true, state: "ACCOUNT_CONFLICT", reason: "OTHER_ORGANIZATION" },
    ] as const) {
      const email = uniqueEmail();
      // Include a legacy mixed-case stored address to prevent case-only duplicate accounts.
      const existing = await user(fixture.organizationId, fixture.role, { email: email.toUpperCase(), isActive: fixture.active });
      const item = await hotel({ email });
      const access = await getHotelOwnerAccess(db, actor, item.id);
      assert.equal(access.state, fixture.state);
      assert.equal(access.reason, fixture.reason);
      await assert.rejects(issue(item), hotelError(409, fixture.state === "HAS_ACCESS" ? "HOTEL_OWNER_ALREADY_HAS_ACCESS" : "HOTEL_OWNER_ACCOUNT_CONFLICT"));
      assert.equal(await db.organizationInvitation.count({ where: { hotelSetupId: item.id } }), 0);
      assert.equal((await getHotelSetup(db, actor, item.id)).version, item.version);
      assert.deepEqual(await db.dashboardUser.findUniqueOrThrow({ where: { id: existing.id } }), existing);
    }
  });

  await t.test("an account registered after issuance is never overwritten during acceptance", async () => {
    const created = await issue(await hotel());
    const existing = await user(other.id, "MEMBER", { email: created.item.profile.ownerEmail!.toUpperCase() });
    await assert.rejects(accept(created.token), invitationError("ORGANIZATION_INVITATION_EMAIL_REGISTERED"));
    assert.deepEqual(await db.dashboardUser.findUniqueOrThrow({ where: { id: existing.id } }), existing);
    const invitation = await db.organizationInvitation.findUniqueOrThrow({ where: { id: created.access.invitation!.id } });
    assert.equal(invitation.acceptedAt, null);
    assert.equal(invitation.acceptedUserId, null);
  });

  await t.test("the database itself rejects an invitation linking a hotel to another organization", async () => {
    const item = await hotel();
    await assert.rejects(db.organizationInvitation.create({ data: {
      organizationId: other.id, hotelSetupId: item.id, email: uniqueEmail(),
      tokenHash: createHash("sha256").update(randomUUID()).digest("hex"),
      expiresAt: new Date(Date.now() + 60_000), createdByUserId: admin.id,
    } }), (error: unknown) => Boolean(error && typeof error === "object" && "code" in error && error.code === "P2003"));
    assert.equal(await db.organizationInvitation.count({ where: { hotelSetupId: item.id } }), 0);
  });

  await t.test("owner list, detail and cursors are organization scoped and contain no staff or credential metadata", async () => {
    const item = await hotel();
    const foreign = await hotel({ organizationId: other.id });
    const detail = await getOwnerHotel(db, ownerActor, item.id);
    assert.equal(detail.organization.id, customer.id);
    assert.deepEqual(Object.keys(detail).sort(), ["categories", "id", "organization", "profile", "rooms", "status", "updatedAt"]);
    assert.deepEqual(Object.keys(detail.profile).sort(), ["address1", "checkInTime", "checkOutTime", "city", "country", "name", "postalCode", "region", "timezone"]);
    assert.deepEqual(Object.keys(detail.rooms[0]!).sort(), ["categoryKey", "floor", "key", "label"]);
    assert.ok(!JSON.stringify(detail).includes(item.profile.ownerEmail!));
    const first = await listOwnerHotels(db, ownerActor, { limit: "1" });
    assert.equal(first.items.length, 1);
    assert.ok(first.nextCursor);
    assert.deepEqual(Object.keys(first.items[0]!).sort(), ["categoryCount", "id", "name", "roomCount", "status", "updatedAt"]);
    const next = await listOwnerHotels(db, ownerActor, { limit: 1, cursor: first.nextCursor! });
    assert.equal(next.items.length, 1);
    assert.notEqual(next.items[0]!.id, first.items[0]!.id);
    const visible = await listOwnerHotels(db, ownerActor, { limit: 50 });
    assert.ok(visible.items.every(row => row.id !== foreign.id));
    await assert.rejects(getOwnerHotel(db, ownerActor, foreign.id), workspaceError(404, "HOTEL_NOT_FOUND"));
    await assert.rejects(getOwnerHotel(db, ownerActor, "missing-hotel"), workspaceError(404, "HOTEL_NOT_FOUND"));
    await assert.rejects(listOwnerHotels(db, ownerActor, { cursor: foreign.id }), workspaceError(404, "HOTEL_CURSOR_NOT_FOUND"));
    for (const query of [{ organizationId: other.id }, { limit: 51 }, { limit: "1.5" }]) {
      await assert.rejects(listOwnerHotels(db, ownerActor, query), workspaceError(400, "HOTEL_WORKSPACE_INPUT_INVALID"));
    }
    const sameOrgAdmin = await user(customer.id, "ADMIN");
    assert.equal((await getOwnerHotel(db, { id: sameOrgAdmin.id, orgId: customer.id, role: "ADMIN" }, item.id)).id, item.id);
  });

  await t.test("owner reads reject stale roles, deactivation, changed organization and non-owner members", async () => {
    const item = await hotel();
    for (const role of ["MEMBER", "CLEANER", "PLATFORM_ADMIN"] as const) {
      const account = await user(customer.id, role);
      const denied = { id: account.id, orgId: customer.id, role };
      await assert.rejects(listOwnerHotels(db, denied, {}), workspaceError(403, "HOTEL_OWNER_REQUIRED"));
      await assert.rejects(getOwnerHotel(db, denied, item.id), workspaceError(403, "HOTEL_OWNER_REQUIRED"));
    }
    for (const data of [
      { role: "MEMBER" as const }, { isActive: false }, { organizationId: other.id },
    ]) {
      await db.dashboardUser.update({ where: { id: owner.id }, data });
      try {
        await assert.rejects(listOwnerHotels(db, ownerActor, {}), workspaceError(403, "HOTEL_OWNER_REQUIRED"));
        await assert.rejects(getOwnerHotel(db, ownerActor, item.id), workspaceError(403, "HOTEL_OWNER_REQUIRED"));
      } finally {
        await db.dashboardUser.update({ where: { id: owner.id }, data: { role: "ORG_ADMIN", isActive: true, organizationId: customer.id } });
      }
    }
    await assert.rejects(getOwnerHotel(db, { id: otherOwner.id, orgId: customer.id, role: "ORG_ADMIN" }, item.id), workspaceError(403, "HOTEL_OWNER_REQUIRED"));
    await assert.rejects(getOwnerHotel(db, { ...ownerActor, role: "ADMIN" }, item.id), workspaceError(403, "HOTEL_OWNER_REQUIRED"));
  });

  await t.test("post-login context distinguishes hotel-only organizations from any existing property history", async () => {
    const hotelCount = await db.hotelSetup.count({ where: { organizationId: customer.id } });
    assert.deepEqual(await getHotelWorkspaceContext(db, ownerActor), { mode: "HOTEL_ONLY", hotelCount });
    assert.equal(await getHotelWorkspaceContext(db, { orgId: platform.id, role: "ORG_ADMIN" }), null);
    for (const role of ["MEMBER", "CLEANER", "PLATFORM_ADMIN"]) {
      assert.equal(await getHotelWorkspaceContext(db, { orgId: customer.id, role }), null);
    }
    assert.equal(await getHotelWorkspaceContext(db, { orgId: propertyCustomer.id, role: "ADMIN" }), null);
    await hotel({ organizationId: propertyCustomer.id });
    assert.deepEqual(await getHotelWorkspaceContext(db, { orgId: propertyCustomer.id, role: "ADMIN" }), { mode: "MIXED", hotelCount: 1 });
  });

  await t.test("owner access never creates live inventory, access grants, billing or provider connections", async () => {
    assert.deepEqual(await operationalCounts(), baselineCounts);
    assert.deepEqual(await db.property.findUniqueOrThrow({ where: { id: archivedProperty.id } }), archivedBefore);
    assert.deepEqual(await db.organization.findUniqueOrThrow({ where: { id: customer.id } }), organizationBefore);
    const setups = await db.hotelSetup.findMany({ where: { organizationId: { in: [...organizationIds] } }, select: { status: true } });
    assert.ok(setups.every(row => ["PREPARING", "PENDING_CONNECTIONS"].includes(row.status)));
  });
});
