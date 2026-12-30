import type { PrismaClient } from "@prisma/client";
import { directPrecheckinScope,directPrecheckinOwnsReservation } from "./guest-journey-direct-precheckin-scope";
// During the staged transition (receipts/scope enabled, execution OFF), the
// existing direct sender reserves its channel before any provider call.
// Uses the identical lock as the APMS materializer. Keep the marker as
// historical ownership, including if the process dies at the provider boundary.
export async function claimLegacyDirectPrecheckin(db: PrismaClient,reservationId:string,channel:"email"|"sms") {
  const scope=directPrecheckinScope(process.env,false);
  if(!scope)return {allowed:true,fenced:false};
  return db.$transaction(async tx=>{
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"GUEST_JOURNEY_COORDINATION:"+reservationId},0))`;
    const r=await tx.reservation.findUnique({where:{id:reservationId},select:{id:true,propertyId:true,property:{select:{organizationId:true}},source:true,externalProvider:true,externalId:true}});
    if(!r||!directPrecheckinOwnsReservation(scope,r))return {allowed:true,fenced:false};
    if(directPrecheckinScope(process.env))return {allowed:false,fenced:false};
    const [dispatch,message]=await Promise.all([
      tx.messageDispatchLog.findFirst({where:{reservationId,type:"PRECHECKIN",channel},select:{id:true}}),
      tx.messageLog.findFirst({where:{reservationId,communicationType:"PRECHECKIN",channel},select:{id:true}})
    ]);
    if(dispatch||message)return {allowed:false,fenced:false};
    await tx.messageDispatchLog.create({data:{reservationId,type:"PRECHECKIN",channel,status:"LEGACY_IN_FLIGHT"}});
    return {allowed:true,fenced:true};
  });
}

export async function reserveLegacyDirectPrecheckin(db: PrismaClient,reservationId:string,channel:"email"|"sms") {
  return (await claimLegacyDirectPrecheckin(db,reservationId,channel)).allowed;
}
