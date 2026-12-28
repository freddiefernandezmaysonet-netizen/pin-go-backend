import assert from "node:assert/strict";
import test from "node:test";
import {
  isVrboContactSource, readVrboContactNoticeSettings, saveVrboContactNoticeRecipients,
  vrboContactNoticeRecipients, designateVrboContactNoticeOwner,
} from "./vrbo-contact-notice-settings.service";

function fixture(config: { ownerId: string; recipientIds: string[] } | null) {
  const users = [
    { id: "owner", organizationId: "serena", role: "ADMIN", isActive: true, email: "owner@example.test" },
    { id: "second", organizationId: "serena", role: "ORG_ADMIN", isActive: true, email: "selected@example.test" },
    { id: "inactive", organizationId: "serena", role: "ADMIN", isActive: false, email: "inactive@example.test" },
    { id: "member", organizationId: "serena", role: "MEMBER", isActive: true, email: "member@example.test" },
    { id: "external", organizationId: "other", role: "ADMIN", isActive: true, email: "other@example.test" },
  ];
  // Exercise creation order independent of role and array index.
  const createdAt: Record<string, Date> = {
    member: new Date(0), owner: new Date(10), second: new Date(20),
    inactive: new Date(30), external: new Date(0),
  };
  const writes: unknown[] = [];
  const db: any = {
    $queryRaw: async () => config ? [config] : [],
    $executeRaw: async (...args: unknown[]) => { writes.push(args); return 1; },
    $transaction: async (callback: (t: any) => Promise<any>) => callback(db),
    dashboardUser: {
      findMany: async ({ where, take }: any) => users.filter(u => where.organizationId === u.organizationId
        && (where.isActive === undefined || where.isActive === u.isActive) && where.role.in.includes(u.role) && (!where.id || where.id.in.includes(u.id))).map(u => ({ ...u, createdAt: createdAt[u.id] })).sort((a, b) => +a.createdAt - +b.createdAt).slice(0, take ?? users.length),
      findFirst: async ({ where }: any) => users.find(u => u.id === where.id && u.role === where.role && u.isActive === where.isActive),
    },
  };
  return { db, writes, users, createdAt };
}
test("recognizes Vrbo/HomeAway without switching another channel", () => {
  assert.equal(isVrboContactSource("VRBO"), true);
  assert.equal(isVrboContactSource("Home Away"), true);
  assert.equal(isVrboContactSource("Booking.com"), false);
});
test("only the designated owner sees and edits recipient settings", async () => {
  const { db, writes } = fixture({ ownerId: "owner", recipientIds: ["second"] });
  const owner = await readVrboContactNoticeSettings(db, "serena", "owner");
  assert.deepEqual(owner.selectedIds, ["second"]);
  const other = await readVrboContactNoticeSettings(db, "serena", "second");
  assert.equal(other.canEdit, false);
  assert.deepEqual(other.eligible, []);
  await assert.rejects(saveVrboContactNoticeRecipients(db, "serena", "second", ["owner"]), { code: "DESIGNATED_OWNER_REQUIRED" });
  await assert.rejects(designateVrboContactNoticeOwner(db, "second", "serena", "second"), { code: "ORGANIZATION_ADMIN_ONE_REQUIRED" });
  await assert.rejects(saveVrboContactNoticeRecipients(db, "serena", "owner", ["external"]), { code: "RECIPIENT_NOT_ELIGIBLE" });
  await assert.rejects(saveVrboContactNoticeRecipients(db, "serena", "owner", ["inactive"]), { code: "RECIPIENT_NOT_ELIGIBLE" });
  assert.equal(writes.length, 0);
  await assert.rejects(saveVrboContactNoticeRecipients(db, "serena", "owner", ["second", "external"]), { code: "SELECT_ELIGIBLE_RECIPIENTS" });
  await assert.rejects(saveVrboContactNoticeRecipients(db, "serena", "owner", ["owner"]), { code: "RECIPIENT_NOT_ELIGIBLE" });
  await saveVrboContactNoticeRecipients(db, "serena", "owner", ["second"]);
  assert.equal(writes.length, 1);
});
test("always includes the eligible owner and allows at most one eligible extra", async () => {
  const missing = fixture(null).db;
  assert.deepEqual(await vrboContactNoticeRecipients(missing, "serena"), []);
  assert.equal((await readVrboContactNoticeSettings(missing, "serena", "owner")).status, "OWNER_REQUIRED");
  const retired = fixture({ ownerId: "inactive", recipientIds: ["second"] }).db;
  assert.deepEqual(await vrboContactNoticeRecipients(retired, "serena"), []);
  const bad = fixture({ ownerId: "owner", recipientIds: ["inactive", "member", "external"] }).db;
  assert.deepEqual((await vrboContactNoticeRecipients(bad, "serena")).map(u => u.id), ["owner"]);
  assert.equal((await readVrboContactNoticeSettings(bad, "serena", "owner")).status, "READY");
  const valid = fixture({ ownerId: "owner", recipientIds: ["second", "member"] }).db;
  assert.deepEqual((await vrboContactNoticeRecipients(valid, "serena")).map(u => u.id), ["owner", "second"]);
});

test("no additional recipient is valid and can be saved", async () => {
  const { db, writes } = fixture({ ownerId: "owner", recipientIds: [] });
  const read = await saveVrboContactNoticeRecipients(db, "serena", "owner", []);
  assert.equal(writes.length, 1);
  assert.equal(read.status, "READY");
  assert.deepEqual(read.selectedIds, []);
  assert.deepEqual((await vrboContactNoticeRecipients(db, "serena")).map(u => u.id), ["owner"]);
});

test("older member never prevents the first organization admin from designating", async () => {
  const { db } = fixture(null);
  const first = await readVrboContactNoticeSettings(db, "serena", "owner");
  assert.deepEqual(first.initialOwnerChoices?.map(u => u.id), ["owner", "second"]);
  for (const id of ["member", "second", "external"]) {
    assert.equal((await readVrboContactNoticeSettings(db, "serena", id)).initialOwnerChoices, undefined);
  }
});

test("never hands designation to another administrator on inactivity or tied creation dates", async () => {
  const { db, users, createdAt } = fixture(null);
  users[0].isActive = false;
  assert.equal((await readVrboContactNoticeSettings(db, "serena", "second")).initialOwnerChoices, undefined);
  users[0].isActive = true;
  createdAt.second = createdAt.owner;
  for (const id of ["owner", "second"]) {
    assert.equal((await readVrboContactNoticeSettings(db, "serena", id)).initialOwnerChoices, undefined);
  }
});
