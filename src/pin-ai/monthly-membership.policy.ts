/** Monthly Pin AI commercial policy. Isolated candidate; no provider I/O. */
export const PIN_AI_MONTHLY_TERMS = Object.freeze({ version: "pin-ai-usd-10-property-monthly-v3", amountCents: 1000, currency: "USD", interval: "month" as const, unit: "PROPERTY" as const });
export type Enrollment = {
  organizationId: string; propertyId: string; active: boolean; exempt: boolean;
  termsVersion: string | null; acceptedBy: string | null; acceptedAt: Date | null;
};
export function eligibleMonthlyProperty(property: Enrollment, organizationId: string, now: Date): boolean {
  return !!organizationId && !!property.propertyId && property.organizationId === organizationId && property.active && !property.exempt
    && property.termsVersion === PIN_AI_MONTHLY_TERMS.version && !!property.acceptedBy && !!property.acceptedAt
    && Number.isFinite(+property.acceptedAt) && +property.acceptedAt <= +now;
}
export function monthlyPinAIQuote(organizationId: string, properties: readonly Enrollment[], now: Date) {
  if (!organizationId || !Number.isFinite(+now)) throw Error("PIN_AI_MONTHLY_INVALID_SCOPE");
  const propertyIds = [...new Set(properties.filter(property => eligibleMonthlyProperty(property, organizationId, now)).map(property=>property.propertyId))].sort();
  return { propertyIds, quantity: propertyIds.length, amountCents: propertyIds.length * PIN_AI_MONTHLY_TERMS.amountCents, currency: PIN_AI_MONTHLY_TERMS.currency };
}
export type MonthlyPaidCoverage = {
  organizationId: string; subscriptionId: string; invoiceId: string; priceId: string;
  status: "PAID" | "PENDING" | "FAILED" | "REVOKED"; paidPropertyIds: readonly string[];
  paidFrom: Date; paidThrough: Date;
};
/** A desired activation/active Stripe subscription alone cannot authorize usage. */
export function monthlyPinAIAllowed(input: {
  property: Enrollment; organizationId: string; organizationEnabled: boolean; baseMembershipUsable: boolean;
  expectedSubscriptionId: string; expectedPriceId: string; paidCoverage: MonthlyPaidCoverage | null; now: Date;
}): boolean {
  const { property, organizationId, now, paidCoverage: coverage } = input;
  if (!input.organizationEnabled || !input.baseMembershipUsable || !property.active || property.organizationId !== organizationId) return false;
  if (property.exempt) return true; // Existing exemption remains outside the paid path.
  if (!eligibleMonthlyProperty(property, organizationId, now) || !coverage) return false;
  return coverage.organizationId === organizationId && !!coverage.invoiceId && !!input.expectedSubscriptionId && !!input.expectedPriceId
    && coverage.subscriptionId === input.expectedSubscriptionId && coverage.priceId === input.expectedPriceId && coverage.status === "PAID"
    && coverage.paidPropertyIds.includes(property.propertyId) && +coverage.paidFrom <= +now && +now < +coverage.paidThrough;
}

export const PIN_AI_MONTHLY_SUBSCRIPTION_FLOW = "pin_ai_monthly_membership";
/** Add-on subscriptions have independent billing ownership. Never feed them
 * through a base membership synchronizer even if customer/org IDs match. */
export function isPinAIMonthlySubscription(subscription: {metadata?: Record<string, unknown> | null; items?: {data?: readonly {price?: {id?: string} | null}[]}}, env: Readonly<Record<string,string|undefined>> = process.env): boolean {
  const addonPriceId=env.STRIPE_PRICE_PIN_AI_PROPERTY_MONTHLY?.trim();
  return subscription.metadata?.flow===PIN_AI_MONTHLY_SUBSCRIPTION_FLOW || (!!addonPriceId && (subscription.items?.data??[]).some(item=>item.price?.id===addonPriceId));
}
export function assertBaseMembershipSubscription(subscription: Parameters<typeof isPinAIMonthlySubscription>[0], env: Readonly<Record<string,string|undefined>> = process.env): void {
  if(isPinAIMonthlySubscription(subscription,env))throw Error("PIN_AI_MONTHLY_SUBSCRIPTION_REQUIRES_SEPARATE_RECONCILIATION");
}
