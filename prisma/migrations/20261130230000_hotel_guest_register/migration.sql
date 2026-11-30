-- CreateTable
CREATE TABLE "HotelGuestStay" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "hotelSetupId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "reservationId" TEXT NOT NULL,
    "roomKey" UUID NOT NULL,
    "roomLabel" VARCHAR(40) NOT NULL,
    "hotelName" VARCHAR(120) NOT NULL,
    "timezone" VARCHAR(100) NOT NULL,
    "jurisdictionCode" VARCHAR(16) NOT NULL,
    "templateVersion" VARCHAR(64) NOT NULL,
    "isEnabled" BOOLEAN NOT NULL DEFAULT true,
    "configVersion" INTEGER NOT NULL DEFAULT 1,
    "documentVersion" INTEGER NOT NULL DEFAULT 0,
    "requestId" VARCHAR(128) NOT NULL,
    "requestFingerprint" VARCHAR(64) NOT NULL,
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HotelGuestStay_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HotelGuestRegisterRevision" (
    "id" TEXT NOT NULL,
    "stayId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "hotelSetupId" TEXT NOT NULL,
    "reservationId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "requestId" VARCHAR(128) NOT NULL,
    "requestFingerprint" VARCHAR(64) NOT NULL,
    "snapshotFingerprint" VARCHAR(64) NOT NULL,
    "snapshot" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HotelGuestRegisterRevision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HotelGuestStayActivity" (
    "id" TEXT NOT NULL,
    "stayId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "action" VARCHAR(32) NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HotelGuestStayActivity_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "HotelGuestStay_reservationId_key" ON "HotelGuestStay"("reservationId");

-- CreateIndex
CREATE INDEX "HotelGuestStay_list_idx" ON "HotelGuestStay"("organizationId", "hotelSetupId", "createdAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "HotelGuestStay_hotel_scope_key" ON "HotelGuestStay"("organizationId", "hotelSetupId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "HotelGuestStay_record_scope_key" ON "HotelGuestStay"("organizationId", "hotelSetupId", "reservationId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "HotelGuestStay_reservation_scope_key" ON "HotelGuestStay"("propertyId", "reservationId");

-- CreateIndex
CREATE UNIQUE INDEX "HotelGuestStay_hotelSetupId_requestId_key" ON "HotelGuestStay"("hotelSetupId", "requestId");

-- CreateIndex
CREATE INDEX "HotelGuestRegisterRevision_organizationId_hotelSetupId_rese_idx" ON "HotelGuestRegisterRevision"("organizationId", "hotelSetupId", "reservationId");

-- CreateIndex
CREATE UNIQUE INDEX "HotelGuestRegisterRevision_stayId_version_key" ON "HotelGuestRegisterRevision"("stayId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "HotelGuestRegisterRevision_stayId_requestId_key" ON "HotelGuestRegisterRevision"("stayId", "requestId");

-- CreateIndex
CREATE UNIQUE INDEX "HotelGuestStayActivity_stayId_version_key" ON "HotelGuestStayActivity"("stayId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "Property_organizationId_id_key" ON "Property"("organizationId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Reservation_propertyId_id_key" ON "Reservation"("propertyId", "id");

-- AddForeignKey
ALTER TABLE "HotelGuestStay" ADD CONSTRAINT "HotelGuestStay_hotel_scope_fkey" FOREIGN KEY ("organizationId", "hotelSetupId") REFERENCES "HotelSetup"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "HotelGuestStay" ADD CONSTRAINT "HotelGuestStay_property_scope_fkey" FOREIGN KEY ("organizationId", "propertyId") REFERENCES "Property"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "HotelGuestStay" ADD CONSTRAINT "HotelGuestStay_reservation_scope_fkey" FOREIGN KEY ("propertyId", "reservationId") REFERENCES "Reservation"("propertyId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "HotelGuestStay" ADD CONSTRAINT "HotelGuestStay_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "DashboardUser"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "HotelGuestRegisterRevision" ADD CONSTRAINT "HotelGuestRegisterRevision_stay_scope_fkey" FOREIGN KEY ("organizationId", "hotelSetupId", "reservationId", "stayId") REFERENCES "HotelGuestStay"("organizationId", "hotelSetupId", "reservationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "HotelGuestStayActivity" ADD CONSTRAINT "HotelGuestStayActivity_stayId_fkey" FOREIGN KEY ("stayId") REFERENCES "HotelGuestStay"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "HotelGuestStayActivity" ADD CONSTRAINT "HotelGuestStayActivity_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "DashboardUser"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- These associations are documentary only. Existing reservations and draft hotel
-- rooms are not provisioned, reassigned or activated by this migration.
ALTER TABLE "HotelGuestStay" ADD CONSTRAINT "HotelGuestStay_contract_check" CHECK (
  "jurisdictionCode" = 'US-PR'
  AND "templateVersion" = 'PR_GUEST_REGISTER_V1'
  AND "configVersion" >= 1
  AND "documentVersion" BETWEEN 0 AND 100
  AND length(btrim("roomLabel")) > 0
  AND length(btrim("hotelName")) > 0
  AND length(btrim("timezone")) > 0
  AND length(btrim("requestId")) > 0
  AND "requestFingerprint" ~ '^[a-f0-9]{64}$'
);

ALTER TABLE "HotelGuestRegisterRevision" ADD CONSTRAINT "HotelGuestRegisterRevision_contract_check" CHECK (
  "version" BETWEEN 1 AND 100
  AND length(btrim("requestId")) > 0
  AND "requestFingerprint" ~ '^[a-f0-9]{64}$'
  AND "snapshotFingerprint" ~ '^[a-f0-9]{64}$'
  AND jsonb_typeof("snapshot") = 'object'
  AND (("snapshot" -> 'scope' ->> 'organizationId') = "organizationId") IS TRUE
  AND (("snapshot" -> 'scope' ->> 'hotelId') = "hotelSetupId") IS TRUE
  AND (("snapshot" -> 'scope' ->> 'reservationId') = "reservationId") IS TRUE
  AND (("snapshot" -> 'version') = to_jsonb("version")) IS TRUE
  AND (("snapshot" ->> 'requestId') = "requestId") IS TRUE
  AND (("snapshot" ->> 'fingerprint') = "snapshotFingerprint") IS TRUE
  AND (("snapshot" ->> 'jurisdictionCode') = 'US-PR') IS TRUE
  AND (("snapshot" ->> 'templateVersion') = 'PR_GUEST_REGISTER_V1') IS TRUE
  AND (("snapshot" -> 'retention' -> 'automaticDeletionAllowed') = 'false'::jsonb) IS TRUE
  AND CASE WHEN jsonb_typeof("snapshot" -> 'guests') = 'array'
      THEN jsonb_array_length("snapshot" -> 'guests') BETWEEN 1 AND 50
      ELSE FALSE END
);

ALTER TABLE "HotelGuestStayActivity" ADD CONSTRAINT "HotelGuestStayActivity_contract_check" CHECK (
  "version" >= 1 AND "action" IN ('CREATED', 'CAPTURE_ENABLED', 'CAPTURE_DISABLED')
);

-- Protect the captured custody and room identity independently of mutable setup
-- rooms. Capture toggles and the documentary revision counter remain mutable.
CREATE FUNCTION "hotel_guest_stay_identity_immutable"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW."id", NEW."organizationId", NEW."hotelSetupId", NEW."propertyId", NEW."reservationId",
      NEW."roomKey", NEW."roomLabel", NEW."hotelName", NEW."timezone", NEW."jurisdictionCode",
      NEW."templateVersion", NEW."requestId", NEW."requestFingerprint", NEW."createdByUserId", NEW."createdAt")
    IS DISTINCT FROM
    ROW(OLD."id", OLD."organizationId", OLD."hotelSetupId", OLD."propertyId", OLD."reservationId",
      OLD."roomKey", OLD."roomLabel", OLD."hotelName", OLD."timezone", OLD."jurisdictionCode",
      OLD."templateVersion", OLD."requestId", OLD."requestFingerprint", OLD."createdByUserId", OLD."createdAt") THEN
    RAISE EXCEPTION 'Hotel guest stay identity is immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "HotelGuestStay_identity_immutable"
BEFORE UPDATE ON "HotelGuestStay"
FOR EACH ROW EXECUTE FUNCTION "hotel_guest_stay_identity_immutable"();

-- The application appends corrections. It never updates/deletes prior evidence.
-- Deliberate maintenance by a privileged database operator is outside this guard;
-- the guard is not a claim of tamper-proof or regulator-certified storage.
CREATE FUNCTION "hotel_guest_archive_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Hotel guest documentary evidence is append-only' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER "HotelGuestRegisterRevision_append_only"
BEFORE UPDATE OR DELETE ON "HotelGuestRegisterRevision"
FOR EACH ROW EXECUTE FUNCTION "hotel_guest_archive_append_only"();

CREATE TRIGGER "HotelGuestStayActivity_append_only"
BEFORE UPDATE OR DELETE ON "HotelGuestStayActivity"
FOR EACH ROW EXECUTE FUNCTION "hotel_guest_archive_append_only"();
