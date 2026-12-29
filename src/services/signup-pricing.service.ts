export const haasMonthlyAmounts = {
  essential: { 12: 5999, 24: 4999 },
  pro: { 12: 7999, 24: 6999 },
  elite: { 12: 8999, 24: 7999 },
} as const;

export function resolveHaasPrice(selection: any, locks: number, interval: string, env: Record<string, string | undefined> = process.env) {
  if (selection?.termMonths === undefined) return null; // Preserve existing 24-month checkout links.
  const model = selection.lock as keyof typeof haasMonthlyAmounts;
  const term = selection.termMonths;
  if (selection.plan !== 'haas' || !Object.hasOwn(haasMonthlyAmounts, model) || (term !== 12 && term !== 24)
    || locks !== 1 || interval !== 'monthly' || !['none', undefined, ''].includes(selection.smartDevices)) {
    throw new Error('INVALID_HAAS_SELECTION');
  }
  const priceId = env[`STRIPE_PRICE_HAAS_${model.toUpperCase()}_${term}_MONTHLY`]?.trim();
  if (!priceId) throw new Error('HAAS_PRICE_NOT_CONFIGURED');
  return { priceId, amount: haasMonthlyAmounts[model][term as 12 | 24], termMonths: term as 12 | 24,
    selection: { plan: 'haas', lock: model, termMonths: term, smartDevices: 'none' } };
}

export function assertMonthlyPrice(price: any, amount: number, interval: 'month' | 'year' = 'month') {
  if (!price?.active || price.currency !== 'usd' || price.unit_amount !== amount || price.type !== 'recurring'
    || price.tax_behavior !== 'exclusive' || price.billing_scheme !== 'per_unit' || price.transform_quantity
    || price.recurring?.interval !== interval || price.recurring.interval_count !== 1
    || price.recurring.usage_type !== 'licensed') throw new Error('SUBSCRIPTION_PRICE_MISMATCH');
}

export function haasPriceIds(env: Record<string, string | undefined> = process.env) {
  return [...Object.keys(haasMonthlyAmounts).flatMap(model => [12,24].map(term => env[`STRIPE_PRICE_HAAS_${model.toUpperCase()}_${term}_MONTHLY`])),
    ...(env.STRIPE_PRICE_HAAS_LEGACY_IDS ?? "").split(",")]
    .filter((id): id is string => Boolean(id?.trim())).map(id => id.trim());
}

/** Keep existing Stripe Prices recognizable after the price change. New checkout
 * is opt-in and fails closed rather than falling back to the previous amount. */
export function platformPricingOffers(env: Readonly<Record<string, string | undefined>> = process.env) {
  const v2 = env.PLATFORM_PRICING_V2_ENABLED === "true";
  return [
    { label: "Plataforma mensual / Monthly platform", key: v2 ? "STRIPE_PRICE_PLATFORM_BASIC_MONTHLY" : "STRIPE_PRICE_PLATFORM_MONTHLY", amount: v2 ? 2999 : 3999, interval: "month" as const },
    { label: "Plataforma anual / Annual platform", key: v2 ? "STRIPE_PRICE_PLATFORM_BASIC_YEARLY" : "STRIPE_PRICE_PLATFORM_YEARLY", amount: v2 ? 29990 : 39990, interval: "year" as const },
  ];
}
export function platformPriceIds(env: Readonly<Record<string, string | undefined>> = process.env) {
  return [env.STRIPE_PRICE_PLATFORM_MONTHLY, env.STRIPE_PRICE_PLATFORM_YEARLY,
    env.STRIPE_PRICE_PLATFORM_BASIC_MONTHLY, env.STRIPE_PRICE_PLATFORM_BASIC_YEARLY]
    .map(id => id?.trim()).filter((id): id is string => Boolean(id));
}
export function resolvePlatformPrice(interval: "monthly" | "yearly", env: Readonly<Record<string, string | undefined>> = process.env) {
  const offer = platformPricingOffers(env)[interval === "yearly" ? 1 : 0];
  return { ...offer, priceId: env[offer.key]?.trim() ?? "" };
}
