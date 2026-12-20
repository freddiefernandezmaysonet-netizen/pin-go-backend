CREATE TABLE "OccupancyRateWindow" (
  "propertyId" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "mappingKey" TEXT NOT NULL,
  "rates" JSONB NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "OccupancyRateWindow_pkey" PRIMARY KEY ("propertyId")
);
