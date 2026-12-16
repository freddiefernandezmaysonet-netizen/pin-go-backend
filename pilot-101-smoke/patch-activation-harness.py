from pathlib import Path
import sys

p = Path(sys.argv[1])
s = p.read_text()
point = '  await t.test("host preparation is idempotent and cannot cross organizations", async () => {'
assert s.count(point) == 1
p.write_text(s.replace(point, '''  await t.test("an existing hotel administrator stays untouched if the email is already taken", async () => {
    const adminEmail = `admin-${id}@example.com`;
    const admin = await db.dashboardUser.create({
      data: { email: adminEmail, organizationId: id, role: "ORG_ADMIN", isActive: true, passwordHash: "synthetic-non-login-placeholder" },
    });
    try {
      await assert.rejects(requestCleanerAccount(db, id, id, adminEmail, now), /EMAIL_ALREADY_REGISTERED/);
      const unchanged = await db.dashboardUser.findUniqueOrThrow({ where: { id: admin.id } });
      assert.equal(unchanged.role, "ORG_ADMIN");
      assert.equal(unchanged.isActive, true);
      const staff = await db.staffMember.findUniqueOrThrow({ where: { id } });
      assert.equal(staff.cleanerAccountEmail, null);
      assert.equal(staff.dashboardUserId, null);
      assert.equal(await db.cleanerAccountActivation.count({ where: { staffMemberId: id } }), 0);
    } finally {
      await db.dashboardUser.delete({ where: { id: admin.id } });
    }
  });

''' + point))
