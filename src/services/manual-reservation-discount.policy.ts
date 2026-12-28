import {applyAccommodationDiscountToQuote} from "./direct-booking-discounts.policy";

export type ManualDiscountSpec={kind:"PERCENT"|"FIXED";valueMinor:number};
type DiscountSnapshot=ManualDiscountSpec&{version:1;scope:"ACCOMMODATION";appliedAmountCents:number};
type Pricing={
 nightlySubtotal:number;cleaningFee:number;amenitiesTotal:number;
 taxes:Array<{id:string;name:string;percentage:number;amount:number}>;
};
type DiscountFields={
 manualDiscountSnapshot:DiscountSnapshot;
 accommodationSubtotalBeforeDiscount:number;
 accommodationDiscountTotal:number;
 accommodationSubtotalAfterDiscount:number;
};
const isRecord=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==="object"&&!Array.isArray(x);
export class InvalidManualDiscount extends Error{
 constructor(public code:"INVALID_MANUAL_DISCOUNT"|"DISCOUNT_EXCEEDS_ACCOMMODATION"|"MANUAL_DISCOUNT_SNAPSHOT_INVALID"="INVALID_MANUAL_DISCOUNT"){super(code);}
}
// Values are integer basis points (percentage) or integer cents (fixed USD).
export function parseManualDiscount(value:unknown):ManualDiscountSpec|null{
 if(value===undefined||value===null)return null;
 if(!isRecord(value)||Object.keys(value).sort().join(",")!=="kind,valueMinor"||
   (value.kind!=="PERCENT"&&value.kind!=="FIXED")||typeof value.valueMinor!=="number"||
   !Number.isSafeInteger(value.valueMinor)||value.valueMinor<=0||
   (value.kind==="PERCENT"&&value.valueMinor>10000))throw new InvalidManualDiscount();
 return {kind:value.kind,valueMinor:value.valueMinor};
}
export function parseManualDiscountQuery(kind:unknown,minor:unknown):ManualDiscountSpec|null{
 if(kind===undefined&&minor===undefined)return null;
 if(typeof kind!=="string"||typeof minor!=="string"||!/^[1-9]\d*$/.test(minor))throw new InvalidManualDiscount();
 return parseManualDiscount({kind,valueMinor:Number(minor)});
}
export function readManualDiscountSnapshot(pricing:unknown):ManualDiscountSpec|null{
 if(!isRecord(pricing)||pricing.manualDiscountSnapshot===undefined)return null;
 const s=pricing.manualDiscountSnapshot;
 if(!isRecord(s)||s.version!==1||s.scope!=="ACCOMMODATION"||typeof s.appliedAmountCents!=="number"||
    !Number.isSafeInteger(s.appliedAmountCents)||s.appliedAmountCents<0)throw new InvalidManualDiscount("MANUAL_DISCOUNT_SNAPSHOT_INVALID");
 try{return parseManualDiscount({kind:s.kind,valueMinor:s.valueMinor});}
 catch{throw new InvalidManualDiscount("MANUAL_DISCOUNT_SNAPSHOT_INVALID");}
}
export function sameManualDiscount(a:ManualDiscountSpec|null,b:ManualDiscountSpec|null){
 return a===null&&b===null||!!a&&!!b&&a.kind===b.kind&&a.valueMinor===b.valueMinor;
}
// Reuse Direct Booking's accommodation-subtotal and tax application, not its
// automatic marketing rules. New reservations reject a fixed discount greater
// than the lodging amount. For subsequent date changes the accepted fixed
// credit is retained up to the new accommodation subtotal, never beyond it.
export function applyManualReservationDiscount<T extends Pricing>(pricing:T,spec:ManualDiscountSpec|null,existingStay=false):T&Partial<DiscountFields>{
 if(!spec)return pricing;
 const original=Math.round(pricing.nightlySubtotal*100);
 if(!Number.isSafeInteger(original)||original<0)throw new InvalidManualDiscount();
 const requested=spec.kind==="PERCENT"?Number((BigInt(original)*BigInt(spec.valueMinor)+5000n)/10000n):spec.valueMinor;
 if(requested>original&&!existingStay)throw new InvalidManualDiscount("DISCOUNT_EXCEEDS_ACCOMMODATION");
 const applied=Math.min(original,requested);
 const discounted=applyAccommodationDiscountToQuote(pricing,{
  accommodationSubtotalBeforeDiscount:original/100,accommodationDiscountTotal:applied/100,
  accommodationSubtotalAfterDiscount:(original-applied)/100,discounts:[],
 });
 const manualDiscountSnapshot:DiscountSnapshot={version:1,scope:"ACCOMMODATION",...spec,appliedAmountCents:applied};
 return {...discounted,manualDiscountSnapshot};
}
export function manualDiscountBreakdownFields(pricing:Partial<DiscountFields>){
 return pricing.manualDiscountSnapshot?{
  manualDiscountSnapshot:pricing.manualDiscountSnapshot,
  accommodationSubtotalBeforeDiscount:pricing.accommodationSubtotalBeforeDiscount,
  accommodationDiscountTotal:pricing.accommodationDiscountTotal,
  accommodationSubtotalAfterDiscount:pricing.accommodationSubtotalAfterDiscount,
 }:{};
}
