import {haasSelection, object} from "../services/haas-admin.service.js";
import type {PrismaClient} from "@prisma/client";
export const PIN_AI_HAAS_INCLUDED_TERMS=Object.freeze({version:"pin-ai-haas-included-v3",amountCents:0,currency:"USD",unit:"PROPERTY" as const});
export type HaasCoverage="INCLUDED"|"NOT_INCLUDED"|"REVIEW";
type Contract={organizationId:string|null;stripeSubscriptionId:string|null;stripeCustomerId:string|null;status:string;metadata:unknown};
type BaseMembership={organizationId:string;stripeSubscriptionId:string|null;stripeCustomerId:string|null;status:string};
/** The HaaS price belongs to the property with the installed contracted lock,
 * not to unrelated properties within the same organization. Ambiguity blocks charging. */
export function propertyHaasCoverage(scope:{organizationId:string;propertyId:string},membership:BaseMembership|null,contracts:readonly Contract[],locks:readonly {id:string;propertyId:string;organizationId:string;isActive:boolean}[]):HaasCoverage{
 const relevant=contracts.filter(c=>c.organizationId===scope.organizationId&&c.status==="COMPLETED"&&haasSelection(c.metadata));
 if(!relevant.length)return "NOT_INCLUDED";
 if(!membership||membership.organizationId!==scope.organizationId||!membership.stripeCustomerId||!membership.stripeSubscriptionId||!["ACTIVE","TRIALING"].includes(membership.status))return "REVIEW";
 let unresolved=false;
 for(const contract of relevant){
  const meta=object(contract.metadata),payment=object(meta.haasPayment),installation=object(meta.haasInstallation);
  if(contract.stripeCustomerId!==membership.stripeCustomerId||contract.stripeSubscriptionId!==membership.stripeSubscriptionId||payment.status!=="paid"||!payment.sessionId||installation.status!=="COMPLETED"||typeof installation.lockId!=="string"){unresolved=true;continue;}
  const lock=locks.find(l=>l.id===installation.lockId&&l.organizationId===scope.organizationId&&l.isActive);
  if(!lock){unresolved=true;continue;}
  if(lock.propertyId===scope.propertyId)return "INCLUDED";
 }
 return unresolved?"REVIEW":"NOT_INCLUDED";
}
export async function lookupPropertyHaasCoverage(db:Pick<PrismaClient,"subscription"|"pendingSignup"|"lock">,scope:{organizationId:string;propertyId:string}):Promise<HaasCoverage>{
 const [membership,contracts]=await Promise.all([db.subscription.findUnique({where:{organizationId:scope.organizationId},select:{organizationId:true,stripeSubscriptionId:true,stripeCustomerId:true,status:true}}),db.pendingSignup.findMany({where:{organizationId:scope.organizationId,status:"COMPLETED"},select:{organizationId:true,stripeSubscriptionId:true,stripeCustomerId:true,status:true,metadata:true}})]);
 const relevant=contracts.filter(c=>haasSelection(c.metadata));const lockIds=relevant.map(c=>object(object(c.metadata).haasInstallation).lockId).filter((id):id is string=>typeof id==="string"&&!!id);
 if(!relevant.length)return "NOT_INCLUDED";
 const list=lockIds.length?await db.lock.findMany({where:{id:{in:lockIds},property:{organizationId:scope.organizationId}},select:{id:true,propertyId:true,isActive:true,property:{select:{organizationId:true}}}}):[];
 return propertyHaasCoverage(scope,membership,relevant,list.map(l=>({id:l.id,propertyId:l.propertyId,isActive:l.isActive,organizationId:l.property.organizationId})));
}

/** No new legacy fee for an included or unresolved HaaS property; old ledger rows remain unchanged. */
export async function legacyPinAIFeeAllowedByHaas(db:Pick<PrismaClient,"subscription"|"pendingSignup"|"lock">,env:Readonly<Record<string,string|undefined>>,scope:{organizationId:string;propertyId:string}){
 if(env.PIN_AI_HAAS_INCLUDED_ENABLED!=="true")return true;
 return await lookupPropertyHaasCoverage(db,scope)==="NOT_INCLUDED";
}
