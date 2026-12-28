-- Draft only. New optional flow. No changes to existing rows or OTA tables.
CREATE TABLE "ManualReservationPaymentRequest" (
  "id" TEXT PRIMARY KEY,
  "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE RESTRICT,
  "propertyId" TEXT NOT NULL REFERENCES "Property"("id") ON DELETE RESTRICT,
  "clientRequestId" TEXT NOT NULL,
  "holdId" TEXT UNIQUE REFERENCES "PropertyBlockedDate"("id") ON DELETE RESTRICT,
  "holdReference" TEXT NOT NULL UNIQUE,
  "checkIn" TIMESTAMP(3) NOT NULL,
  "checkOut" TIMESTAMP(3) NOT NULL,
  "accountId" TEXT NOT NULL,
  "amountCents" INTEGER NOT NULL CHECK ("amountCents" > 0),
  "currency" TEXT NOT NULL CHECK ("currency" = 'usd'),
  "quote" JSONB NOT NULL,
  "state" TEXT NOT NULL CHECK ("state" IN ('HOLD_STAGED','AWAITING_PAYMENT','PROCESSING','CONFIRMED','CLOSED_UNPAID','REVIEW')),
  "sessionId" TEXT UNIQUE,
  "checkoutStartedAt" TIMESTAMP(3),
  "cancelRequestedAt" TIMESTAMP(3),
  "lastPaymentCheckedAt" TIMESTAMP(3),
  "acceptedPaymentIntentId" TEXT UNIQUE,
  "reservationId" TEXT UNIQUE REFERENCES "Reservation"("id") ON DELETE RESTRICT,
  "targetReservationId" TEXT REFERENCES "Reservation"("id") ON DELETE RESTRICT,
  "distributionRequired" BOOLEAN NOT NULL,
  "distributionConfirmed" BOOLEAN NOT NULL DEFAULT FALSE,
  "reviewReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
  UNIQUE ("organizationId", "clientRequestId"),
  CHECK ("checkOut" > "checkIn"),
  CHECK ("state" <> 'CONFIRMED' OR (("reservationId" IS NOT NULL OR "targetReservationId" IS NOT NULL) AND "acceptedPaymentIntentId" IS NOT NULL AND "holdId" IS NULL)),
  CHECK ("reservationId" IS NULL OR "targetReservationId" IS NULL),
  CHECK ("state" <> 'CLOSED_UNPAID' OR ("holdId" IS NULL AND "reservationId" IS NULL)),
  CHECK ("state" NOT IN ('HOLD_STAGED','AWAITING_PAYMENT','PROCESSING') OR "holdId" IS NOT NULL)
);
CREATE UNIQUE INDEX "ManualReservationPaymentRequest_pending_change_idx" ON "ManualReservationPaymentRequest" ("targetReservationId") WHERE "targetReservationId" IS NOT NULL AND "state" NOT IN ('CONFIRMED','CLOSED_UNPAID');
CREATE TABLE "ManualReservationDateChangeActivation" (
 "requestId" TEXT PRIMARY KEY REFERENCES "ManualReservationPaymentRequest"("id") ON DELETE RESTRICT,
 "reservationId" TEXT NOT NULL REFERENCES "Reservation"("id") ON DELETE RESTRICT,
 "state" TEXT NOT NULL DEFAULT 'PENDING' CHECK ("state" IN ('PENDING','CLAIMED','DONE','REVIEW')),
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
);
CREATE INDEX "ManualReservationPaymentRequest_property_state_idx" ON "ManualReservationPaymentRequest" ("propertyId","state");

-- Commit evidence for invoking the preexisting post-commit lifecycle once.
-- No worker is mounted by this migration.
CREATE TABLE "ManualReservationPaymentActivation" (
  "requestId" TEXT PRIMARY KEY REFERENCES "ManualReservationPaymentRequest"("id") ON DELETE RESTRICT,
  "reservationId" TEXT UNIQUE NOT NULL REFERENCES "Reservation"("id") ON DELETE RESTRICT,
  "coreResult" JSONB NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'PENDING' CHECK ("state" IN ('PENDING','CLAIMED','DONE','REVIEW')),
  "phase" TEXT NOT NULL DEFAULT 'CORE' CHECK ("phase" IN ('CORE','EMAIL','CLEANING','AUDIT','DONE')),
  "claimToken" TEXT,
  "claimedAt" TIMESTAMP(3),
  "reviewReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
);

CREATE TABLE "ManualReservationPaymentNotice" (
  "requestId" TEXT PRIMARY KEY REFERENCES "ManualReservationPaymentRequest"("id") ON DELETE RESTRICT,
  "state" TEXT NOT NULL CHECK ("state" IN ('SENDING','SENT','REVIEW')),
  "sessionId" TEXT NOT NULL,
  "providerMessageId" TEXT,
  "claimToken" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
  CHECK ("state"<>'SENT' OR "providerMessageId" IS NOT NULL)
);

-- One durable refund intent per original manual-link reservation cancellation.
-- Date changes involving another charge require separate payment records.
CREATE TABLE "ManualReservationPaymentRefund" (
  "requestId" TEXT PRIMARY KEY REFERENCES "ManualReservationPaymentRequest"("id") ON DELETE RESTRICT,
  "reservationId" TEXT UNIQUE NOT NULL REFERENCES "Reservation"("id") ON DELETE RESTRICT,
  "accountId" TEXT NOT NULL,
  "paymentIntentId" TEXT NOT NULL,
  "amountCents" INTEGER NOT NULL CHECK ("amountCents">0),
  "currency" TEXT NOT NULL CHECK ("currency"='usd'),
  "actor" TEXT NOT NULL CHECK ("actor" IN ('HOST','GUEST')),
  "multiPayment" BOOLEAN NOT NULL DEFAULT FALSE,
  "priorRefundCents" INTEGER NOT NULL DEFAULT 0 CHECK ("priorRefundCents">=0),
  "evaluation" JSONB NOT NULL,
  "state" TEXT NOT NULL CHECK ("state" IN ('REQUESTED','SUBMITTING','PENDING','SUCCEEDED','FAILED','REVIEW')),
  "refundId" TEXT UNIQUE,
  "providerStatus" TEXT,
 "failureReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
  CHECK ("state"<>'SUCCEEDED' OR (("multiPayment" OR "refundId" IS NOT NULL) AND "providerStatus"='succeeded'))
);

CREATE TABLE "ManualReservationPaymentCancellation" (
  "requestId" TEXT PRIMARY KEY REFERENCES "ManualReservationPaymentRequest"("id") ON DELETE RESTRICT,
  "reservationId" TEXT UNIQUE NOT NULL REFERENCES "Reservation"("id") ON DELETE RESTRICT,
  "actor" TEXT NOT NULL CHECK ("actor" IN ('HOST','GUEST')),
  "reason" TEXT NOT NULL,
  "disposition" TEXT NOT NULL CHECK ("disposition" IN ('APPROVAL_REQUIRED','NO_REFUND','DEFERRED','REFUND')),
  "amountDueCents" INTEGER NOT NULL CHECK ("amountDueCents">=0),
  "evaluation" JSONB NOT NULL,
  "operationsState" TEXT NOT NULL DEFAULT 'PENDING' CHECK ("operationsState" IN ('PENDING','CLAIMED','DONE','REVIEW')),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
);

CREATE TABLE "ManualReservationPaymentRefundLeg" (
 "requestId" TEXT NOT NULL REFERENCES "ManualReservationPaymentRefund"("requestId") ON DELETE RESTRICT,
 "paymentIntentId" TEXT NOT NULL,
 "amountCents" INTEGER NOT NULL CHECK ("amountCents">0),
 "state" TEXT NOT NULL DEFAULT 'REQUESTED' CHECK ("state" IN ('REQUESTED','SUBMITTING','PENDING','SUCCEEDED','FAILED','REVIEW')),
 "refundId" TEXT UNIQUE,
 "providerStatus" TEXT,
 "failureReason" TEXT,
 "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
 PRIMARY KEY ("requestId","paymentIntentId"),
 CHECK ("state"<>'SUCCEEDED' OR ("refundId" IS NOT NULL AND "providerStatus"='succeeded'))
);

-- A date reduction is not cancellation. Its refund queue and receipts are
-- independent of cancellation refunds; no existing row is rewritten.
CREATE TABLE "ManualReservationReductionRefund" (
 "modificationId" TEXT PRIMARY KEY REFERENCES "ReservationModification"("id") ON DELETE RESTRICT,
 "reservationId" TEXT UNIQUE NOT NULL REFERENCES "Reservation"("id") ON DELETE RESTRICT,
 "originalRequestId" TEXT NOT NULL REFERENCES "ManualReservationPaymentRequest"("id") ON DELETE RESTRICT,
 "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE RESTRICT,
 "accountId" TEXT NOT NULL, "currency" TEXT NOT NULL CHECK ("currency"='usd'),
 "amountCents" INTEGER NOT NULL CHECK ("amountCents">0),
 "approvedBy" TEXT NOT NULL,
 "state" TEXT NOT NULL DEFAULT 'REQUESTED' CHECK ("state" IN ('REQUESTED','PENDING','SUCCEEDED','REVIEW')),
 "operationsState" TEXT NOT NULL DEFAULT 'PENDING' CHECK ("operationsState" IN ('PENDING','CLAIMED','DONE','REVIEW')),
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
 "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
);
CREATE TABLE "ManualReservationReductionRefundLeg" (
 "modificationId" TEXT NOT NULL REFERENCES "ManualReservationReductionRefund"("modificationId") ON DELETE RESTRICT,
 "paymentIntentId" TEXT NOT NULL,
 "amountCents" INTEGER NOT NULL CHECK ("amountCents">0),
 "state" TEXT NOT NULL DEFAULT 'REQUESTED' CHECK ("state" IN ('REQUESTED','SUBMITTING','PENDING','SUCCEEDED','FAILED','REVIEW')),
 "refundId" TEXT UNIQUE,
 "providerStatus" TEXT,
 "failureReason" TEXT,
 "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
 PRIMARY KEY ("modificationId","paymentIntentId"),
 CHECK ("state"<>'SUCCEEDED' OR ("refundId" IS NOT NULL AND "providerStatus"='succeeded'))
);

CREATE TABLE "ManualReservationNoRefundActivation" (
 "modificationId" TEXT PRIMARY KEY REFERENCES "ReservationModification"("id") ON DELETE RESTRICT,
 "reservationId" TEXT NOT NULL REFERENCES "Reservation"("id") ON DELETE RESTRICT,
 "state" TEXT NOT NULL DEFAULT 'PENDING' CHECK ("state" IN ('PENDING','CLAIMED','DONE','REVIEW','SUPERSEDED')),
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
 "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
);
