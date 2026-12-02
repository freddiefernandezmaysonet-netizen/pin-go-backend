ALTER TABLE "PropertyRoomCategory" ADD COLUMN "nightlyRate" DECIMAL(10,2) CHECK ("nightlyRate" > 0);
UPDATE "PropertyRoomCategory" SET "nightlyRate" = 150
WHERE "propertyId" = 'multiroom-lab-parador' AND "name" = 'Suite' AND "nightlyRate" IS NULL;
