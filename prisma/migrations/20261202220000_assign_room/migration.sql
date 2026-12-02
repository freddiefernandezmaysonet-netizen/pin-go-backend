ALTER TABLE "ReservationRoomStay" ADD COLUMN "roomId" TEXT REFERENCES "PropertyRoom"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "ReservationRoomStay_roomId_idx" ON "ReservationRoomStay"("roomId");
