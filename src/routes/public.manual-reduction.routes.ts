import {manualPaymentIssuanceEnabled,manualPaymentManagementEnabled,manualPaymentIssuanceEnabledForProperty} from "../services/manual-reservation-payment.runtime";
import {Router,type Response} from "express";
import {manualGuestReductionOptions,previewManualGuestReduction,confirmManualGuestReduction,withdrawManualGuestReduction,ManualReservationDateChangeError,type ManualReservationDateChangeDependencies} from "../services/manual-reservation-date-change.service";
export function createPublicManualReductionRouter(deps?:ManualReservationDateChangeDependencies,enabled=manualPaymentIssuanceEnabled,managementEnabled=manualPaymentManagementEnabled,enabledForProperty=manualPaymentIssuanceEnabledForProperty){
 const canIssue=(propertyId:string)=>enabled()&&enabledForProperty(propertyId);
 const canManage=()=>enabled()||managementEnabled();
 const router=Router(),path="/manage/:guestToken/manual-reduction";
 function fail(res:Response,error:unknown){
   const code=error instanceof ManualReservationDateChangeError?error.code:error instanceof Error?error.message:"UNEXPECTED";
   const statuses:Record<string,number>={MANUAL_REDUCTION_NOT_AVAILABLE:404,MANUAL_REDUCTION_ONLY:409,
      MANUAL_REDUCTION_PREVIEW_REQUIRED:409,MANUAL_REDUCTION_PREVIEW_CHANGED:409,MANUAL_REDUCTION_EXPLICIT_CONSENT_REQUIRED:409,
      MANUAL_REDUCTION_NOT_WITHDRAWABLE:409,MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED:409,FROZEN_CANCELLATION_POLICY_REQUIRED:409,
      ACTIVE_RESERVATION_MODIFICATION_EXISTS:409,DATES_UNAVAILABLE:409,RESERVATION_DATE_CHANGE_CONFLICT:409,
      RESERVATION_DATE_CHANGE_REQUIRES_FUTURE_STAY:409,INVALID_RESERVATION_DATES:400,MANUAL_RESERVATION_NOT_FOUND:404};
   return res.status(statuses[code]??503).json({ok:false,error:statuses[code]?code:"MANUAL_REDUCTION_NOT_CONFIRMED"});
 }
 router.get(path,async(req,res)=>{
  if(!canManage())return res.status(404).json({ok:false,error:"MANUAL_REDUCTION_NOT_AVAILABLE"});
  try{const options=await manualGuestReductionOptions(String(req.params.guestToken),deps,canIssue);
    return res.json({ok:true,...options,available:enabled()&&options.available});}catch(e){return fail(res,e);}
 });
 router.post(path+"/preview",async(req,res)=>{
  if(!enabled())return res.status(404).json({ok:false,error:"MANUAL_REDUCTION_NOT_AVAILABLE"});
  try{
   const body=req.body??{};
   if(typeof body.checkInDate!=="string"||typeof body.checkOutDate!=="string")throw Error("INVALID_RESERVATION_DATES");
   return res.json({ok:true,preview:await previewManualGuestReduction({guestToken:String(req.params.guestToken),checkInDate:body.checkInDate,checkOutDate:body.checkOutDate},deps,canIssue)});
  }catch(e){return fail(res,e);}
 });
 router.post(path+"/confirm",async(req,res)=>{
  if(!enabled())return res.status(404).json({ok:false,error:"MANUAL_REDUCTION_NOT_AVAILABLE"});
  try{
   const b=req.body??{};
   if(typeof b.checkInDate!=="string"||typeof b.checkOutDate!=="string"||typeof b.clientRequestId!=="string"||
      typeof b.expectedFingerprint!=="string"||typeof b.acceptNoRefundReduction!=="boolean")throw Error("MANUAL_REDUCTION_PREVIEW_REQUIRED");
   return res.json({ok:true,...await confirmManualGuestReduction({guestToken:String(req.params.guestToken),checkInDate:b.checkInDate,checkOutDate:b.checkOutDate,
     clientRequestId:b.clientRequestId,expectedFingerprint:b.expectedFingerprint,acceptNoRefundReduction:b.acceptNoRefundReduction},deps,canIssue)});
  }catch(e){return fail(res,e);}
 });
 router.post(path+"/withdraw",async(req,res)=>{
  if(!canManage())return res.status(404).json({ok:false,error:"MANUAL_REDUCTION_NOT_AVAILABLE"});
  try{return res.json({ok:true,...await withdrawManualGuestReduction(String(req.params.guestToken),String(req.body?.reference??""),deps)});}catch(e){return fail(res,e);}
 });
 return router;
}
