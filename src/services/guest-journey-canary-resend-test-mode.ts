import { isCanaryMessageId } from "./guest-journey-canary-receipt-scope.js";

export const RESEND_QA_RECIPIENT = "delivered+apms-precheckin@resend.dev";
export const RESEND_QA_SENDER = "Pin&Go QA <onboarding@resend.dev>";

/** Only the labelled synthetic provider address is allowed. Ordinary mail
 * continues using the existing configured sender and client. */
export function resolveCanaryResendTestMode(env: NodeJS.ProcessEnv, messageLogId: string | undefined, to: string) {
  if (env.GUEST_JOURNEY_CANARY_RESEND_TEST_MODE !== "1" || !messageLogId) return null;
  const apiKey = (env.GUEST_JOURNEY_CANARY_RESEND_TEST_API_KEY ?? "").trim();
  const accountKey = (env.GUEST_JOURNEY_CANARY_RESEND_TEST_ACCOUNT_KEY ?? "").trim();
  if (env.GUEST_JOURNEY_CANARY_EXECUTE !== "1" ||
      env.GUEST_JOURNEY_CANARY_EMAIL_CALLBACK_ENABLED !== "1" ||
      env.MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED !== "1" ||
      !isCanaryMessageId(messageLogId) || to !== RESEND_QA_RECIPIENT ||
      env.GUEST_JOURNEY_CANARY_EMAIL !== RESEND_QA_RECIPIENT ||
      !apiKey.startsWith("re_") || apiKey.length < 8 ||
      apiKey === (env.RESEND_API_KEY ?? "").trim() ||
      !/^[a-zA-Z0-9_-]{1,100}$/.test(accountKey) ||
      accountKey !== (env.MESSAGE_DELIVERY_RESEND_ACCOUNT_KEY ?? "").trim()) {
    throw Error("APMS_RESEND_QA_TEST_CONFIGURATION_INVALID");
  }
  return {apiKey, accountKey, from:RESEND_QA_SENDER};
}
