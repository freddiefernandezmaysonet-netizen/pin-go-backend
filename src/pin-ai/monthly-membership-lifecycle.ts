import type {Prisma,PrismaClient} from "@prisma/client";
type Reader=Pick<Prisma.TransactionClient,"pinAIMonthlyMembership">;
export const PIN_AI_MONTHLY_TERMINAL_STATES=["CANCELED","CHECKOUT_EXPIRED"] as const;
export const PIN_AI_MONTHLY_BILLING_OPEN="PIN_AI_MONTHLY_BILLING_OPEN";
export async function hasOpenMonthlyBilling(db:Reader,scope:{organizationId:string;propertyId?:string}){
 return !!await db.pinAIMonthlyMembership.findFirst({where:{organizationId:scope.organizationId,...(scope.propertyId?{propertyId:scope.propertyId}:{}),state:{notIn:[...PIN_AI_MONTHLY_TERMINAL_STATES]}},select:{id:true}});
}
export class PinAIMonthlyBillingOpenError extends Error {
 constructor(){super(PIN_AI_MONTHLY_BILLING_OPEN);}
}
// Serializable with checkout consent creation: no archive/checkout race can
// leave an open paid or pending subscription on an inaccessible property.
export async function archiveWithMonthlyBillingGuard(db:PrismaClient,scope:{organizationId:string;propertyId:string}){
 return db.$transaction(async tx=>{
  if(await hasOpenMonthlyBilling(tx,scope))throw new PinAIMonthlyBillingOpenError();
  return tx.property.update({where:{id:scope.propertyId,organizationId:scope.organizationId},data:{status:"ARCHIVED"}});
 },{isolationLevel:"Serializable"});
}
