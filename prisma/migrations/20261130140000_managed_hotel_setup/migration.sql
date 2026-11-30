-- CreateEnum
CREATE TYPE "HotelSetupStatus" AS ENUM ('PREPARING', 'PENDING_CONNECTIONS');

-- CreateEnum
CREATE TYPE "HotelSetupActivityAction" AS ENUM ('CREATED', 'UPDATED', 'STRUCTURE_SUBMITTED');

-- CreateTable
CREATE TABLE "HotelSetup" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "clientRequestId" UUID NOT NULL,
    "requestFingerprint" VARCHAR(64) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "address1" VARCHAR(255),
    "city" VARCHAR(100),
    "region" VARCHAR(100),
    "country" VARCHAR(100),
    "postalCode" VARCHAR(32),
    "timezone" VARCHAR(100),
    "checkInTime" VARCHAR(5),
    "checkOutTime" VARCHAR(5),
    "ownerName" VARCHAR(120),
    "ownerEmail" VARCHAR(320),
    "status" "HotelSetupStatus" NOT NULL DEFAULT 'PREPARING',
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdByUserId" TEXT NOT NULL,
    "updatedByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HotelSetup_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HotelSetupCategory" (
    "id" TEXT NOT NULL,
    "hotelSetupId" TEXT NOT NULL,
    "key" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "nameKey" VARCHAR(240) NOT NULL,
    "capacity" INTEGER NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "HotelSetupCategory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HotelSetupRoom" (
    "id" TEXT NOT NULL,
    "hotelSetupId" TEXT NOT NULL,
    "key" UUID NOT NULL,
    "label" VARCHAR(40) NOT NULL,
    "labelKey" VARCHAR(80) NOT NULL,
    "categoryKey" UUID NOT NULL,
    "floor" VARCHAR(40),
    "position" INTEGER NOT NULL,

    CONSTRAINT "HotelSetupRoom_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HotelSetupActivity" (
    "id" TEXT NOT NULL,
    "hotelSetupId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "action" "HotelSetupActivityAction" NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "actorName" VARCHAR(320) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HotelSetupActivity_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "HotelSetup_clientRequestId_key" ON "HotelSetup"("clientRequestId");

-- CreateIndex
CREATE INDEX "HotelSetup_organizationId_createdAt_idx" ON "HotelSetup"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "HotelSetup_createdAt_id_idx" ON "HotelSetup"("createdAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "HotelSetupCategory_hotelSetupId_key_key" ON "HotelSetupCategory"("hotelSetupId", "key");

-- CreateIndex
CREATE UNIQUE INDEX "HotelSetupCategory_hotelSetupId_nameKey_key" ON "HotelSetupCategory"("hotelSetupId", "nameKey");

-- CreateIndex
CREATE INDEX "HotelSetupRoom_hotelSetupId_categoryKey_idx" ON "HotelSetupRoom"("hotelSetupId", "categoryKey");

-- CreateIndex
CREATE UNIQUE INDEX "HotelSetupRoom_hotelSetupId_key_key" ON "HotelSetupRoom"("hotelSetupId", "key");

-- CreateIndex
CREATE UNIQUE INDEX "HotelSetupRoom_hotelSetupId_labelKey_key" ON "HotelSetupRoom"("hotelSetupId", "labelKey");

-- CreateIndex
CREATE UNIQUE INDEX "HotelSetupActivity_hotelSetupId_version_key" ON "HotelSetupActivity"("hotelSetupId", "version");

-- AddForeignKey
ALTER TABLE "HotelSetup" ADD CONSTRAINT "HotelSetup_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HotelSetup" ADD CONSTRAINT "HotelSetup_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "DashboardUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HotelSetup" ADD CONSTRAINT "HotelSetup_updatedByUserId_fkey" FOREIGN KEY ("updatedByUserId") REFERENCES "DashboardUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HotelSetupCategory" ADD CONSTRAINT "HotelSetupCategory_hotelSetupId_fkey" FOREIGN KEY ("hotelSetupId") REFERENCES "HotelSetup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HotelSetupRoom" ADD CONSTRAINT "HotelSetupRoom_hotelSetupId_fkey" FOREIGN KEY ("hotelSetupId") REFERENCES "HotelSetup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HotelSetupRoom" ADD CONSTRAINT "HotelSetupRoom_hotelSetupId_categoryKey_fkey" FOREIGN KEY ("hotelSetupId", "categoryKey") REFERENCES "HotelSetupCategory"("hotelSetupId", "key") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HotelSetupActivity" ADD CONSTRAINT "HotelSetupActivity_hotelSetupId_fkey" FOREIGN KEY ("hotelSetupId") REFERENCES "HotelSetup"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HotelSetupActivity" ADD CONSTRAINT "HotelSetupActivity_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "DashboardUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Bound independently meaningful draft data even outside the API.
ALTER TABLE "HotelSetup" ADD CONSTRAINT "HotelSetup_version_check" CHECK ("version" >= 1);
ALTER TABLE "HotelSetupCategory" ADD CONSTRAINT "HotelSetupCategory_capacity_check" CHECK ("capacity" BETWEEN 1 AND 50);
ALTER TABLE "HotelSetupCategory" ADD CONSTRAINT "HotelSetupCategory_position_check" CHECK ("position" >= 0);
ALTER TABLE "HotelSetupRoom" ADD CONSTRAINT "HotelSetupRoom_position_check" CHECK ("position" >= 0);
ALTER TABLE "HotelSetupActivity" ADD CONSTRAINT "HotelSetupActivity_version_check" CHECK ("version" >= 1);
