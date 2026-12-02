ALTER TABLE "PropertyRoom" ADD COLUMN "lockId" TEXT REFERENCES "Lock"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE UNIQUE INDEX "PropertyRoom_lockId_key" ON "PropertyRoom"("lockId");
