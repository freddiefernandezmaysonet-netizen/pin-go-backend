ALTER TABLE "ReservationRoomStay"
  ADD COLUMN "initialPreparedRoomId" TEXT,
  ADD COLUMN "initialPreparedByUserId" TEXT,
  ADD COLUMN "initialPreparedAt" TIMESTAMP(3);
