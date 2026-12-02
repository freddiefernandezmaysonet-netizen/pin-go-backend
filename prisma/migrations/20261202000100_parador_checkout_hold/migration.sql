-- AlterTable
ALTER TABLE "DirectBookingPricingSnapshot" ADD COLUMN     "heldRooms" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "holdAccountId" TEXT,
ADD COLUMN     "holdSessionId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "DirectBookingPricingSnapshot_holdSessionId_key" ON "DirectBookingPricingSnapshot"("holdSessionId");

-- CreateIndex
CREATE INDEX "DirectBookingPricingSnapshot_propertyId_heldRooms_checkIn_c_idx" ON "DirectBookingPricingSnapshot"("propertyId", "heldRooms", "checkIn", "checkOut");

