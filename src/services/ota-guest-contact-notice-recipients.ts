import { DashboardUserRole } from "@prisma/client";

// Preserve the existing behavior of non-Vrbo contact notices.
export function otherOtaGuestContactNoticeRecipientWhere(organizationId: string) {
  return { organizationId, isActive: true, role: DashboardUserRole.ORG_ADMIN };
}
