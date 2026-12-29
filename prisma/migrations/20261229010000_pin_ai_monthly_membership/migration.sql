CREATE TABLE "PinAIMonthlyMembership" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "propertyId" TEXT NOT NULL,
  "revision" INTEGER NOT NULL DEFAULT 1,
  "state" TEXT NOT NULL DEFAULT 'CHECKOUT_PENDING',
  "termsVersion" TEXT NOT NULL,
  "acceptedBy" TEXT NOT NULL,
  "acceptedAt" TIMESTAMP(3) NOT NULL,
  "consentPropertyRevision" INTEGER NOT NULL,
  "consentOrganizationRevision" INTEGER NOT NULL,
  "stripeCustomerId" TEXT NOT NULL,
  "stripePriceId" TEXT NOT NULL,
  "stripeCheckoutSessionId" TEXT,
  "stripeSubscriptionId" TEXT,
  "stripeInvoiceId" TEXT,
  "stripeChargeId" TEXT,
  "stripePaymentIntentId" TEXT,
  "paidFrom" TIMESTAMP(3),
  "paidThrough" TIMESTAMP(3),
  "cancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false,
  "lastVerifiedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PinAIMonthlyMembership_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PinAIMonthlyMembership_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PinAIMonthlyMembership_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "Property"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "PinAIMonthlyMembership_propertyId_key" ON "PinAIMonthlyMembership"("propertyId");
CREATE UNIQUE INDEX "PinAIMonthlyMembership_stripeCheckoutSessionId_key" ON "PinAIMonthlyMembership"("stripeCheckoutSessionId");
CREATE UNIQUE INDEX "PinAIMonthlyMembership_stripeSubscriptionId_key" ON "PinAIMonthlyMembership"("stripeSubscriptionId");
CREATE INDEX "PinAIMonthlyMembership_organizationId_state_idx" ON "PinAIMonthlyMembership"("organizationId", "state");
