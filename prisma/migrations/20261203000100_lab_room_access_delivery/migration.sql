CREATE TABLE "LabRoomAccessDelivery" (
  "stayId" TEXT PRIMARY KEY REFERENCES "ReservationRoomStay"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "roomId" TEXT NOT NULL, "lockId" TEXT NOT NULL, "turnoverStayId" TEXT NOT NULL,
  "cleanedAt" TIMESTAMP(3) NOT NULL, "checkIn" TIMESTAMP(3) NOT NULL, "checkOut" TIMESTAMP(3) NOT NULL,
  "simulatedCode" TEXT NOT NULL UNIQUE, "deliveredAt" TIMESTAMP(3) NOT NULL
);
