import {PIN_AI_MONTHLY_TERMS,monthlyPinAIAllowed} from "./monthly-membership.policy.js";
import {PIN_AI_HAAS_INCLUDED_TERMS,lookupPropertyHaasCoverage} from "./haas-inclusion.policy.js";
import type { PrismaClient } from "@prisma/client";
import { PIN_AI_BILLING_TERMS, pinAIBillingTerms, pinAIHybridBillingAllows } from "./billing-terms.js";
import { pinAIConnectBillingAllows, pinAIAllOrganizationsAvailable } from "./fee-connect.service.js";

export type ActivationEnvironment = Readonly<Record<string, string | undefined>>;
export type ActivationDb = Pick<PrismaClient, "property"> & Partial<Pick<PrismaClient,"pinAIMonthlyMembership"|"subscription"|"pendingSignup"|"lock">>;
export type ActivationScope = { organizationId: string; propertyId: string };

export function propertyActivationEnabled(env: ActivationEnvironment) {
  return env.PIN_AI_PROPERTY_ACTIVATION_ENABLED === "true";
}

// null means the organization is still on the existing pilot. A configured
// organization never falls back to a reservation allowlist after being disabled.
export async function commercialPinAIEnabled(db: ActivationDb, env: ActivationEnvironment, scope: ActivationScope): Promise<boolean | null> {
  if (!propertyActivationEnabled(env)) return null;
  const row = await db.property.findFirst({
    where: { id: scope.propertyId, organizationId: scope.organizationId, status: "ACTIVE" },
    select: { pinAIEnabled: true, pinAITermsVersion: true, pinAIFeeExempt: true, pinAITermsAcceptedBy:true,pinAITermsAcceptedAt:true, organization: { select: { pinAIEnabled: true, pinAIRevision: true, stripeConnectAccountId: true } } },
  });
  if (!row) return false;
  if (row.organization.pinAIRevision === 0) return pinAIAllOrganizationsAvailable(env) ? false : null;
  if(row.pinAITermsVersion===PIN_AI_HAAS_INCLUDED_TERMS.version){
    if(!row.organization.pinAIEnabled||!row.pinAIEnabled||!row.pinAITermsAcceptedAt||!row.pinAITermsAcceptedBy||!db.subscription||!db.pendingSignup||!db.lock)return false;
    return await lookupPropertyHaasCoverage({subscription:db.subscription,pendingSignup:db.pendingSignup,lock:db.lock},scope)==="INCLUDED";
  }
  if(row.pinAITermsVersion===PIN_AI_MONTHLY_TERMS.version){
    if(!db.pinAIMonthlyMembership||!db.subscription)return false;
    const [monthly,base]=await Promise.all([db.pinAIMonthlyMembership.findUnique({where:{propertyId:scope.propertyId}}),db.subscription.findUnique({where:{organizationId:scope.organizationId},select:{status:true,stripeCustomerId:true}})]);
    const paid=monthly?.state==="PAID"&&monthly.paidFrom&&monthly.paidThrough&&monthly.stripeSubscriptionId&&monthly.stripeInvoiceId&&monthly.organizationId===scope.organizationId&&monthly.stripeCustomerId===base?.stripeCustomerId;
    return monthlyPinAIAllowed({property:{organizationId:scope.organizationId,propertyId:scope.propertyId,active:row.pinAIEnabled,exempt:row.pinAIFeeExempt,termsVersion:row.pinAITermsVersion,acceptedBy:row.pinAITermsAcceptedBy,acceptedAt:row.pinAITermsAcceptedAt},organizationId:scope.organizationId,organizationEnabled:row.organization.pinAIEnabled,baseMembershipUsable:!!base&&["ACTIVE","TRIALING"].includes(base.status),expectedPriceId:monthly?.stripePriceId??"",expectedSubscriptionId:monthly?.stripeSubscriptionId??"",paidCoverage:paid?{organizationId:monthly.organizationId,subscriptionId:monthly.stripeSubscriptionId!,invoiceId:monthly.stripeInvoiceId!,priceId:monthly.stripePriceId,status:"PAID",paidPropertyIds:[monthly.propertyId],paidFrom:monthly.paidFrom!,paidThrough:monthly.paidThrough!}:null,now:new Date()});
  }

  return row.organization.pinAIEnabled && row.pinAIEnabled && (row.pinAITermsVersion === pinAIBillingTerms(env).version || (row.pinAIFeeExempt && row.pinAITermsVersion === PIN_AI_BILLING_TERMS.version)) &&
    (row.pinAIFeeExempt === true || (env.PIN_AI_RESERVATION_FEE_RECORDING_ENABLED === "true" &&
      (env.PIN_AI_HYBRID_BILLING_ENABLED === "true" ? pinAIHybridBillingAllows(env, scope.organizationId) :
        !!row.organization.stripeConnectAccountId && pinAIConnectBillingAllows(env, scope.organizationId))));
}

// Existing cases remain readable/actionable by their authorized host after new
// conversations are disabled. This does not permit new guest reports or sends.
export async function commercialIncidentPropertyIds(db: ActivationDb, env: ActivationEnvironment, organizationId?: string) {
  if (!propertyActivationEnabled(env)) return [] as string[];
  const rows = await db.property.findMany({ where: {
    ...(organizationId ? { organizationId } : {}), pinAIRevision: { gt: 0 },
    organization: { pinAIRevision: { gt: 0 } },
  }, select: { id: true } });
  return rows.map(row => row.id);
}

export function commercialIncidentRuntimeReady(env: ActivationEnvironment) {
  return env.PIN_AI_INCIDENT_ENABLED === "true" && env.PIN_AI_HOST_INCIDENT_ENABLED === "true";
}

export async function commercialIncidentHistoryAllowed(db: ActivationDb, env: ActivationEnvironment, scope: ActivationScope) {
  if (!propertyActivationEnabled(env)) return false;
  return !!await db.property.findFirst({ where: { id: scope.propertyId, organizationId: scope.organizationId,
    pinAIRevision: { gt: 0 }, organization: { pinAIRevision: { gt: 0 } } }, select: { id: true } });
}
