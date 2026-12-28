import { DashboardUserRole, type Prisma } from "@prisma/client";

const organizationAdminRoles: DashboardUserRole[] = [
  DashboardUserRole.ADMIN, DashboardUserRole.ORG_ADMIN,
];

export function firstOrganizationAdmins(db: Prisma.TransactionClient, organizationId: string, take = 2) {
  return db.dashboardUser.findMany({
    where: { organizationId, role: { in: organizationAdminRoles } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take,
    select: { id: true, isActive: true, role: true, createdAt: true },
  });
}

type TeamAccount = { role: DashboardUserRole; createdAt: Date };
export function earliestOrganizationAdminAt(users: TeamAccount[]): number | undefined {
  return users.reduce<number | undefined>((first, user) => {
    if (!organizationAdminRoles.includes(user.role)) return first;
    const created = user.createdAt.getTime();
    return first === undefined || created < first ? created : first;
  }, undefined);
}

// On legacy equal timestamps protect every possible original rather than guessing.
export function isProtectedFromTeamDeactivation(user: TeamAccount, earliest: number | undefined) {
  return earliest !== undefined && organizationAdminRoles.includes(user.role) && user.createdAt.getTime() === earliest;
}
