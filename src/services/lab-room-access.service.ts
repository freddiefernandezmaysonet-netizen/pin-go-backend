import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { evaluateGuestAccessReadiness } from "./guest-access-readiness.service";
import { isParadorLab } from "./direct-booking-parador-lab";

type RoomMessage = { stayId: string; label: string | null; code: string | null; pending: string[]; needsInitialSetup?: boolean };

async function guestInbox(tx: Prisma.TransactionClient, reservationId: string, now: Date, dispatch: boolean,
  guestToken?: string): Promise<RoomMessage[]> {
  const r = await tx.reservation.findFirst({
    where: { id: reservationId, ...(guestToken !== undefined && { guestToken, guestTokenExpiresAt: {gt: now} }) },
    include: { property: {select:{status:true}}, roomStays: {orderBy:{lineId:"asc"}, include:{
      room:{include:{lock:true, category:true}}, labDelivery:true,
    }} },
  });
  if (!r || !isParadorLab(r.propertyId) || r.source !== "DIRECT_BOOKING" || r.externalProvider !== "PIN_GO_DIRECT" ||
      r.property.status !== "ACTIVE" || r.status !== "ACTIVE" || r.checkOut <= now) return [];
  const readiness = await evaluateGuestAccessReadiness(tx, r.id, {persist:false, now});
  const reasons = {
    RESERVATION_NOT_ACTIVE: "La reserva no está activa.",
    STAY_ALREADY_ENDED: "La estadía terminó.",
    PAYMENT_NOT_PAID: "Falta confirmar el pago.",
    GUEST_IDENTITY_NOT_VERIFIED: "Falta verificar la identidad del huésped.",
    GUEST_AGREEMENT_SNAPSHOT_MISSING: "Falta el acuerdo asociado a esta reserva.",
    GUEST_AGREEMENT_NOT_SIGNED: "Falta registrar la firma del acuerdo.",
    GUEST_AGREEMENT_ACCEPTANCE_MISSING: "Falta registrar la aceptación del acuerdo.",
    PROPERTY_RULES_NOT_ACCEPTED: "Falta registrar la aceptación de las reglas."
  };
  const pending = readiness.blockers.map(blocker => reasons[blocker]);
  if (now < r.checkIn) pending.push("Todavía no ha comenzado la ventana de entrada.");
  const messages: RoomMessage[] = [];
  for (const stay of r.roomStays) {
    const room = stay.room;
    const message: RoomMessage = {stayId:stay.id, label:room?.label ?? null, code:null, pending:[...pending]};
    messages.push(message);
    if (!room || !room.lock?.isActive || room.lock.propertyId !== r.propertyId ||
        room.categoryId !== stay.categoryId || room.category.propertyId !== r.propertyId) {
      message.pending.push("Revisa la habitación asignada y su cerradura activa.");
      continue;
    }
    if (dispatch && message.pending.length) continue;
    // Include unassigned and whole-property bookings conservatively. A newer
    // occupancy invalidates cleanliness recorded for an older checkout.
    const touchesRoom: Prisma.ReservationWhereInput = {propertyId:r.propertyId, status:"ACTIVE", id:{not:r.id},
      OR:[{roomStays:{none:{}}},{roomStays:{some:{OR:[{roomId:room.id},{roomId:null}]}}}]};
    const overlap = await tx.reservation.findFirst({where:{...touchesRoom,checkIn:{lt:r.checkOut},checkOut:{gt:r.checkIn}},select:{id:true}});
    if (overlap) {
      message.pending.push("Hay otra reserva que podría ocupar la habitación durante esta estadía.");
      continue;
    }
    const previous = await tx.reservation.findMany({where:{...touchesRoom,checkOut:{lte:r.checkIn}},
      orderBy:[{checkOut:"desc"},{id:"asc"}],take:2,include:{roomStays:{where:{roomId:room.id}}}});
    const prior = previous[0];
    let proof: { id: string; at: Date };
    if (!prior) {
      if (stay.initialPreparedRoomId !== room.id || !stay.initialPreparedByUserId ||
          !stay.initialPreparedAt || stay.initialPreparedAt > now) {
        message.needsInitialSetup = readiness.ready && !message.pending.length;
        message.pending.push("Falta confirmar que la habitación está limpia y lista para su primera llegada.");
        continue;
      }
      proof = {id:"initial:"+stay.id, at:stay.initialPreparedAt};
    } else {
      if (previous[1]?.checkOut.getTime() === prior.checkOut.getTime() || prior.roomStays.length !== 1) {
        message.pending.push("No se puede identificar con certeza la última salida de esta habitación.");
        continue;
      }
      const clean = prior.roomStays[0]!;
      if (clean.cleanedRoomId !== room.id || clean.cleanedDeparture?.getTime() !== prior.checkOut.getTime() ||
          !clean.cleanedByStaffId || !clean.cleanedAt || clean.cleanedAt < prior.checkOut || clean.cleanedAt > now) {
        message.pending.push("Falta una limpieza confirmada para la habitación después de su última salida.");
        continue;
      }
      proof = {id:clean.id, at:clean.cleanedAt};
    }
    if (!readiness.ready || message.pending.length) continue;
    let delivery = stay.labDelivery;
    if (!delivery && dispatch) {
      // The lab transport confirms a non-operational credential and deposits
      // it in the token-scoped test inbox atomically. No provider is contacted.
      delivery = await tx.labRoomAccessDelivery.create({data:{stayId:stay.id,roomId:room.id,lockId:room.lock.id,
        checkIn:r.checkIn,checkOut:r.checkOut,turnoverStayId:proof.id,cleanedAt:proof.at,
        simulatedCode:"LAB-"+randomUUID(),deliveredAt:now}});
    }
    if (delivery?.roomId === room.id && delivery.lockId === room.lock.id && delivery.turnoverStayId === proof.id &&
        delivery.cleanedAt.getTime() === proof.at.getTime() && delivery.checkIn.getTime() === r.checkIn.getTime() &&
        delivery.checkOut.getTime() === r.checkOut.getTime()) message.code = delivery.simulatedCode;
    else message.pending.push("La habilitación de acceso del laboratorio está pendiente.");
  }
  return messages;
}

/** Re-evaluate all assignment, occupancy, registration and cleaning gates before a physical trial. */
export async function trialStayReadiness(tx: Prisma.TransactionClient, reservationId: string, stayId: string) {
  const rooms = await guestInbox(tx, reservationId, new Date(), false);
  const room = rooms.find(item => item.stayId === stayId);
  const reason = room?.code ? null : room?.pending.join(" ") || "La reserva o su asignación requiere revisión.";
  return {reason, needsInitialSetup: room?.needsInitialSetup === true};
}

export async function trialStayPendingReason(tx: Prisma.TransactionClient, reservationId: string, stayId: string) {
  return (await trialStayReadiness(tx, reservationId, stayId)).reason;
}

export async function readyTrialStay(tx: Prisma.TransactionClient, reservationId: string, stayId: string) {
  return (await trialStayPendingReason(tx, reservationId, stayId)) === null;
}

export function readLabRoomInbox(db: PrismaClient, reservationId: string, token: string, now = new Date()) {
  return db.$transaction(tx => guestInbox(tx,reservationId,now,false,token),{isolationLevel:"RepeatableRead"})
    .then(rooms => rooms.map(({label, code}) => ({label, code})));
}

export async function dispatchLabRoomAccess(db: PrismaClient, propertyId: string, now = new Date()) {
  if (!isParadorLab(propertyId)) return;
  const reservations = await db.reservation.findMany({where:{propertyId,status:"ACTIVE",source:"DIRECT_BOOKING",
    externalProvider:"PIN_GO_DIRECT",paymentState:"PAID",checkIn:{lte:now},checkOut:{gt:now},
    roomStays:{some:{labDelivery:null}}},select:{id:true}});
  for (const r of reservations) {
    try {
      await db.$transaction(tx => guestInbox(tx,r.id,now,true),{isolationLevel:"Serializable"});
    } catch (error: any) {
      // Another replica can win the unique insert. The next tick re-reads all gates.
      if (!["P2034","P2002"].includes(error?.code)) console.warn("LAB_ROOM_ACCESS_RETRY");
    }
  }
}
