import { recoverLegacyDirectPrecheckinFences } from "./guest-journey-direct-precheckin-legacy-recovery.service";
import { recoverDirectPrecheckinSms } from "./guest-journey-direct-precheckin-sms-lookup.service";
import type { PrismaClient } from "@prisma/client";
import { DIRECT_PRECHECKIN_REASON, directPrecheckinScope, directPrecheckinOwnsReservation } from "./guest-journey-direct-precheckin-scope";
import { materializeScopedPrecheckin } from "./guest-journey-precheckin-materialization.service";
import { runGuestJourneyCommunicationsOwnerCycle } from "./guest-journey-communications-owner-cycle.service";
import { reconcileGuestJourneyCommunicationEvidence } from "./guest-journey-communications-recovery.service";
import { recoverDeliveryReceipts } from "./message-delivery-receipt-recovery.service";
import type { GuestJourneyCommunicationsOwnerConfig } from "./guest-journey-communications-owner.config";

type ReservationScope = Parameters<typeof directPrecheckinOwnsReservation>[1] & {id: string};

// Called only by the existing legacy reservation scan, before either channel
// is attempted. Opt-in makes APMS the sole owner for native Direct Booking.
export async function materializeDirectPrecheckinIfOwned(db: PrismaClient, reservation: ReservationScope, now: Date) {
  const scope = directPrecheckinScope(process.env);
  if (!scope || !directPrecheckinOwnsReservation(scope,reservation)) return false;
  await materializeScopedPrecheckin(db,scope,reservation.id,now,undefined,undefined,true);
  return true;
}

let waitingCursor: string | undefined;
export async function runDirectPrecheckinOwner(db: PrismaClient, config: GuestJourneyCommunicationsOwnerConfig, now: Date) {
  const scope = directPrecheckinScope(process.env,false);
  if (!scope) return;
  await recoverLegacyDirectPrecheckinFences(db,now);
  // Retain the receipt-only path while disabling new dispatch during rollback.
  if (directPrecheckinScope(process.env)) {
    await runGuestJourneyCommunicationsOwnerCycle(db,{...config,enabled:true,organizationIds:[scope.organizationId],
      propertyIds:[scope.propertyId],batchSize:Math.min(config.batchSize,25)}, {now,directPrecheckin:true});
  }
  const waiting = await db.guestJourneyCoordinationIntent.findMany({where:{
    targetEngine:"COMMUNICATIONS", intentType:"REQUEST_COMMUNICATION",reasonCode:DIRECT_PRECHECKIN_REASON,status:"WAITING_FOR_EVIDENCE",
    reservation:{propertyId:scope.propertyId,property:{organizationId:scope.organizationId}},
  },orderBy:{id:"asc"},...(waitingCursor?{cursor:{id:waitingCursor},skip:1}:{}),take:25,select:{id:true,reservationId:true}});
  waitingCursor=waiting.length===25?waiting[waiting.length-1]!.id:undefined;
  for (const reservationId of new Set(waiting.map(i=>i.reservationId))) {
    await recoverDeliveryReceipts(db,{MESSAGE_DELIVERY_RECEIPT_RECOVERY_MODE:"APPLY"},{...scope,reservationId,smsCallbackEnabled:true,direct:true});
  }
  let reads=0;
  for (const intent of waiting) {
    if(reads<1) {
      const lookup=await recoverDirectPrecheckinSms(db,intent.id,now);
      reads+=lookup.providerReads;
    }
    await reconcileGuestJourneyCommunicationEvidence(db,{...scope,intentId:intent.id});
  }
}
