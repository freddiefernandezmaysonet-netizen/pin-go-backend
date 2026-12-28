CREATE TABLE "VrboContactNoticeSettings" (
    "organizationId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "recipientIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    CONSTRAINT "VrboContactNoticeSettings_pkey" PRIMARY KEY ("organizationId"),
    CONSTRAINT "VrboContactNoticeSettings_one_additional"
        CHECK (cardinality("recipientIds") <= 1 AND NOT ("ownerId" = ANY ("recipientIds"))),
    CONSTRAINT "VrboContactNoticeSettings_org_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "VrboContactNoticeSettings_owner_fkey" FOREIGN KEY ("ownerId") REFERENCES "DashboardUser"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
