-- AlterTable
ALTER TABLE "DirectBookingPricingSnapshot" ADD COLUMN     "roomSelection" JSONB;

-- CreateTable
CREATE TABLE "ReservationRoomStay" (
    "id" TEXT NOT NULL,
    "reservationId" TEXT NOT NULL,
    "snapshotId" TEXT NOT NULL,
    "lineId" TEXT NOT NULL,
    "categoryId" TEXT NOT NULL,
    "occupants" INTEGER NOT NULL,

    CONSTRAINT "ReservationRoomStay_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ReservationRoomStay_reservationId_idx" ON "ReservationRoomStay"("reservationId");

-- CreateIndex
CREATE UNIQUE INDEX "ReservationRoomStay_snapshotId_lineId_key" ON "ReservationRoomStay"("snapshotId", "lineId");

-- AddForeignKey
ALTER TABLE "ReservationRoomStay" ADD CONSTRAINT "ReservationRoomStay_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "Reservation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReservationRoomStay" ADD CONSTRAINT "ReservationRoomStay_snapshotId_fkey" FOREIGN KEY ("snapshotId") REFERENCES "DirectBookingPricingSnapshot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

