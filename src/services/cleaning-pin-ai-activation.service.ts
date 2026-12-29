import { pinAIConnectBillingAllows } from "../pin-ai/fee-connect.service.js";
import { pinAIHybridBillingAllows } from "../pin-ai/billing-terms.js";
import {PIN_AI_MONTHLY_TERMS} from "../pin-ai/monthly-membership.policy.js";
import {PIN_AI_HAAS_INCLUDED_TERMS} from "../pin-ai/haas-inclusion.policy.js";
import { commercialPinAIEnabled, type ActivationDb, type ActivationEnvironment } from "../pin-ai/property-activation.js";

/** Staff recovery uses property consent, not the guest conversation window or
 * fee exemption. No legacy reservation pilot grants cleaner hardware authority. */
export async function cleaningPinAIRecoveryAllowed(db: ActivationDb,
  scope: { organizationId: string; propertyId: string }, now = new Date(), env: ActivationEnvironment = process.env) {
  // Guest fee exemptions do not broaden staff hardware authority.
  const property = await db.property.findFirst({ where: { id: scope.propertyId, organizationId: scope.organizationId, status: "ACTIVE" },
    select: { pinAITermsVersion:true,pinAITermsAcceptedAt: true, pinAITermsAcceptedBy: true, organization: { select: { stripeConnectAccountId: true } } } });
  const v3=property?.pinAITermsVersion===PIN_AI_MONTHLY_TERMS.version||property?.pinAITermsVersion===PIN_AI_HAAS_INCLUDED_TERMS.version;
  if (!v3 && (env.PIN_AI_RESERVATION_FEE_RECORDING_ENABLED !== "true" ||
    !(env.PIN_AI_HYBRID_BILLING_ENABLED === "true" ? pinAIHybridBillingAllows(env, scope.organizationId) :
      pinAIConnectBillingAllows(env, scope.organizationId)))) return false;
  if (await commercialPinAIEnabled(db, env, scope) !== true) return false;
  return !!property?.organization.stripeConnectAccountId && !!property.pinAITermsAcceptedBy && !!property.pinAITermsAcceptedAt && property.pinAITermsAcceptedAt <= now;
}
