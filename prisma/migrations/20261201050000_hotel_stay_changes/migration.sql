-- CreateTable
CREATE TABLE "HotelStayChange" (
    "organizationId" TEXT NOT NULL,
    "hotelId" TEXT NOT NULL,
    "requestId" VARCHAR(128) NOT NULL,
    "fingerprint" VARCHAR(64) NOT NULL,
    "bookingId" VARCHAR(128) NOT NULL,
    "commandId" VARCHAR(128) NOT NULL,
    "inventoryRevision" INTEGER NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "record" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HotelStayChange_pkey" PRIMARY KEY ("organizationId","hotelId","requestId")
);

-- CreateTable
CREATE TABLE "HotelStayPlan" (
    "organizationId" TEXT NOT NULL,
    "hotelId" TEXT NOT NULL,
    "bookingId" VARCHAR(128) NOT NULL,
    "bookingVersion" INTEGER NOT NULL,
    "inventoryRevision" INTEGER NOT NULL,
    "plan" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HotelStayPlan_pkey" PRIMARY KEY ("organizationId","hotelId","bookingId")
);

-- CreateIndex
CREATE INDEX "HotelStayChange_organizationId_hotelId_bookingId_idx" ON "HotelStayChange"("organizationId", "hotelId", "bookingId");

-- CreateIndex
CREATE UNIQUE INDEX "HotelStayChange_organizationId_hotelId_commandId_key" ON "HotelStayChange"("organizationId", "hotelId", "commandId");

-- CreateIndex
CREATE UNIQUE INDEX "HotelStayChange_organizationId_hotelId_inventoryRevision_key" ON "HotelStayChange"("organizationId", "hotelId", "inventoryRevision");

-- CreateIndex
CREATE UNIQUE INDEX "HotelStayChange_organizationId_hotelId_bookingId_inventoryR_key" ON "HotelStayChange"("organizationId", "hotelId", "bookingId", "inventoryRevision");

-- CreateIndex
CREATE UNIQUE INDEX "HotelStayPlan_organizationId_hotelId_inventoryRevision_key" ON "HotelStayPlan"("organizationId", "hotelId", "inventoryRevision");

-- AddForeignKey
ALTER TABLE "HotelStayChange" ADD CONSTRAINT "HotelStayChange_organizationId_hotelId_bookingId_fkey" FOREIGN KEY ("organizationId", "hotelId", "bookingId") REFERENCES "HotelInventoryBooking"("organizationId", "hotelId", "bookingId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "HotelStayChange" ADD CONSTRAINT "HotelStayChange_organizationId_hotelId_commandId_fkey" FOREIGN KEY ("organizationId", "hotelId", "commandId") REFERENCES "HotelInventoryCommand"("organizationId", "hotelId", "commandId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "HotelStayChange" ADD CONSTRAINT "HotelStayChange_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "DashboardUser"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "HotelStayPlan" ADD CONSTRAINT "HotelStayPlan_organizationId_hotelId_bookingId_fkey" FOREIGN KEY ("organizationId", "hotelId", "bookingId") REFERENCES "HotelInventoryBooking"("organizationId", "hotelId", "bookingId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "HotelStayPlan" ADD CONSTRAINT "HotelStayPlan_organizationId_hotelId_bookingId_inventoryRe_fkey" FOREIGN KEY ("organizationId", "hotelId", "bookingId", "inventoryRevision") REFERENCES "HotelStayChange"("organizationId", "hotelId", "bookingId", "inventoryRevision") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Prisma does not express these checks. Application validation additionally
-- verifies canonical requests, calendar dates, history and room availability.
ALTER TABLE "HotelStayChange" ADD CONSTRAINT "HotelStayChange_identity_check" CHECK (
    "inventoryRevision" >= 1
    AND "requestId" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'
    AND "fingerprint" ~ '^[0-9a-f]{64}$'
);
ALTER TABLE "HotelStayChange" ADD CONSTRAINT "HotelStayChange_record_check" CHECK ((
    jsonb_typeof("record") = 'object'
    AND "record" ->> 'kind' = 'HOTEL_STAY_PLAN_CHANGED'
    AND "record" -> 'schemaVersion' = '1'::jsonb
    AND "record" -> 'scope' = jsonb_build_object('organizationId', "organizationId", 'hotelId', "hotelId")
    AND "record" -> 'inventoryRevision' = to_jsonb("inventoryRevision")
    AND "record" -> 'inventoryCommandId' = to_jsonb("commandId")
    AND "record" -> 'actorUserId' = to_jsonb("actorUserId")
    AND jsonb_typeof("record" -> 'request') = 'object'
    AND "record" #> '{request,requestId}' = to_jsonb("requestId")
    AND "record" #> '{request,bookingId}' = to_jsonb("bookingId")
    AND jsonb_typeof("record" -> 'beforePlan') = 'object'
    AND jsonb_typeof("record" -> 'afterPlan') = 'object'
    AND jsonb_typeof("record" -> 'effectiveLocalDate') = 'string'
    AND "record" ->> 'effectiveLocalDate' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
) IS TRUE);

ALTER TABLE "HotelStayPlan" ADD CONSTRAINT "HotelStayPlan_versions_check" CHECK (
    "bookingVersion" >= 1 AND "inventoryRevision" >= 1
);
ALTER TABLE "HotelStayPlan" ADD CONSTRAINT "HotelStayPlan_snapshot_check" CHECK ((
    jsonb_typeof("plan") = 'object'
    AND "plan" -> 'schemaVersion' = '1'::jsonb
    AND "plan" -> 'scope' = jsonb_build_object('organizationId', "organizationId", 'hotelId', "hotelId")
    AND "plan" -> 'bookingId' = to_jsonb("bookingId")
    AND "plan" -> 'bookingVersion' = to_jsonb("bookingVersion")
    AND jsonb_typeof("plan" -> 'logicalStays') = 'array'
) IS TRUE);
