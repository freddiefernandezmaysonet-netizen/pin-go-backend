-- CreateTable
CREATE TABLE "HotelInventory" (
    "organizationId" TEXT NOT NULL,
    "hotelId" TEXT NOT NULL,
    "configuration" JSONB NOT NULL,
    "configurationVersion" INTEGER NOT NULL,
    "sourceSetupVersion" INTEGER NOT NULL,
    "inventoryRevision" INTEGER NOT NULL DEFAULT 0,
    "blocks" JSONB NOT NULL DEFAULT '[]',
    "promotionRequestId" VARCHAR(128) NOT NULL,
    "promotionFingerprint" VARCHAR(64) NOT NULL,
    "promotedByUserId" TEXT NOT NULL,
    "channexPropertyId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HotelInventory_pkey" PRIMARY KEY ("organizationId","hotelId")
);

-- CreateTable
CREATE TABLE "HotelInventoryBooking" (
    "organizationId" TEXT NOT NULL,
    "hotelId" TEXT NOT NULL,
    "bookingId" VARCHAR(128) NOT NULL,
    "version" INTEGER NOT NULL,
    "source" VARCHAR(16) NOT NULL,
    "status" VARCHAR(16) NOT NULL,
    "rooms" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HotelInventoryBooking_pkey" PRIMARY KEY ("organizationId","hotelId","bookingId")
);

-- CreateTable
CREATE TABLE "HotelInventoryCommand" (
    "organizationId" TEXT NOT NULL,
    "hotelId" TEXT NOT NULL,
    "commandId" VARCHAR(128) NOT NULL,
    "fingerprint" VARCHAR(64) NOT NULL,
    "bookingId" VARCHAR(128) NOT NULL,
    "appliedVersion" INTEGER NOT NULL,
    "stayIds" JSONB NOT NULL,
    "inventoryRevision" INTEGER NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HotelInventoryCommand_pkey" PRIMARY KEY ("organizationId","hotelId","commandId")
);

-- CreateTable
CREATE TABLE "HotelInventoryStayIdentity" (
    "organizationId" TEXT NOT NULL,
    "hotelId" TEXT NOT NULL,
    "stayId" VARCHAR(128) NOT NULL,
    "bookingId" VARCHAR(128) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HotelInventoryStayIdentity_pkey" PRIMARY KEY ("organizationId","hotelId","stayId")
);

-- CreateTable
CREATE TABLE "HotelInventoryIntent" (
    "organizationId" TEXT NOT NULL,
    "hotelId" TEXT NOT NULL,
    "inventoryRevision" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HotelInventoryIntent_pkey" PRIMARY KEY ("organizationId","hotelId","inventoryRevision")
);

-- CreateIndex
CREATE UNIQUE INDEX "HotelInventory_channexPropertyId_key" ON "HotelInventory"("channexPropertyId");

-- CreateIndex
CREATE INDEX "HotelInventoryCommand_organizationId_hotelId_bookingId_idx" ON "HotelInventoryCommand"("organizationId", "hotelId", "bookingId");

-- CreateIndex
CREATE UNIQUE INDEX "HotelInventoryCommand_organizationId_hotelId_inventoryRevis_key" ON "HotelInventoryCommand"("organizationId", "hotelId", "inventoryRevision");

-- CreateIndex
CREATE INDEX "HotelInventoryStayIdentity_organizationId_hotelId_bookingId_idx" ON "HotelInventoryStayIdentity"("organizationId", "hotelId", "bookingId");

-- AddForeignKey
ALTER TABLE "HotelInventory" ADD CONSTRAINT "HotelInventory_organizationId_hotelId_fkey" FOREIGN KEY ("organizationId", "hotelId") REFERENCES "HotelSetup"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "HotelInventory" ADD CONSTRAINT "HotelInventory_promotedByUserId_fkey" FOREIGN KEY ("promotedByUserId") REFERENCES "DashboardUser"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "HotelInventoryBooking" ADD CONSTRAINT "HotelInventoryBooking_organizationId_hotelId_fkey" FOREIGN KEY ("organizationId", "hotelId") REFERENCES "HotelInventory"("organizationId", "hotelId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "HotelInventoryCommand" ADD CONSTRAINT "HotelInventoryCommand_organizationId_hotelId_bookingId_fkey" FOREIGN KEY ("organizationId", "hotelId", "bookingId") REFERENCES "HotelInventoryBooking"("organizationId", "hotelId", "bookingId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "HotelInventoryCommand" ADD CONSTRAINT "HotelInventoryCommand_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "DashboardUser"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "HotelInventoryStayIdentity" ADD CONSTRAINT "HotelInventoryStayIdentity_organizationId_hotelId_bookingI_fkey" FOREIGN KEY ("organizationId", "hotelId", "bookingId") REFERENCES "HotelInventoryBooking"("organizationId", "hotelId", "bookingId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "HotelInventoryIntent" ADD CONSTRAINT "HotelInventoryIntent_organizationId_hotelId_inventoryRevis_fkey" FOREIGN KEY ("organizationId", "hotelId", "inventoryRevision") REFERENCES "HotelInventoryCommand"("organizationId", "hotelId", "inventoryRevision") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Prisma does not express these checks. Keep them in the migration alongside
-- the composite FKs; service validation remains the authority for domain rules.
ALTER TABLE "HotelInventory" ADD CONSTRAINT "HotelInventory_versions_check" CHECK (
    "configurationVersion" >= 1 AND "sourceSetupVersion" >= 1 AND "inventoryRevision" >= 0
);
ALTER TABLE "HotelInventory" ADD CONSTRAINT "HotelInventory_snapshot_check" CHECK ((
    jsonb_typeof("configuration") = 'object'
    AND jsonb_typeof("blocks") = 'array'
    AND "configuration" -> 'schemaVersion' = '1'::jsonb
    AND "configuration" -> 'version' = to_jsonb("configurationVersion")
    AND "configuration" ->> 'propertyType' = 'hotel'
    AND "configuration" #>> '{scope,organizationId}' = "organizationId"
    AND "configuration" #>> '{scope,hotelId}' = "hotelId"
) IS TRUE);
ALTER TABLE "HotelInventory" ADD CONSTRAINT "HotelInventory_mapping_check" CHECK ((
    ("channexPropertyId" IS NULL AND NOT ("configuration" ? 'channexMapping'))
    OR ("channexPropertyId" IS NOT NULL
        AND ("configuration" #>> '{channexMapping,propertyId}')::uuid = "channexPropertyId")
) IS TRUE);
ALTER TABLE "HotelInventory" ADD CONSTRAINT "HotelInventory_promotion_check" CHECK (
    "promotionRequestId" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'
    AND "promotionFingerprint" ~ '^[0-9a-f]{64}$'
);

ALTER TABLE "HotelInventoryBooking" ADD CONSTRAINT "HotelInventoryBooking_state_check" CHECK (
    "version" >= 1 AND "source" IN ('DIRECT', 'OTA') AND "status" IN ('CONFIRMED', 'CANCELLED')
    AND "bookingId" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'
    AND CASE WHEN jsonb_typeof("rooms") = 'array' THEN
        ("status" = 'CONFIRMED' AND jsonb_array_length("rooms") > 0)
        OR ("status" = 'CANCELLED' AND jsonb_array_length("rooms") = 0)
        ELSE FALSE END
);
ALTER TABLE "HotelInventoryCommand" ADD CONSTRAINT "HotelInventoryCommand_state_check" CHECK (
    "appliedVersion" >= 1 AND "inventoryRevision" >= 1
    AND "commandId" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'
    AND "fingerprint" ~ '^[0-9a-f]{64}$'
    AND jsonb_typeof("stayIds") = 'array'
);
ALTER TABLE "HotelInventoryStayIdentity" ADD CONSTRAINT "HotelInventoryStayIdentity_id_check" CHECK (
    "stayId" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'
);
ALTER TABLE "HotelInventoryIntent" ADD CONSTRAINT "HotelInventoryIntent_payload_check" CHECK ((
    "inventoryRevision" >= 1 AND jsonb_typeof("payload") = 'object'
    AND "payload" ->> 'kind' = 'BOOKING_COMMITTED'
    AND "payload" -> 'schemaVersion' = '1'::jsonb
    AND "payload" -> 'inventoryRevision' = to_jsonb("inventoryRevision")
    AND "payload" #>> '{scope,organizationId}' = "organizationId"
    AND "payload" #>> '{scope,hotelId}' = "hotelId"
    AND jsonb_typeof("payload" -> 'affectedInventory') = 'array'
    AND jsonb_typeof("payload" -> 'changedStayIds') = 'array'
    AND jsonb_typeof("payload" -> 'removedStayIds') = 'array'
) IS TRUE);
