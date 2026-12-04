import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";

if (process.env.RAILWAY_PROJECT_ID !== "0aabf62e-9ec6-49ae-9eaa-72e865a11987" ||
    process.env.RAILWAY_ENVIRONMENT_ID !== "bbc2c009-b4a8-4f8e-bf8c-3798396399b4") {
  throw new Error("Expected the dedicated multiroom laboratory");
}
const password = process.env.LAB_HOST_PASSWORD;
if (!password || password.length < 32) throw new Error("Lab host password missing");
const db = new PrismaClient();
try {
  await db.$transaction(async tx => {
    const organization = await tx.organization.upsert({
      where: { slug: "multiroom-lab" }, update: {},
      create: { name: "Pin&Go Multiroom Lab", slug: "multiroom-lab", publicBookingEnabled: true },
    });
    await tx.dashboardUser.upsert({
      where: { email: "host@multiroom.example.invalid" }, update: {},
      create: { email: "host@multiroom.example.invalid", role: "ORG_ADMIN",
        passwordHash: await bcrypt.hash(password, 12), organizationId: organization.id },
    });
    const villa = await tx.property.findFirstOrThrow({
      where: { id: "cmx6c1adl0001n418ehy0gp5g", organizationId: organization.id },
      select: { id: true },
    });
    const subscription = await tx.subscription.findUnique({ where: { organizationId: organization.id } });
    if (subscription?.stripeSubscriptionId || subscription?.stripeCustomerId) {
      throw new Error("Expected a local laboratory subscription");
    }
    const active = await tx.lock.count({ where: { isActive: true, property: { organizationId: organization.id } } });
    const villaLocks = await tx.lock.count({ where: { isActive: true, propertyId: villa.id } });
    const entitledLocks = Math.max(subscription?.entitledLocks ?? 0, active + (villaLocks === 0 ? 1 : 0));
    await tx.subscription.upsert({
      where: { organizationId: organization.id },
      create: { organizationId: organization.id, status: "TRIALING", entitledLocks },
      update: { status: "TRIALING", entitledLocks },
    });
    console.info("MULTIROOM_LAB_LOCK_CAPACITY", { entitledLocks, active, villaLocks, remaining: entitledLocks - active });
    await tx.property.upsert({
      where: { id: "multiroom-lab-parador" }, update: {},
      create: { id: "multiroom-lab-parador", name: "Parador de prueba", slug: "parador",
        organizationId: organization.id, isTestProperty: true, isPublicBookable: true,
        timezone: "America/Puerto_Rico", checkInTime: "16:00", checkOutTime: "12:00",
        baseNightlyRate: 100, cleaningFee: 30, maxGuests: 4 },
    });
    await tx.propertyRoomCategory.upsert({
      where: { propertyId_name: { propertyId: "multiroom-lab-parador", name: "Doble" } },
      update: {}, create: { propertyId: "multiroom-lab-parador", name: "Doble", maxOccupants: 2,
        rooms: { create: [{ label: "101" }, { label: "102" }] } },
    });
    await tx.propertyRoomCategory.upsert({
      where: { propertyId_name: { propertyId: "multiroom-lab-parador", name: "Suite" } },
      update: {}, create: { propertyId: "multiroom-lab-parador", name: "Suite", baseType: "SUITE", nightlyRate: 150, maxOccupants: 4,
        rooms: { create: [{ label: "201" }] } },
    });
  });

const { tsImport } = await import("tsx/esm/api");
const { createHash } = await import("node:crypto");
const { sendDirectBookingGuestConfirmation } = await tsImport("../src/lib/mailer.ts", import.meta.url);
const recipient = process.env.MULTIROOM_TEST_RECIPIENT?.trim().toLowerCase();
if (!recipient || createHash("sha256").update(recipient).digest("hex") !==
    "0922d23954c6e412f94ea6da3c6406ab63c3862fa6142b87f1e4cbd1447a474f") {
  throw new Error("Unexpected laboratory recipient");
}
const reservationNumber = "PG-2026-000001";
const booking = await db.reservation.findFirstOrThrow({ where: {
  reservationNumber, propertyId: "cmx6c1adl0001n418ehy0gp5g", status: "ACTIVE",
  paymentState: "PAID", source: "DIRECT_BOOKING", guestEmail: { equals: recipient, mode: "insensitive" },
}, select: { id: true, propertyId: true } });
const type = "DIRECT_BOOKING_GUEST_CONFIRMATION";
const copyId = "lab-pg-000001-room-confirmation-copy-1";
const original = await db.messageLog.findFirstOrThrow({ where: { reservationId: booking.id,
  propertyId: booking.propertyId, channel: "email", provider: "resend", communicationType: type,
  to: recipient, status: "SENT", providerMessageId: { not: null }, NOT: { id: copyId } } });
const envelope = JSON.parse(original.body);
const payload = envelope.retryPayload;
const rooms = await db.reservationRoomStay.findMany({ where: { reservationId: booking.id },
  select: {room: {select: {label: true, category: {select: {name:true, propertyId:true}}}}} });
if (envelope.type !== type || payload?.to?.toLowerCase() !== recipient ||
    payload.reservationNumber !== reservationNumber || !rooms.length ||
    rooms.some(stay => !stay.room?.label || stay.room.category.propertyId !== booking.propertyId) ||
    !process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_") || !process.env.RESEND_API_KEY) {
  throw new Error("Incomplete laboratory reservation or room assignment");
}
const claim = await db.messageLog.createMany({ data: [{id:copyId, channel:"email", to:recipient,
  body:original.body, provider:"resend", status:"SENDING", organizationId:original.organizationId,
  reservationId:booking.id, propertyId:booking.propertyId, communicationType:type}], skipDuplicates:true });
if (claim.count === 1) {
  const sent = await sendDirectBookingGuestConfirmation({...payload, to:recipient,
    pinAIPropertyScope:{organizationId:original.organizationId, propertyId:booking.propertyId},
    checkIn:new Date(payload.checkIn), checkOut:new Date(payload.checkOut)});
  if (sent?.mode !== "resend" || !sent.data?.id) throw new Error("Provider acceptance missing");
  await db.messageLog.update({where:{id:copyId},data:{status:"SENT",providerMessageId:sent.data.id}});
}
await db.messageLog.findFirstOrThrow({where:{id:copyId,status:"SENT",providerMessageId:{not:null}}});
} finally { await db.$disconnect(); }
