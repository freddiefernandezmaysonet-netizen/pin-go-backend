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
// Issuance needs an explicit scope as well as the master switch. Missing or
// invalid scope fails closed; a single exact property ID is the pilot scope.
// A later separately authorized rollout can set ALL explicitly.
function manualPaymentScope(env:NodeJS.ProcessEnv){
 const scope=env.MANUAL_STRIPE_PAYMENT_SCOPE;
 return scope==="ALL"||typeof scope==="string"&&/^[A-Za-z0-9_-]{8,128}$/.test(scope)?scope:null;
}
export function manualPaymentIssuanceEnabled(env:NodeJS.ProcessEnv=process.env){
 return env.MANUAL_STRIPE_PAYMENT_ENABLED==="true"&&manualPaymentScope(env)!==null;
}
export function manualPaymentIssuanceEnabledForProperty(propertyId:unknown,env:NodeJS.ProcessEnv=process.env){
 if(!manualPaymentIssuanceEnabled(env)||typeof propertyId!=="string"||!propertyId)return false;
 const scope=manualPaymentScope(env);
 return scope==="ALL"||scope===propertyId;
}
export function manualPaymentManagementEnabled(env:NodeJS.ProcessEnv=process.env){
 return manualPaymentIssuanceEnabled(env)||env.MANUAL_STRIPE_PAYMENT_RECOVERY_ENABLED==="true";
}
