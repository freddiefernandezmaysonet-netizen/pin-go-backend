import assert from "node:assert/strict";
import test from "node:test";
import {calculateManualPaymentBalance,planManualPaymentRefund} from "./manual-reservation-payment-balance";
function fixture(){
 return {accountId:"acct_fixture",currency:"usd",originalPaymentIntentId:"pi_original",originalAmountCents:43800,
 amountCollectedCents:53800,additional:[{modificationId:"mod_1",paymentIntentId:"pi_extra",additionalChargeCents:10000,
 stripeConnectedAccountId:"acct_fixture",currency:"usd",status:"APPLIED",stripePaymentStatus:"paid"}],
 providerEvidence:[{paymentIntentId:"pi_extra",accountId:"acct_fixture",currency:"usd",receivedCents:10000,refundedCents:0,status:"succeeded"},
 {paymentIntentId:"pi_original",accountId:"acct_fixture",currency:"usd",receivedCents:43800,refundedCents:0,status:"succeeded"}]};
}
test("original and additional charges support a full cancellation without exceeding either payment",()=>{
 const balance=calculateManualPaymentBalance(fixture());assert.equal(balance.availableCents,53800);
 assert.deepEqual(planManualPaymentRefund(balance,53800),[{paymentIntentId:"pi_original",amountCents:43800},{paymentIntentId:"pi_extra",amountCents:10000}]);
 assert.deepEqual(planManualPaymentRefund(balance,0),[]);
});
test("a previous confirmed reduction cannot be refunded twice",()=>{
 const f=fixture();f.providerEvidence[1].refundedCents=5000;
 const b=calculateManualPaymentBalance(f);assert.equal(b.availableCents,48800);
 assert.deepEqual(planManualPaymentRefund(b,48800),[{paymentIntentId:"pi_original",amountCents:38800},{paymentIntentId:"pi_extra",amountCents:10000}]);
 assert.throws(()=>planManualPaymentRefund(b,53800),/REFUND_AMOUNT_INVALID/);
});
test("pending, inconsistent or foreign evidence cannot authorize a refund plan",()=>{
 for(const patch of [{status:"processing"},{currency:"eur"},{accountId:"acct_other"},{receivedCents:9999},{refundedCents:10001},{paymentIntentId:"pi_original"}]){
  const f=fixture();Object.assign(f.providerEvidence[0],patch);assert.throws(()=>calculateManualPaymentBalance(f),/BALANCE_REVIEW_REQUIRED/);
 }
});
test("applied status, exact amount, unique intent and original evidence are required",()=>{
 for(const patch of [{status:"AWAITING_PAYMENT"},{stripePaymentStatus:"unpaid"},{stripeConnectedAccountId:"acct_other"},{additionalChargeCents:11000},{paymentIntentId:"pi_original"}]){
  const f=fixture();Object.assign(f.additional[0],patch);assert.throws(()=>calculateManualPaymentBalance(f),/BALANCE_REVIEW_REQUIRED/);
 }
 const f=fixture();f.amountCollectedCents=43800;assert.throws(()=>calculateManualPaymentBalance(f),/BALANCE_REVIEW_REQUIRED/);
});
