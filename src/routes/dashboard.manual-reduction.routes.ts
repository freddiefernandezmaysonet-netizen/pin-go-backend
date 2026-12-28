import {Router,type RequestHandler,type Request,type Response} from "express";
import type {PrismaClient} from "@prisma/client";
import type {BalanceStripe} from "../services/manual-reservation-payment-balance";
import type {RefundPort} from "../services/manual-reservation-payment-refund";
import {approveManualReduction,declineManualReduction,readManualReductionStatus,processManualReductionRefund,reconcileManualReductionOperations} from "../services/manual-reservation-reduction-refund";
type Dependencies={prisma:PrismaClient;stripe:BalanceStripe&RefundPort;auth:RequestHandler;enabled:()=>boolean;live:()=>boolean;now:()=>Date;reconcile?:(id:string)=>Promise<unknown>};
const roles=new Set(["ORG_ADMIN","ADMIN","PLATFORM_ADMIN"]);
export function createDashboardManualReductionRouter(d:Dependencies){
 const router=Router(),path="/api/dashboard/reservations/:id/manual-stripe-reduction";
 function scope(req:Request){const u=(req as any).user;
   if(!d.enabled())throw Error("MANUAL_REDUCTION_NOT_AVAILABLE");
   if(!u?.orgId||!u.id||!roles.has(u.role))throw Error("MANUAL_REDUCTION_APPROVAL_REQUIRED");
   return {organizationId:String(u.orgId),reservationId:String(req.params.id),requestedByRole:String(u.role),requestedByUserId:String(u.id)};
 }
 function fail(res:Response,error:unknown){
  const code=error instanceof Error?error.message:"UNKNOWN";
  const states:Record<string,number>={MANUAL_REDUCTION_NOT_AVAILABLE:404,MANUAL_REDUCTION_APPROVAL_REQUIRED:403,MANUAL_REDUCTION_APPROVAL_CHANGED:409,
    MANUAL_REDUCTION_BALANCE_REVIEW_REQUIRED:409,MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED:409,DATES_UNAVAILABLE:409,ACTIVE_RESERVATION_MODIFICATION_EXISTS:409};
  return res.status(states[code]??503).json({ok:false,error:states[code]?code:"MANUAL_REDUCTION_NOT_CONFIRMED"});
 }
 router.get(path,d.auth,async(req,res)=>{try{const s=scope(req);return res.json({ok:true,status:await readManualReductionStatus(d.prisma,s.organizationId,s.reservationId)});}catch(e){return fail(res,e);}});
 router.post(path+"/approve",d.auth,async(req,res)=>{
  try{const s=scope(req),b=req.body??{};
   if(typeof b.reference!=="string"||!Number.isSafeInteger(b.expectedRefundCents)||b.expectedRefundCents<=0)throw Error("MANUAL_REDUCTION_APPROVAL_REQUIRED");
   const r=await approveManualReduction(d.prisma,d.stripe,{...s,modificationId:b.reference,expectedRefundCents:b.expectedRefundCents,now:d.now(),live:d.live()});
   // Durable commit precedes provider calls; a retry cannot create a second intent.
   try{await reconcileManualReductionOperations(d.prisma,r.reference,d.reconcile);await processManualReductionRefund(d.prisma,d.stripe,r.reference);}catch{/* existing worker and status handle ambiguous outcomes */}
   return res.json({ok:true,status:await readManualReductionStatus(d.prisma,s.organizationId,s.reservationId),replayed:r.replayed});
  }catch(e){return fail(res,e);}
 });
 router.post(path+"/decline",d.auth,async(req,res)=>{
  try{const s=scope(req);return res.json({ok:true,...await declineManualReduction(d.prisma,{...s,modificationId:String(req.body?.reference??""),now:d.now()})});}
  catch(e){return fail(res,e);}
 });
 return router;
}
