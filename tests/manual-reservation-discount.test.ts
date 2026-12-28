import assert from "node:assert/strict";
import test from "node:test";
import {applyManualReservationDiscount,parseManualDiscount,parseManualDiscountQuery,readManualDiscountSnapshot} from "../src/services/manual-reservation-discount.policy";
const pricing={nightlySubtotal:200,cleaningFee:30,amenitiesTotal:20,taxes:[{id:"a",name:"Tax",percentage:10,amount:25}],taxableSubtotal:250,taxesTotal:25,totalAmount:275,totalAmountCents:27500};
test("manual percentage reuses lodging-only discount and tax calculation",()=>{
 const p=applyManualReservationDiscount(pricing,parseManualDiscountQuery("PERCENT","1000"));
 assert.equal(p.accommodationDiscountTotal,20);assert.equal(p.cleaningFee,30);assert.equal(p.amenitiesTotal,20);assert.equal(p.taxableSubtotal,230);assert.equal(p.taxesTotal,23);assert.equal(p.totalAmountCents,25300);
 assert.deepEqual(readManualDiscountSnapshot(p),{kind:"PERCENT",valueMinor:1000});
 assert.strictEqual(applyManualReservationDiscount(pricing,null),pricing);
});
test("fixed dollar discount and reductions remain lodging-only",()=>{
 const d={kind:"FIXED",valueMinor:2500} as const;
 const p=applyManualReservationDiscount(pricing,d);assert.equal(p.totalAmountCents,24750);
 const reduced=applyManualReservationDiscount({...pricing,nightlySubtotal:10},readManualDiscountSnapshot(p),true);
 assert.equal(reduced.accommodationDiscountTotal,10);assert.equal(reduced.totalAmountCents,5500);
 assert.throws(()=>applyManualReservationDiscount({...pricing,nightlySubtotal:10},d),/DISCOUNT_EXCEEDS_ACCOMMODATION/);
 assert.deepEqual(readManualDiscountSnapshot(reduced),d);
});
test("invalid, excessive, tampered discounts fail closed",()=>{
 for(const v of [{kind:"PERCENT",valueMinor:10001},{kind:"FIXED",valueMinor:0},{kind:"FIXED",valueMinor:-1},{kind:"FIXED",valueMinor:1.1},{kind:"FIXED",valueMinor:"10"},{kind:"FOO",valueMinor:10}])assert.throws(()=>parseManualDiscount(v),/INVALID_MANUAL_DISCOUNT/);
 assert.throws(()=>readManualDiscountSnapshot({manualDiscountSnapshot:{version:1,scope:"TOTAL",kind:"FIXED",valueMinor:100,appliedAmountCents:100}}),/MANUAL_DISCOUNT_SNAPSHOT_INVALID/);
 assert.throws(()=>parseManualDiscountQuery("FIXED",undefined),/INVALID_MANUAL_DISCOUNT/);
});
