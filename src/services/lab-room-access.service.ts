import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { evaluateGuestAccessReadiness } from "./guest-access-readiness.service";
import { isParadorLab } from "./direct-booking-parador-lab";

type RoomMessage = { stayId: string; label: string | null; code: string | null };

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
  const ready = now >= r.checkIn && (await evaluateGuestAccessReadiness(tx, r.id, {persist:false, now})).ready;
  const messages: RoomMessage[] = [];
  for (const stay of r.roomStays) {
    const room = stay.room;
    const message: RoomMessage = {stayId:stay.id, label:room?.label ?? null, code:null};
    messages.push(message);
    if (!ready || !room || !room.lock?.isActive || room.lock.propertyId !== r.propertyId ||
        room.categoryId !== stay.categoryId || room.category.propertyId !== r.propertyId) continue;
    // Include unassigned and whole-property bookings conservatively. A newer
    // occupancy invalidates cleanliness recorded for an older checkout.
    const touchesRoom: Prisma.ReservationWhereInput = {propertyId:r.propertyId, status:"ACTIVE", id:{not:r.id},
      OR:[{roomStays:{none:{}}},{roomStays:{some:{OR:[{roomId:room.id},{roomId:null}]}}}]};
    const overlap = await tx.reservation.findFirst({where:{...touchesRoom,checkIn:{lt:r.checkOut},checkOut:{gt:r.checkIn}},select:{id:true}});
    if (overlap) continue;
    const previous = await tx.reservation.findMany({where:{...touchesRoom,checkOut:{lte:r.checkIn}},
      orderBy:[{checkOut:"desc"},{id:"asc"}],take:2,include:{roomStays:{where:{roomId:room.id}}}});
    const prior = previous[0];
    if (!prior || previous[1]?.checkOut.getTime() === prior.checkOut.getTime() || prior.roomStays.length !== 1) continue;
    const clean = prior.roomStays[0]!;
    if (clean.cleanedRoomId !== room.id || clean.cleanedDeparture?.getTime() !== prior.checkOut.getTime() ||
        !clean.cleanedByStaffId || !clean.cleanedAt || clean.cleanedAt < prior.checkOut || clean.cleanedAt > now) continue;
    let delivery = stay.labDelivery;
    if (!delivery && dispatch) {
      // The lab transport confirms a non-operational credential and deposits
      // it in the token-scoped test inbox atomically. No provider is contacted.
      delivery = await tx.labRoomAccessDelivery.create({data:{stayId:stay.id,roomId:room.id,lockId:room.lock.id,
        checkIn:r.checkIn,checkOut:r.checkOut,turnoverStayId:clean.id,cleanedAt:clean.cleanedAt,
        simulatedCode:"LAB-"+randomUUID(),deliveredAt:now}});
    }
    if (delivery?.roomId === room.id && delivery.lockId === room.lock.id && delivery.turnoverStayId === clean.id &&
        delivery.cleanedAt.getTime() === clean.cleanedAt.getTime() && delivery.checkIn.getTime() === r.checkIn.getTime() &&
        delivery.checkOut.getTime() === r.checkOut.getTime()) message.code = delivery.simulatedCode;
  }
  return messages;
}

/** Re-evaluate all assignment, occupancy, registration and cleaning gates before a physical trial. */
export async function readyTrialStay(tx: Prisma.TransactionClient, reservationId: string, stayId: string) {
  const rooms = await guestInbox(tx, reservationId, new Date(), false);
  return rooms.some(room => room.stayId === stayId && room.code !== null);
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
