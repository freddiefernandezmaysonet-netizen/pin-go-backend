-- CreateTable
CREATE TABLE "HotelStayProposal" (
    "organizationId" TEXT NOT NULL,
    "hotelId" TEXT NOT NULL,
    "proposalId" VARCHAR(128) NOT NULL,
    "bookingId" VARCHAR(128) NOT NULL,
    "version" INTEGER NOT NULL,
    "status" VARCHAR(16) NOT NULL,
    "snapshot" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HotelStayProposal_pkey" PRIMARY KEY ("organizationId","hotelId","proposalId")
);

-- CreateTable
CREATE TABLE "HotelStayProposalCommand" (
    "organizationId" TEXT NOT NULL,
    "hotelId" TEXT NOT NULL,
    "commandId" VARCHAR(128) NOT NULL,
    "proposalId" VARCHAR(128) NOT NULL,
    "fingerprint" VARCHAR(64) NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "appliedVersion" INTEGER NOT NULL,
    "command" JSONB NOT NULL,
    "snapshot" JSONB NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HotelStayProposalCommand_pkey" PRIMARY KEY ("organizationId","hotelId","commandId")
);

-- CreateIndex
CREATE INDEX "HotelStayProposal_organizationId_hotelId_bookingId_idx" ON "HotelStayProposal"("organizationId", "hotelId", "bookingId");

-- CreateIndex
CREATE UNIQUE INDEX "HotelStayProposalCommand_organizationId_hotelId_proposalId__key" ON "HotelStayProposalCommand"("organizationId", "hotelId", "proposalId", "appliedVersion");

-- AddForeignKey
ALTER TABLE "HotelStayProposal" ADD CONSTRAINT "HotelStayProposal_organizationId_hotelId_bookingId_fkey" FOREIGN KEY ("organizationId", "hotelId", "bookingId") REFERENCES "HotelInventoryBooking"("organizationId", "hotelId", "bookingId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "HotelStayProposalCommand" ADD CONSTRAINT "HotelStayProposalCommand_organizationId_hotelId_proposalId_fkey" FOREIGN KEY ("organizationId", "hotelId", "proposalId") REFERENCES "HotelStayProposal"("organizationId", "hotelId", "proposalId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "HotelStayProposalCommand" ADD CONSTRAINT "HotelStayProposalCommand_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "DashboardUser"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- JSON evidence and identity checks complement application-level history and
-- availability validation. No existing inventory or financial data is changed.
ALTER TABLE "HotelStayProposal" ADD CONSTRAINT "HotelStayProposal_identity_check" CHECK (
    "version" >= 1
    AND "proposalId" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'
    AND "status" IN ('REQUESTED', 'QUOTED', 'APPROVED', 'WITHDRAWN')
);
ALTER TABLE "HotelStayProposal" ADD CONSTRAINT "HotelStayProposal_snapshot_check" CHECK ((
    jsonb_typeof("snapshot") = 'object'
    AND "snapshot" -> 'schemaVersion' = '1'::jsonb
    AND "snapshot" -> 'scope' = jsonb_build_object('organizationId', "organizationId", 'hotelId', "hotelId")
    AND "snapshot" -> 'id' = to_jsonb("proposalId")
    AND "snapshot" -> 'bookingId' = to_jsonb("bookingId")
    AND "snapshot" -> 'version' = to_jsonb("version")
    AND "snapshot" -> 'status' = to_jsonb("status")
    AND "snapshot" #>> '{change,kind}' IN ('EXTEND_STAY', 'MOVE_ROOM')
) IS TRUE);
ALTER TABLE "HotelStayProposalCommand" ADD CONSTRAINT "HotelStayProposalCommand_identity_check" CHECK (
    "appliedVersion" >= 1
    AND "commandId" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'
    AND "fingerprint" ~ '^[0-9a-f]{64}$'
);
ALTER TABLE "HotelStayProposalCommand" ADD CONSTRAINT "HotelStayProposalCommand_evidence_check" CHECK ((
    jsonb_typeof("command") = 'object' AND jsonb_typeof("snapshot") = 'object'
    AND "command" -> 'commandId' = to_jsonb("commandId")
    AND "command" -> 'proposalId' = to_jsonb("proposalId")
    AND "command" ->> 'kind' IN ('CREATE', 'QUOTE', 'APPROVE', 'WITHDRAW')
    AND "snapshot" -> 'schemaVersion' = '1'::jsonb
    AND "snapshot" -> 'scope' = jsonb_build_object('organizationId', "organizationId", 'hotelId', "hotelId")
    AND "snapshot" -> 'id' = to_jsonb("proposalId")
    AND "snapshot" -> 'version' = to_jsonb("appliedVersion")
    AND "snapshot" -> 'updatedByUserId' = to_jsonb("actorUserId")
) IS TRUE);
