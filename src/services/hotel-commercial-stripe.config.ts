/** Configuration only. Runtime provider checks still verify Stripe's mode,
 * tax settings/registrations/codes and the dedicated portal configuration. */
export type HotelCommercialStripeConfig = {
  enabled: boolean;
  livemode: boolean;
  appOrigin: string;
  portalConfigurationId: string | null;
  automaticTaxReady: boolean;
  recurringTaxCode: string | null;
  oneTimeTaxCode: string | null;
};

export function readHotelCommercialStripeConfig(env: NodeJS.ProcessEnv = process.env): HotelCommercialStripeConfig {
  const mode = env.HOTEL_COMMERCIAL_STRIPE_MODE;
  const key = (env.STRIPE_SECRET_KEY ?? "").trim();
  const keyMode = /^(?:sk|rk)_live_/.test(key) ? "live" :
    /^(?:sk|rk)_test_/.test(key) ? "test" : null;
  let appOrigin = "";
  try {
    const url = new URL(env.APP_URL ?? "");
    if (!url.username && !url.password && !url.search && !url.hash &&
      (url.protocol === "https:" || (mode === "test" && url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) appOrigin = url.origin;
  } catch { /* Missing/invalid configuration keeps Checkout disabled. */ }
  const recurringTaxCode = /^txcd_\d+$/.test(env.HOTEL_COMMERCIAL_RECURRING_TAX_CODE ?? "") ? env.HOTEL_COMMERCIAL_RECURRING_TAX_CODE! : null;
  const oneTimeTaxCode = /^txcd_\d+$/.test(env.HOTEL_COMMERCIAL_ONE_TIME_TAX_CODE ?? "") ? env.HOTEL_COMMERCIAL_ONE_TIME_TAX_CODE! : null;
  return {
    enabled: env.HOTEL_COMMERCIAL_CHECKOUT_ENABLED === "true" && Boolean(appOrigin) &&
      (mode === "test" || mode === "live") && mode === keyMode,
    livemode: mode === "live", appOrigin,
    portalConfigurationId: /^bpc_[a-zA-Z0-9]+$/.test(env.HOTEL_COMMERCIAL_PORTAL_CONFIGURATION_ID ?? "") ? env.HOTEL_COMMERCIAL_PORTAL_CONFIGURATION_ID! : null,
    automaticTaxReady: env.HOTEL_COMMERCIAL_TAX_READY === "true" && Boolean(recurringTaxCode),
    recurringTaxCode, oneTimeTaxCode,
  };
}

export function getHotelCommercialBillingCapabilities(env: NodeJS.ProcessEnv = process.env) {
  const config = readHotelCommercialStripeConfig(env);
  return { billingEnabled: config.enabled, automaticTaxReady: config.enabled && config.automaticTaxReady && Boolean(config.oneTimeTaxCode),
    portalConfigured: config.enabled && Boolean(config.portalConfigurationId) };
}
