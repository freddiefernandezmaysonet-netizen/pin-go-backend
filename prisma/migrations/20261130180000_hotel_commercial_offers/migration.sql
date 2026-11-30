-- CreateEnum
CREATE TYPE "HotelCommercialOfferStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'ACCEPTED', 'WITHDRAWN', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "HotelCommercialInterval" AS ENUM ('MONTH', 'YEAR');

-- CreateEnum
CREATE TYPE "HotelCommercialPricingModel" AS ENUM ('FIXED', 'BASE_PLUS_ROOMS');

-- CreateEnum
CREATE TYPE "HotelCommercialTaxMode" AS ENUM ('UNCONFIRMED', 'NONE', 'AUTOMATIC');

-- CreateEnum
CREATE TYPE "HotelCommercialTaxBehavior" AS ENUM ('EXCLUSIVE', 'INCLUSIVE');

-- CreateEnum
CREATE TYPE "HotelBillingContractStatus" AS ENUM ('AWAITING_PAYMENT', 'ACTIVE', 'PAST_DUE', 'CANCELED', 'REQUIRES_REVIEW');

-- CreateEnum
CREATE TYPE "HotelCheckoutAttemptStatus" AS ENUM ('CREATING', 'OPEN', 'COMPLETED', 'EXPIRED', 'REQUIRES_RECONCILIATION');

-- CreateTable
CREATE TABLE "HotelCommercialOffer" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "hotelSetupId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "status" "HotelCommercialOfferStatus" NOT NULL DEFAULT 'DRAFT',
    "currency" VARCHAR(3) NOT NULL DEFAULT 'USD',
    "interval" "HotelCommercialInterval" NOT NULL,
    "pricingModel" "HotelCommercialPricingModel" NOT NULL,
    "fixedAmountMinor" INTEGER NOT NULL,
    "baseAmountMinor" INTEGER NOT NULL,
    "roomUnitAmountMinor" INTEGER NOT NULL,
    "roomAllowance" INTEGER NOT NULL,
    "recurringDiscountMinor" INTEGER NOT NULL,
    "services" JSONB NOT NULL,
    "oneTimeCharges" JSONB NOT NULL,
    "termsText" VARCHAR(12000) NOT NULL,
    "validFrom" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "taxMode" "HotelCommercialTaxMode" NOT NULL DEFAULT 'UNCONFIRMED',
    "taxBehavior" "HotelCommercialTaxBehavior" NOT NULL DEFAULT 'EXCLUSIVE',
    "snapshotHash" VARCHAR(64),
    "recurringSubtotalMinor" INTEGER NOT NULL,
    "recurringAmountMinor" INTEGER NOT NULL,
    "oneTimeTotalMinor" INTEGER NOT NULL,
    "initialSubtotalMinor" INTEGER NOT NULL,
    "createdByUserId" TEXT NOT NULL,
    "updatedByUserId" TEXT NOT NULL,
    "publishedByUserId" TEXT,
    "acceptedByUserId" TEXT,
    "acceptedAt" TIMESTAMP(3),
    "publishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HotelCommercialOffer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HotelBillingContract" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "hotelSetupId" TEXT NOT NULL,
    "acceptedOfferId" TEXT NOT NULL,
    "stripeCustomerId" TEXT,
    "stripeSubscriptionId" TEXT,
    "stripeSubscriptionItemId" TEXT,
    "status" "HotelBillingContractStatus" NOT NULL DEFAULT 'AWAITING_PAYMENT',
    "stripeStatus" TEXT,
    "livemode" BOOLEAN,
    "reviewReason" TEXT,
    "currentPeriodStart" TIMESTAMP(3),
    "currentPeriodEnd" TIMESTAMP(3),
    "cancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false,
    "canceledAt" TIMESTAMP(3),
    "lastInvoiceId" TEXT,
    "lastInvoiceStatus" TEXT,
    "lastReconciledAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HotelBillingContract_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HotelCheckoutAttempt" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "hotelSetupId" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "offerId" TEXT NOT NULL,
    "requestId" UUID NOT NULL,
    "requestFingerprint" VARCHAR(64) NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "status" "HotelCheckoutAttemptStatus" NOT NULL DEFAULT 'CREATING',
    "stripeCheckoutSessionId" TEXT,
    "checkoutUrl" TEXT,
    "expiresAt" TIMESTAMP(3),
    "requestSnapshot" JSONB NOT NULL,
    "livemode" BOOLEAN NOT NULL DEFAULT false,
    "lastErrorCode" TEXT,
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HotelCheckoutAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HotelCommercialCommand" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "hotelSetupId" TEXT NOT NULL,
    "requestId" UUID NOT NULL,
    "action" VARCHAR(32) NOT NULL,
    "requestFingerprint" VARCHAR(64) NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "resultOfferId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HotelCommercialCommand_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HotelBillingCustomerProvisioning" (
    "organizationId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'CLAIMED',
    "request" JSONB NOT NULL,
    "stripeCustomerId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HotelBillingCustomerProvisioning_pkey" PRIMARY KEY ("organizationId")
);

-- CreateIndex
CREATE INDEX "HotelCommercialOffer_hotelSetupId_status_idx" ON "HotelCommercialOffer"("hotelSetupId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "HotelCommercialOffer_hotelSetupId_revision_key" ON "HotelCommercialOffer"("hotelSetupId", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "HotelCommercialOffer_organizationId_hotelSetupId_id_key" ON "HotelCommercialOffer"("organizationId", "hotelSetupId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "HotelBillingContract_hotelSetupId_key" ON "HotelBillingContract"("hotelSetupId");

-- CreateIndex
CREATE UNIQUE INDEX "HotelBillingContract_acceptedOfferId_key" ON "HotelBillingContract"("acceptedOfferId");

-- CreateIndex
CREATE UNIQUE INDEX "HotelBillingContract_stripeSubscriptionId_key" ON "HotelBillingContract"("stripeSubscriptionId");

-- CreateIndex
CREATE INDEX "HotelBillingContract_organizationId_status_idx" ON "HotelBillingContract"("organizationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "HotelBillingContract_organizationId_hotelSetupId_key" ON "HotelBillingContract"("organizationId", "hotelSetupId");

-- CreateIndex
CREATE UNIQUE INDEX "HotelBillingContract_organizationId_hotelSetupId_id_key" ON "HotelBillingContract"("organizationId", "hotelSetupId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "HotelBillingContract_checkout_scope_key" ON "HotelBillingContract"("organizationId", "hotelSetupId", "id", "acceptedOfferId");

-- CreateIndex
CREATE UNIQUE INDEX "HotelCheckoutAttempt_idempotencyKey_key" ON "HotelCheckoutAttempt"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "HotelCheckoutAttempt_stripeCheckoutSessionId_key" ON "HotelCheckoutAttempt"("stripeCheckoutSessionId");

-- CreateIndex
CREATE INDEX "HotelCheckoutAttempt_hotelSetupId_createdAt_idx" ON "HotelCheckoutAttempt"("hotelSetupId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "HotelCheckoutAttempt_contractId_requestId_key" ON "HotelCheckoutAttempt"("contractId", "requestId");

-- CreateIndex
CREATE UNIQUE INDEX "HotelCommercialCommand_hotelSetupId_requestId_key" ON "HotelCommercialCommand"("hotelSetupId", "requestId");

-- CreateIndex
CREATE UNIQUE INDEX "HotelBillingCustomerProvisioning_idempotencyKey_key" ON "HotelBillingCustomerProvisioning"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "HotelBillingCustomerProvisioning_stripeCustomerId_key" ON "HotelBillingCustomerProvisioning"("stripeCustomerId");

-- AddForeignKey
ALTER TABLE "HotelCommercialOffer" ADD CONSTRAINT "HotelCommercialOffer_organizationId_hotelSetupId_fkey" FOREIGN KEY ("organizationId", "hotelSetupId") REFERENCES "HotelSetup"("organizationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HotelBillingContract" ADD CONSTRAINT "HotelBillingContract_organizationId_hotelSetupId_fkey" FOREIGN KEY ("organizationId", "hotelSetupId") REFERENCES "HotelSetup"("organizationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HotelBillingContract" ADD CONSTRAINT "HotelBillingContract_organizationId_hotelSetupId_acceptedO_fkey" FOREIGN KEY ("organizationId", "hotelSetupId", "acceptedOfferId") REFERENCES "HotelCommercialOffer"("organizationId", "hotelSetupId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HotelCheckoutAttempt" ADD CONSTRAINT "HotelCheckoutAttempt_contract_offer_scope_fkey" FOREIGN KEY ("organizationId", "hotelSetupId", "contractId", "offerId") REFERENCES "HotelBillingContract"("organizationId", "hotelSetupId", "id", "acceptedOfferId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HotelCheckoutAttempt" ADD CONSTRAINT "HotelCheckoutAttempt_organizationId_hotelSetupId_offerId_fkey" FOREIGN KEY ("organizationId", "hotelSetupId", "offerId") REFERENCES "HotelCommercialOffer"("organizationId", "hotelSetupId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HotelCommercialCommand" ADD CONSTRAINT "HotelCommercialCommand_organizationId_hotelSetupId_fkey" FOREIGN KEY ("organizationId", "hotelSetupId") REFERENCES "HotelSetup"("organizationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HotelBillingCustomerProvisioning" ADD CONSTRAINT "HotelBillingCustomerProvisioning_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Each hotel can have one draft, one payable publication and one accepted offer.
-- These database constraints arbitrate concurrent commands, independently of UI.
CREATE UNIQUE INDEX "HotelCommercialOffer_one_current_status_per_hotel"
ON "HotelCommercialOffer" ("hotelSetupId", "status")
WHERE "status" IN ('DRAFT', 'PUBLISHED', 'ACCEPTED');

CREATE UNIQUE INDEX "HotelCheckoutAttempt_one_unresolved_per_contract"
ON "HotelCheckoutAttempt" ("contractId")
WHERE "status" IN ('CREATING', 'OPEN', 'REQUIRES_RECONCILIATION');

ALTER TABLE "HotelCommercialOffer" ADD CONSTRAINT "HotelCommercialOffer_money_check" CHECK (
  "currency" = 'USD'
  AND "fixedAmountMinor" BETWEEN 0 AND 99999999
  AND "baseAmountMinor" BETWEEN 0 AND 99999999
  AND "roomUnitAmountMinor" BETWEEN 0 AND 99999999
  AND "roomAllowance" BETWEEN 0 AND 500
  AND "recurringDiscountMinor" BETWEEN 0 AND 99999999
  AND "recurringSubtotalMinor" BETWEEN 0 AND 99999999
  AND "recurringAmountMinor" BETWEEN 0 AND 99999999
  AND "oneTimeTotalMinor" BETWEEN 0 AND 99999999
  AND "initialSubtotalMinor" BETWEEN 0 AND 99999999
  AND "recurringAmountMinor" = "recurringSubtotalMinor" - "recurringDiscountMinor"
  AND "initialSubtotalMinor" = "recurringAmountMinor" + "oneTimeTotalMinor"
  AND (
    ("pricingModel" = 'FIXED' AND "baseAmountMinor" = 0 AND "roomUnitAmountMinor" = 0 AND "recurringSubtotalMinor" = "fixedAmountMinor")
    OR ("pricingModel" = 'BASE_PLUS_ROOMS' AND "fixedAmountMinor" = 0 AND "recurringSubtotalMinor"::bigint = "baseAmountMinor"::bigint + "roomUnitAmountMinor"::bigint * "roomAllowance"::bigint)
  )
  AND jsonb_typeof("services") = 'array' AND jsonb_array_length("services") <= 30
  AND jsonb_typeof("oneTimeCharges") = 'array' AND jsonb_array_length("oneTimeCharges") <= 20
  AND "revision" > 0 AND "version" > 0
  AND ("validFrom" IS NULL OR "expiresAt" IS NULL OR "expiresAt" > "validFrom")
);

ALTER TABLE "HotelCommercialOffer" ADD CONSTRAINT "HotelCommercialOffer_publication_check" CHECK (
  "status" = 'DRAFT' OR (
    "snapshotHash" ~ '^[a-f0-9]{64}$' AND "snapshotHash" IS NOT NULL
    AND "publishedAt" IS NOT NULL AND "publishedByUserId" IS NOT NULL
    AND "recurringAmountMinor" >= 50 AND "roomAllowance" >= 1
    AND "taxMode" <> 'UNCONFIRMED' AND length("termsText") > 0
    AND jsonb_array_length("services") > 0
  )
);

ALTER TABLE "HotelCommercialOffer" ADD CONSTRAINT "HotelCommercialOffer_acceptance_check" CHECK (
  ("status" = 'ACCEPTED' AND "acceptedAt" IS NOT NULL AND "acceptedByUserId" IS NOT NULL)
  OR ("status" <> 'ACCEPTED' AND "acceptedAt" IS NULL AND "acceptedByUserId" IS NULL)
);

-- Defense in depth: even another writer cannot alter published money/terms or
-- turn an accepted agreement back into an initial unpaid offer.
CREATE FUNCTION "preserve_hotel_commercial_offer"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW."id", NEW."organizationId", NEW."hotelSetupId", NEW."revision", NEW."createdByUserId", NEW."createdAt")
    IS DISTINCT FROM ROW(OLD."id", OLD."organizationId", OLD."hotelSetupId", OLD."revision", OLD."createdByUserId", OLD."createdAt") THEN
    RAISE EXCEPTION 'HOTEL_COMMERCIAL_IDENTITY_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  IF OLD."status" <> 'DRAFT' AND ROW(
    NEW."currency", NEW."interval", NEW."pricingModel", NEW."fixedAmountMinor", NEW."baseAmountMinor", NEW."roomUnitAmountMinor", NEW."roomAllowance",
    NEW."recurringDiscountMinor", NEW."services", NEW."oneTimeCharges", NEW."termsText", NEW."validFrom", NEW."expiresAt", NEW."taxMode", NEW."taxBehavior",
    NEW."recurringSubtotalMinor", NEW."recurringAmountMinor", NEW."oneTimeTotalMinor", NEW."initialSubtotalMinor", NEW."snapshotHash", NEW."publishedAt", NEW."publishedByUserId"
  ) IS DISTINCT FROM ROW(
    OLD."currency", OLD."interval", OLD."pricingModel", OLD."fixedAmountMinor", OLD."baseAmountMinor", OLD."roomUnitAmountMinor", OLD."roomAllowance",
    OLD."recurringDiscountMinor", OLD."services", OLD."oneTimeCharges", OLD."termsText", OLD."validFrom", OLD."expiresAt", OLD."taxMode", OLD."taxBehavior",
    OLD."recurringSubtotalMinor", OLD."recurringAmountMinor", OLD."oneTimeTotalMinor", OLD."initialSubtotalMinor", OLD."snapshotHash", OLD."publishedAt", OLD."publishedByUserId"
  ) THEN RAISE EXCEPTION 'HOTEL_COMMERCIAL_PUBLISHED_IMMUTABLE' USING ERRCODE = '23514'; END IF;
  IF NOT (
    (OLD."status" = 'DRAFT' AND NEW."status" IN ('DRAFT', 'PUBLISHED'))
    OR (OLD."status" = 'PUBLISHED' AND NEW."status" IN ('PUBLISHED', 'ACCEPTED', 'WITHDRAWN', 'SUPERSEDED'))
    OR (OLD."status" IN ('ACCEPTED', 'WITHDRAWN', 'SUPERSEDED') AND NEW."status" = OLD."status")
  ) THEN RAISE EXCEPTION 'HOTEL_COMMERCIAL_TRANSITION_INVALID' USING ERRCODE = '23514'; END IF;
  IF OLD."status" = 'ACCEPTED' AND ROW(NEW."acceptedAt", NEW."acceptedByUserId") IS DISTINCT FROM ROW(OLD."acceptedAt", OLD."acceptedByUserId") THEN
    RAISE EXCEPTION 'HOTEL_COMMERCIAL_ACCEPTANCE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "HotelCommercialOffer_preserve_published" BEFORE UPDATE ON "HotelCommercialOffer"
FOR EACH ROW EXECUTE FUNCTION "preserve_hotel_commercial_offer"();

CREATE FUNCTION "preserve_hotel_billing_contract"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW."id", NEW."organizationId", NEW."hotelSetupId", NEW."acceptedOfferId") IS DISTINCT FROM ROW(OLD."id", OLD."organizationId", OLD."hotelSetupId", OLD."acceptedOfferId")
    OR (OLD."stripeSubscriptionId" IS NOT NULL AND NEW."stripeSubscriptionId" IS DISTINCT FROM OLD."stripeSubscriptionId")
    OR (OLD."stripeCustomerId" IS NOT NULL AND NEW."stripeCustomerId" IS DISTINCT FROM OLD."stripeCustomerId")
    OR (OLD."livemode" IS NOT NULL AND NEW."livemode" IS DISTINCT FROM OLD."livemode") THEN
    RAISE EXCEPTION 'HOTEL_BILLING_CONTRACT_IDENTITY_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "HotelBillingContract_preserve_identity" BEFORE UPDATE ON "HotelBillingContract"
FOR EACH ROW EXECUTE FUNCTION "preserve_hotel_billing_contract"();
