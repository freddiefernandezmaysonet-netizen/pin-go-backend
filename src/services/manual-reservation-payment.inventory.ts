import {PrismaClient,Prisma} from "@prisma/client";
import {resolveChannexAriMapping} from "../pms/outbound/channex-ari-mapping.service";
import {checkPropertyAvailability} from "./availability.service";
import type {StoredRequest} from "./manual-reservation-payment.store.ts";

const isDay=(x:unknown):x is string=>typeof x==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(x)&&
  Number.isFinite(Date.parse(x+"T00:00:00Z"))&&new Date(x+"T00:00:00Z").toISOString().slice(0,10)===x;
export function payloadClosesEveryNight(payload:unknown,from:string,toExclusive:string,mapping:{channexPropertyId:string;externalRoomTypeId:string}){
 if(!isDay(from)||!isDay(toExclusive)||toExclusive<=from)return false;
 const data=payload as {values?:unknown[]};
 if(!Array.isArray(data?.values))return false;
 const values=data.values as {property_id?:unknown;room_type_id?:unknown;availability?:unknown;date?:unknown;date_from?:unknown;date_to?:unknown}[];
 for(let t=Date.parse(from+"T00:00:00Z"),n=0;t<Date.parse(toExclusive+"T00:00:00Z");t+=86400000,n++){
   if(n>=500)return false;
   const day=new Date(t).toISOString().slice(0,10);
   const relevant=values.filter(v=>v.property_id===mapping.channexPropertyId&&v.room_type_id===mapping.externalRoomTypeId&&
     (isDay(v.date)?v.date===day:isDay(v.date_from)&&isDay(v.date_to)&&v.date_from<=day&&day<=v.date_to));
   if(!relevant.length||relevant.some(v=>v.availability!==0))return false;
 }
 return true;
}
/** Read exact existing outbox delivery evidence. SENT means Channex acknowledgement,
 * not proof that every OTA already applied it. Never trigger a Full Sync. */
export async function confirmManualHoldDistribution(prisma:PrismaClient,orgId:string,propertyId:string,requestId:string){
 try{return await prisma.$transaction(async tx=>{
   const [row]=await tx.$queryRawUnsafe<StoredRequest[]>(`SELECT * FROM "ManualReservationPaymentRequest"
     WHERE "id"=$1 AND "organizationId"=$2 AND "propertyId"=$3 FOR UPDATE`,requestId,orgId,propertyId);
   if(!row||!row.distributionRequired||row.state!=="HOLD_STAGED"||!row.holdId||row.holdId!==row.holdReference)return false;
   if(row.distributionConfirmed)return true;
   const hold=await tx.propertyBlockedDate.findFirst({where:{id:row.holdId,propertyId,reason:"MANUAL_PAYMENT_HOLD",startDate:row.checkIn,endDate:row.checkOut}});
   if(!hold)return false;
   const q=row.quote as {checkInDateKey:string;checkOutDateKey:string};
   if(!isDay(q.checkInDateKey)||!isDay(q.checkOutDateKey))return false;
   const mapping=await resolveChannexAriMapping(tx,{organizationId:orgId,propertyId});
   const events=await tx.distributionOutboxEvent.findMany({where:{
     organizationId:orgId,propertyId,provider:"CHANNEX",messageKind:"AVAILABILITY",syncMode:"INCREMENTAL",
     trigger:"BLOCKED_DATE_CREATE",sourceEntityType:"PROPERTY_BLOCKED_DATE",sourceEntityId:row.holdReference,status:"MERGED",
     delivery:{is:{organizationId:orgId,propertyId,connectionId:mapping.connectionId,listingId:mapping.listingId,
       messageKind:"AVAILABILITY",status:"SENT",warningCount:0,channexTaskId:{not:null},sentAt:{not:null}}}},
     include:{delivery:true},take:2});
   if(events.length!==1)return false;
   const event=events[0],delivery=event.delivery;
   if(!delivery||!delivery.channexTaskId?.trim()||!delivery.sentAt||delivery.sentAt<event.createdAt||
      !payloadClosesEveryNight(delivery.payload,q.checkInDateKey,q.checkOutDateKey,mapping))return false;
   // Recheck at the time of link creation too via canonical availability reader.
   const availability=await checkPropertyAvailability({propertyId,checkIn:row.checkIn,checkOut:row.checkOut,...(row.targetReservationId?{excludeReservationId:row.targetReservationId}:{})},{
      reservation:tx.reservation,reservationModification:tx.reservationModification,
      propertyBlockedDate:{...tx.propertyBlockedDate,findFirst:(args:any)=>tx.propertyBlockedDate.findFirst({
        ...args,where:{AND:[args.where??{},{id:{not:row.holdReference}}]}
      })} as typeof tx.propertyBlockedDate
   });
   if(!availability.available)return false;
   const n=await tx.$executeRawUnsafe(`UPDATE "ManualReservationPaymentRequest" SET "distributionConfirmed"=TRUE,
     "updatedAt"=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC') WHERE "id"=$1 AND "state"='HOLD_STAGED' AND "holdId"=$2`,requestId,row.holdReference);
   return n===1;
 },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});}
 catch{return false;} // fail closed; ordinary retry may re-read delivery later
}
