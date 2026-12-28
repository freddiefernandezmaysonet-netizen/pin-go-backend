import {Resend} from "resend";
import {createResendPaymentNoticeSender} from "./manual-reservation-payment.notice";
export function manualStripeLiveMode(env:NodeJS.ProcessEnv=process.env){
 const key=String(env.STRIPE_SECRET_KEY??"").trim();
 if(/^(?:sk|rk)_live_/.test(key))return true;
 if(/^(?:sk|rk)_test_/.test(key))return false;
 throw Error("STRIPE_MODE_UNVERIFIED");
}
export function runtimeManualPaymentNotice(env:NodeJS.ProcessEnv=process.env){
 const key=String(env.RESEND_API_KEY??"").trim();
 return key?createResendPaymentNoticeSender(new Resend(key)):undefined;
}

// Pausing issuance must not strand already issued Checkout requests or reviews.
// Configure this recovery/management gate on the API as well as the recovery worker.
export function manualPaymentIssuanceEnabled(env:NodeJS.ProcessEnv=process.env){
 return env.MANUAL_STRIPE_PAYMENT_ENABLED==="true";
}
export function manualPaymentManagementEnabled(env:NodeJS.ProcessEnv=process.env){
 return manualPaymentIssuanceEnabled(env)||env.MANUAL_STRIPE_PAYMENT_RECOVERY_ENABLED==="true";
}
