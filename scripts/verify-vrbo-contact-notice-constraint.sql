BEGIN;
INSERT INTO "Organization" ("id", "name", "createdAt", "updatedAt")
VALUES ('vrbo-review-org', 'Vrbo review fixture', NOW(), NOW());
INSERT INTO "DashboardUser" ("id", "organizationId", "email", "passwordHash", "updatedAt")
VALUES ('vrbo-review-owner', 'vrbo-review-org', 'vrbo-review-owner@example.invalid', 'fixture-only', NOW());
INSERT INTO "VrboContactNoticeSettings" ("organizationId", "ownerId")
VALUES ('vrbo-review-org', 'vrbo-review-owner');
DO $check$
BEGIN
  IF (SELECT "recipientIds" FROM "VrboContactNoticeSettings"
      WHERE "organizationId" = 'vrbo-review-org') IS DISTINCT FROM ARRAY[]::TEXT[]
  THEN RAISE EXCEPTION 'Titular only must default to no additional recipient'; END IF;
  UPDATE "VrboContactNoticeSettings" SET "recipientIds" = ARRAY['extra-1']
  WHERE "organizationId" = 'vrbo-review-org';
  BEGIN
    UPDATE "VrboContactNoticeSettings" SET "recipientIds" = ARRAY['extra-1', 'extra-2']
    WHERE "organizationId" = 'vrbo-review-org';
    RAISE EXCEPTION 'Accepted two additional recipients';
  EXCEPTION WHEN check_violation THEN
    IF SQLERRM NOT LIKE '%VrboContactNoticeSettings_one_additional%' THEN RAISE; END IF;
  END;
  BEGIN
    UPDATE "VrboContactNoticeSettings" SET "recipientIds" = ARRAY['vrbo-review-owner']
    WHERE "organizationId" = 'vrbo-review-org';
    RAISE EXCEPTION 'Accepted the titular as additional recipient';
  EXCEPTION WHEN check_violation THEN
    IF SQLERRM NOT LIKE '%VrboContactNoticeSettings_one_additional%' THEN RAISE; END IF;
  END;
  IF (SELECT "recipientIds" FROM "VrboContactNoticeSettings"
      WHERE "organizationId" = 'vrbo-review-org') IS DISTINCT FROM ARRAY['extra-1']
  THEN RAISE EXCEPTION 'Rejected update changed the accepted configuration'; END IF;
END;
$check$;
ROLLBACK;
