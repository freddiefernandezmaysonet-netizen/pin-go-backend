-- Invitation acceptance creates an organization administrator. The optional
-- hotel association records the invitation's source without changing existing
-- invitations, customer passwords, sessions or operational hotel state.
ALTER TYPE "HotelSetupActivityAction" ADD VALUE 'OWNER_INVITATION_CREATED';
ALTER TYPE "HotelSetupActivityAction" ADD VALUE 'OWNER_INVITATION_REVOKED';

ALTER TABLE "OrganizationInvitation" ADD COLUMN "hotelSetupId" TEXT;

CREATE UNIQUE INDEX "HotelSetup_organizationId_id_key"
  ON "HotelSetup"("organizationId", "id");
CREATE INDEX "OrganizationInvitation_hotelSetupId_createdAt_idx"
  ON "OrganizationInvitation"("hotelSetupId", "createdAt");

ALTER TABLE "OrganizationInvitation"
  ADD CONSTRAINT "OrganizationInvitation_organizationId_hotelSetupId_fkey"
  FOREIGN KEY ("organizationId", "hotelSetupId")
  REFERENCES "HotelSetup"("organizationId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
