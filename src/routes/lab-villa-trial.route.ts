import type { PrismaClient } from "@prisma/client";
import { Router } from "express";
import { requireAuth } from "../middleware/requireAuth";
import { trialStayReadiness } from "../services/lab-room-access.service";
import { activateGrant, deactivateGrant } from "../services/ttlock/ttlock.brain";
import { decryptAccessCode } from "../services/access-code-crypto.service";
import { sendGuestAccessPasscodeEmail } from "../lib/mailer";
import { isParadorLab } from "../services/direct-booking-parador-lab";

const villa = "cmx6c1adl0001n418ehy0gp5g";
const origin = "https://dashboard-multiroom-laboratorio.up.railway.app";
const trialId = "lab-villa-101-first-physical-test";
const route = "/api/lab/villa-101";
const hour = 3600000;

export function buildVillaTrialRouter(db: PrismaClient) {
  const router = Router();
  router.all(route, requireAuth, async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    const user = (req as any).user;
    const recipient = process.env.MULTIROOM_TEST_RECIPIENT?.trim().toLowerCase();
    if (!isParadorLab(villa) || process.env.RAILWAY_PROJECT_ID !== "0aabf62e-9ec6-49ae-9eaa-72e865a11987" ||
        !recipient || !user?.orgId || !["ORG_ADMIN","ADMIN"].includes(user.role)) return res.sendStatus(404);
    const send = req.method === "POST";
    if (send && req.headers.origin !== origin) return res.sendStatus(403);
    if (!send && req.method !== "GET") return res.sendStatus(405);
    function page(message: string, enable = false, bookingPath?: string, preparePath?: string) {
      return res.type("html").send(`<!doctype html><html lang="es"><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Prueba de la 101</title><main style="font:18px system-ui;max-width:38rem;margin:3rem auto;padding:1rem"><h1>Villa Collores · 101</h1><p>${message}</p>${bookingPath ? `<a href="${bookingPath}">Abrir reserva de prueba de Villa Collores</a>` : ""}${preparePath ? `<form method="post" action="${preparePath}"><button>Confirmar que la 101 está limpia y lista</button></form>` : ""}${enable ? '<form method="post"><button>Enviar código temporal de la 101</button></form>' : ''}</main></html>`);
    }

    try {
      const property = await db.property.findFirst({where:{id:villa, organizationId:user.orgId,status:"ACTIVE"},include:{organization:{select:{slug:true,publicBookingEnabled:true,stripeConnectAccountId:true}}}});
      if (!property) return res.sendStatus(404);
      const inspect = async (prepare = false) => db.$transaction(async tx => {
        const now = new Date();
        const rooms = await tx.propertyRoom.findMany({where:{category:{propertyId:villa},label:{in:["101","102"]}},include:{lock:true}});
        const first = rooms.find(r => r.label === "101");
        const second = rooms.find(r => r.label === "102");
        if (rooms.length !== 2 || !first?.lock?.isActive || first.lock.propertyId !== villa ||
            (first.lock.ttlockLockName !== "T1_f23fbe") || !second || second.lockId) {
          return {message:"Revisa la asignación de T1_f23fbe a la 101 y deja la 102 sin vincular."} as const;
        }
        const candidates = await tx.reservation.findMany({where:{propertyId:villa,guestEmail:{equals:recipient,mode:"insensitive"},
          source:"DIRECT_BOOKING",externalProvider:"PIN_GO_DIRECT",status:"ACTIVE",paymentState:"PAID",
          checkIn:{lte:now},checkOut:{gt:now},roomStays:{some:{roomId:first.id}}},take:2,include:{roomStays:true}});
        const booking = candidates[0];
        if (candidates.length !== 1 || !booking) {
          if (candidates.length) return {message:"Hay varias reservas vigentes para la 101. Revisa la asignación en Reservaciones."} as const;
          const upcoming = await tx.reservation.findFirst({
            where:{propertyId:villa,guestEmail:{equals:recipient,mode:"insensitive"},source:"DIRECT_BOOKING",
              externalProvider:"PIN_GO_DIRECT",status:"ACTIVE",paymentState:"PAID",checkIn:{gt:now},
              roomStays:{some:{roomId:first.id}}},
            select:{checkIn:true},orderBy:{checkIn:"asc"},
          });
          if (upcoming) {
            const arrival = new Intl.DateTimeFormat("es-PR",{timeZone:"America/Puerto_Rico",dateStyle:"long",timeStyle:"short"}).format(upcoming.checkIn);
            return {message:"La reserva de prueba ya existe. La ventana de acceso abre el "+arrival+" (Puerto Rico)."} as const;
          }
          if (!process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_")) return {message:"Falta configurar Stripe en modo de prueba en api-multiroom. Se necesita la clave secreta de prueba para preparar la reserva."} as const;
          if (!property.organization.publicBookingEnabled || !property.isPublicBookable || !property.organization.slug || !property.slug)
            return {message:"La página de reserva directa de Villa Collores está pendiente de publicación en el laboratorio. Revisa la configuración de reservas directas de la organización y de la propiedad."} as const;
          if (!property.organization.stripeConnectAccountId) return {message:"Falta vincular la cuenta de Stripe Connect de prueba de la organización en Payments & Payouts."} as const;
          const bookingPath = "/book/"+encodeURIComponent(property.organization.slug)+"/"+encodeURIComponent(property.slug);
          return {message:"No se encontró una reserva de prueba pagada y vigente asignada a la 101 para este huésped. Comprueba las fechas y la habitación de la reserva existente. El acceso se habilita a partir del check-in, una vez completados el pre-check-in y la limpieza de la 101.", bookingPath} as const;
        }
        const matching = booking.roomStays.filter(s => s.roomId === first.id);
        if (matching.length !== 1) return {message:"Revisa la asignación de la 101 en esta reserva."} as const;
        const stay = matching[0];
        const {reason, needsInitialSetup} = await trialStayReadiness(tx,booking.id,stay.id);
        if (needsInitialSetup) {
          const preparePath = route+"?prepare="+encodeURIComponent(stay.id)+"&amp;room="+encodeURIComponent(first.id);
          if (prepare && req.query.prepare === stay.id && req.query.room === first.id && user.id) {
            await tx.reservationRoomStay.update({where:{id:stay.id},data:{
              initialPreparedRoomId:first.id, initialPreparedByUserId:user.id, initialPreparedAt:now,
            }});
          }
          return {message:reason!, preparePath} as const;
        }
        if (reason) return {message:reason} as const;
        if (!process.env.RESEND_API_KEY?.startsWith("re_") || !await tx.tTLockAuth.findUnique({where:{organizationId:user.orgId},select:{organizationId:true}})) {
          return {message:"Revisa la conexión de TTLock y la clave de envío de Resend en el laboratorio."} as const;
        }
        return {booking, lock:first.lock, roomId:first.id} as const;
      },{isolationLevel:"Serializable"});

      const existing = await db.accessGrant.findUnique({where:{id:trialId}});
      if (existing) {
        return page(typeof (existing.ttlockPayload as Record<string,unknown> | null)?.labEmailAcceptedId === "string" ? "Resend aceptó el correo de la 101. Comprueba la bandeja de entrada y prueba el código durante la vigencia indicada." :
          "Ya se registró un intento para esta prueba. Comprueba el resultado antes de emitir otra credencial.");
      }
      if (send && req.query.prepare !== undefined) {
        await inspect(true);
        return res.redirect(303, route);
      }
      const check = await inspect();
      if (!check.booking) return page(check.message, false, check.bookingPath, check.preparePath);
      if (!send) return page("La 101 está lista. El código tendrá una vigencia máxima de una hora.", true);
      const now = new Date();
      const end = new Date(Math.min(check.booking.checkOut.getTime(),now.getTime()+hour));
      if (end <= now) return page("La reserva ya terminó.");
      const issued = await db.accessGrant.createMany({data:[{id:trialId,reservationId:check.booking.id,
        lockId:check.lock.id,type:"GUEST",method:"PASSCODE_TIMEBOUND",status:"PENDING",startsAt:now,endsAt:end}],skipDuplicates:true});
      if (!issued.count) return page("La prueba ya tiene un intento registrado.");
      const before = await inspect();
      if (before.booking?.id !== check.booking.id || before.lock?.id !== check.lock.id) {
        await db.accessGrant.update({where:{id:trialId},data:{status:"FAILED"}});
        return page("La asignación o la reserva cambió.");
      }
      await activateGrant(trialId);
      const grant = await db.accessGrant.findUniqueOrThrow({where:{id:trialId},include:{secureAccessCode:true}});
      const final = await inspect();
      if (grant.status !== "ACTIVE" || !grant.ttlockKeyboardPwdId || !grant.secureAccessCode ||
          final.booking?.id !== check.booking.id || final.lock?.id !== check.lock.id || new Date() >= end) {
        if (grant.status === "ACTIVE") await deactivateGrant(trialId);
        return page("El acceso y su vigencia requieren revisión.");
      }
      const result = await sendGuestAccessPasscodeEmail({to:recipient,guestName:check.booking.guestName,
        propertyName:"Villa Collores · habitación 101",reservationNumber:check.booking.reservationNumber ?? "Prueba",
        passcode:decryptAccessCode(grant.secureAccessCode.accessCodeEnc),unlockKey:grant.unlockKey,
        validFrom:now,validUntil:end,propertyTimeZone:property.timezone,preferredLanguage:"es"});
      if (result.mode !== "resend" || !result.data?.id) return page("La aceptación del correo requiere verificación.");
      await db.accessGrant.update({where:{id:trialId},data:{ttlockPayload:{...(grant.ttlockPayload as Record<string,any> ?? {}),labEmailAcceptedId:result.data.id}}});
      return page("Resend aceptó el correo para la habitación 101. Prueba el código durante la vigencia indicada en el mensaje.");
    } catch {
      return res.status(503).type("text").send("La prueba requiere revisión. Actualiza para consultar si ya se registró un intento.");
    }
  });
  return router;
}
