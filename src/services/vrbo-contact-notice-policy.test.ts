import assert from "node:assert/strict";
import test from "node:test";
import { readVrboRecipientPolicy, saveVrboRecipientPolicy } from "./vrbo-contact-notice-settings.service";

const orgId = "one";
function fixture() {
  const admin = (id: string, createdAt: number, role = "ADMIN", organizationId = orgId) => ({
    id, createdAt: new Date(createdAt), role, organizationId, isActive: true,
    fullName: id, email: id + "@example.invalid",
  });
  const users = [
    admin("member", 0, "MEMBER"), admin("original", 1), admin("other", 2),
    admin("third", 3, "ORG_ADMIN"), admin("foreign", 0, "ADMIN", "two"),
  ];
  let config: { ownerId: string; recipientIds: string[] } | null = null;
  let writes = 0;
  const db: any = {
    $queryRaw: async () => config ? [config] : [],
    $executeRaw: async (_sql: unknown, organization: string, ownerId: string, extra: { values: string[] }) => {
      assert.equal(organization, orgId); writes += 1; config = { ownerId, recipientIds: extra.values }; return 1;
    },
    $transaction: async (fn: (tx: any) => Promise<unknown>) => fn(db),
    dashboardUser: {
      findMany: async ({ where, take }: any) => users.filter(user =>
        user.organizationId === where.organizationId && where.role.in.includes(user.role)
        && (where.isActive === undefined || user.isActive === where.isActive)
        && (!where.id || where.id.in.includes(user.id)))
        .sort((a, b) => +a.createdAt - +b.createdAt).slice(0, take ?? users.length),
    },
  };
  return { db, users, writes: () => writes };
}

test("without preferences, the oldest administrator receives automatically, not an older member", async () => {
  const { db, writes } = fixture();
  const policy = await readVrboRecipientPolicy(db, orgId, "original");
  assert.equal(policy.defaultSelection, true);
  assert.equal(policy.canEdit, true);
  assert.deepEqual(policy.selectedIds, ["original"]);
  assert.deepEqual((await readVrboRecipientPolicy(db, orgId, "other")).eligible, []);
  assert.equal(writes(), 0);
});

test("Admin 1 can persist either person or both and remains in control", async () => {
  const { db, writes } = fixture();
  for (const ids of [["other"], ["original", "other"], ["original"]]) {
    const saved = await saveVrboRecipientPolicy(db, orgId, "original", ids);
    assert.equal(saved.canEdit, true);
    assert.deepEqual(saved.selectedIds, ids);
    assert.deepEqual((await readVrboRecipientPolicy(db, orgId, "original")).selectedIds, ids);
  }
  assert.equal(writes(), 3);
});

test("cross-organization recipients, two other admins, duplicates, and non-Admin 1 writes are rejected", async () => {
  const { db, writes } = fixture();
  for (const ids of [["foreign"], ["member"], ["other", "third"], ["other", "other"], [], ["original", "other", "third"]]) {
    await assert.rejects(saveVrboRecipientPolicy(db, orgId, "original", ids), { status: 422 });
  }
  await assert.rejects(saveVrboRecipientPolicy(db, orgId, "other", ["other"]), { status: 403 });
  assert.equal(writes(), 0);
});

test("inactive default or unavailable explicit recipient does not silently assign somebody else", async () => {
  const { db, users } = fixture();
  users[1].isActive = false;
  assert.equal((await readVrboRecipientPolicy(db, orgId, "other")).status, "NO_ELIGIBLE_RECIPIENT");
  users[1].isActive = true;
  await saveVrboRecipientPolicy(db, orgId, "original", ["other"]);
  users[2].isActive = false;
  const blocked = await readVrboRecipientPolicy(db, orgId, "original");
  assert.equal(blocked.status, "NO_ELIGIBLE_RECIPIENT");
  assert.equal(blocked.unavailableSelection, true);
  assert.equal(blocked.canEdit, true);
});
