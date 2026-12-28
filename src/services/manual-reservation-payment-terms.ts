import {renderCancellationPolicySnapshot,type CancellationPolicySnapshot} from "./cancellation-policy.service";
/** Render exactly the policy frozen into the request, before a hold or
 * Checkout is created. Stripe displays submit text adjacent to Pay.
 * Never truncate a rule to fit: reject the request instead. */
export function manualPaymentTerms(snapshot:CancellationPolicySnapshot,locale:"es"|"en",checkIn:Date){
 const p=renderCancellationPolicySnapshot({snapshot,preferredLanguage:locale,checkIn});
 const text=[p.title,p.summary,p.refundBasisDisclosure,p.feeDisclosure,p.nonRefundableScenarioDisclosure,
  p.approvalNote,p.automationNote,p.selfCancellationNote,
  locale==="es"?"Al pagar, aceptas esta política de cancelación y reembolso.":"By paying, you accept this cancellation and refund policy."].filter(Boolean).join("\n");
 if(!text||text.length>1200)throw Error("PAYMENT_TERMS_TOO_LONG");
 return text;
}
