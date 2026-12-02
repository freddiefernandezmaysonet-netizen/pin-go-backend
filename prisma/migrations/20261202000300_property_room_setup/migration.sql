-- CreateTable
CREATE TABLE "PropertyRoomCategory" (
    "id" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "maxOccupants" INTEGER NOT NULL,

    CONSTRAINT "PropertyRoomCategory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PropertyRoom" (
    "id" TEXT NOT NULL,
    "categoryId" TEXT NOT NULL,
    "label" TEXT NOT NULL,

    CONSTRAINT "PropertyRoom_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PropertyRoomCategory_propertyId_name_key" ON "PropertyRoomCategory"("propertyId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "PropertyRoom_categoryId_label_key" ON "PropertyRoom"("categoryId", "label");

-- AddForeignKey
ALTER TABLE "PropertyRoomCategory" ADD CONSTRAINT "PropertyRoomCategory_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "Property"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PropertyRoom" ADD CONSTRAINT "PropertyRoom_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "PropertyRoomCategory"("id") ON DELETE CASCADE ON UPDATE CASCADE;
