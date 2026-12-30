import type { PrismaClient } from "@prisma/client";
import { upsertOperationalIssue } from "../apms/operational-intelligence.service";
import { directPrecheckinOwnsReservation, directPrecheckinScope } from "./guest-journey-direct-precheckin-scope";

const FENCE_GRACE_MS = 5 * 60_000;
const SCAN_BATCH = 25;
let cursor: { scope: string; id: string } | undefined;

// This is evidence reconciliation, never a retry sender. An old Legacy marker
// can mean a crash before transport OR provider acceptance with a lost response.
export async function recoverLegacyDirectPrecheckinFences(db: PrismaClient, now: Date) {
  const scope = directPrecheckinScope(process.env, false);
  if (!scope) return;
  const scopeKey = scope.organizationId + ":" + scope.propertyId;
  if (cursor?.scope !== scopeKey) cursor = undefined;
  const markers = await db.messageDispatchLog.findMany({
    where: {
      type:"PRECHECKIN", status:"LEGACY_IN_FLIGHT", channel:{in:["email","sms"]},
      reservation:{propertyId:scope.propertyId,property:{organizationId:scope.organizationId},
        source:"DIRECT_BOOKING",OR:[{externalProvider:"PIN_GO_DIRECT"},{externalProvider:null,externalId:null}]},
      ...(cursor ? {id:{gt:cursor.id}} : {}),
    },
    orderBy:{id:"asc"},take:SCAN_BATCH,select:{id:true,reservationId:true,channel:true,createdAt:true},
  });
  cursor=markers.length===SCAN_BATCH?{scope:scopeKey,id:markers[markers.length-1]!.id}:undefined;
  for (const marker of markers) {
    await db.$transaction(async tx=>{
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"GUEST_JOURNEY_COORDINATION:"+marker.reservationId},0))`;
      const current=await tx.messageDispatchLog.findUnique({where:{id:marker.id}});
      if(!current||current.status!=="LEGACY_IN_FLIGHT"||current.type!=="PRECHECKIN"||
        current.reservationId!==marker.reservationId||current.channel!==marker.channel) return;
      const r=await tx.reservation.findUnique({where:{id:marker.reservationId},select:{
        id:true,propertyId:true,property:{select:{organizationId:true}},source:true,externalProvider:true,externalId:true,
        reservationNumber:true,status:true,cancelledAt:true,paymentState:true,checkIn:true,checkOut:true,
      }});
      if(!r||!directPrecheckinOwnsReservation(scope,r))return;
      const operationalKey="GUEST_JOURNEY_LEGACY_PRECHECKIN_FENCE:"+r.id+":"+marker.channel;
      const existing=await tx.operationalIssue.findUnique({where:{operationalKey},select:{
        workflowState:true,issueCode:true,visibility:true,firstDetectedAt:true,
      }});
      if(existing?.workflowState==="RESOLVED") return;
      const obsolete=r.status!=="ACTIVE"||!!r.cancelledAt||r.paymentState!=="PAID"||now>=r.checkOut;
      const messages=await tx.messageLog.findMany({where:{reservationId:r.id,propertyId:scope.propertyId,
        organizationId:scope.organizationId,communicationType:"PRECHECKIN",channel:marker.channel,
        createdAt:{gte:marker.createdAt}},take:2,select:{provider:true,providerMessageId:true,status:true,
          providerDeliveryStatus:true,providerStatusUpdatedAt:true,deliveredAt:true}});
      const message=messages.length===1?messages[0]:null;
      const provider=marker.channel==="email"?"resend":"twilio";
      const exact=!!message&&message.provider===provider&&!!message.providerMessageId?.trim()&&
        await tx.messageLog.count({where:{provider,providerMessageId:message.providerMessageId}})===1;
      const delivered=exact&&["DELIVERED","READ"].includes(message!.providerDeliveryStatus??"")&&
        !!message!.deliveredAt&&!!message!.providerStatusUpdatedAt&&
        message!.deliveredAt>=marker.createdAt&&message!.providerStatusUpdatedAt>=message!.deliveredAt&&message!.providerStatusUpdatedAt<=now;
      const accepted=exact&&message!.status==="SENT";
      const negative=exact&&["FAILED","UNDELIVERED","BOUNCED","SUPPRESSED","COMPLAINED"].includes(message!.providerDeliveryStatus??"");
      const arrived=now>=r.checkIn;
      if(!obsolete&&!delivered&&!arrived&&+now-+marker.createdAt<FENCE_GRACE_MS)return;
      // A stored provider ID is acceptance, not delivery. Wait without
      // demanding host intervention until a genuinely uncertain arrival.
      const waiting=accepted&&!negative&&!arrived;
      if((obsolete||delivered)&&!existing)return;
      if(!obsolete&&!delivered&&waiting&&!existing)return;
      const resolution=obsolete||delivered;
      const visibility=resolution?(existing?.visibility??"DEVELOPER"):arrived?"HOST":"DEVELOPER";
      const issueCode=resolution?(existing?.issueCode??"GUEST_JOURNEY_LEGACY_PRECHECKIN_UNKNOWN"):
        arrived?"GUEST_JOURNEY_LEGACY_PRECHECKIN_ARRIVAL_UNCONFIRMED":"GUEST_JOURNEY_LEGACY_PRECHECKIN_UNKNOWN";
      const workflowState=resolution?"RESOLVED":waiting?"WAITING":"ACTION_REQUIRED";
      if(existing?.workflowState===workflowState&&existing.issueCode===issueCode&&existing.visibility===visibility)return;
      const outcome=obsolete?"OBSOLETE":delivered?"DELIVERY_CONFIRMED":waiting?"PROVIDER_ACK_PENDING_DELIVERY":
        negative?"PROVIDER_DELIVERY_FAILED":messages.length>1?"AMBIGUOUS_CORRELATION":"PROVIDER_ACCEPTANCE_UNCONFIRMED";
      await upsertOperationalIssue(tx,{
        operationalKey,issueCode,title:resolution?"Revisión de pre-check-in cerrada":"Pre-check-in anterior sin confirmar",
        issue:resolution?(obsolete?"La estadía ya no requiere este mensaje.":"Se confirmó la entrega del mensaje original."):
          "No hay evidencia suficiente del resultado del envío anterior.",
        operationalImpact:resolution?null:"No se repite automáticamente un envío posiblemente aceptado.",
        recommendedAction:workflowState==="ACTION_REQUIRED"?"Revisar el mensaje original y su evidencia en el proveedor; no reenviar mientras el resultado sea incierto.":null,
        nextAutomaticStep:waiting?"Esperar y comprobar la evidencia de entrega del envío original.":null,
        engine:"GUEST_JOURNEY",severity:resolution?"INFO":arrived?"CRITICAL":"WARNING",
        workflowState,visibility,responsibleActor:workflowState==="ACTION_REQUIRED"?(arrived?"HOST":"SYSTEM"):"PIN_GO",
        actionRequired:workflowState==="ACTION_REQUIRED",canAutoResolve:workflowState!=="ACTION_REQUIRED",
        autoResolveStatus:resolution?"SUCCEEDED":waiting?"AVAILABLE":"NOT_SUPPORTED",
        organizationId:scope.organizationId,propertyId:scope.propertyId,reservationId:r.id,reservationNumber:r.reservationNumber,
        sourceType:"ENGINE_EVENT",firstDetectedAt:existing?.firstDetectedAt??now,lastSignalAt:now,actionTarget:"MESSAGING",
        resolvedAt:resolution?now:null,resolutionCode:resolution?outcome:null,
        resolutionSummary:resolution?(obsolete?"La obligación quedó obsoleta, no se presume entrega.":"Confirmación exacta de entrega, sin otro envío."):null,
        resolutionType:resolution?(obsolete?"SUPERSEDED":"AUTOMATIC"):null,resolvedBy:resolution?"PIN_GO":null,
        metadata:{markerId:marker.id,channel:marker.channel,outcome,providerSends:0},
        transitionCode:"GUEST_JOURNEY_LEGACY_PRECHECKIN_"+outcome,transitionSummary:resolution?"Incidencia cerrada sin reenvío.":"Evidencia del envío anterior; no se repite automáticamente.",
        transitionedBy:"PIN_GO",occurredAt:now,
      });
    });
  }
}
