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
