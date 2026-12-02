ALTER TABLE "ReservationRoomStay"
  ADD COLUMN "cleanedAt" TIMESTAMP(3),
  ADD COLUMN "cleanedByStaffId" TEXT,
  ADD COLUMN "cleanedRoomId" TEXT,
  ADD COLUMN "cleanedDeparture" TIMESTAMP(3);
