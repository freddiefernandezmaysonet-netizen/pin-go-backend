import type Stripe from "stripe";
import { Prisma, type PrismaClient, type DirectBookingPricingSnapshot } from "@prisma/client";
import { isParadorLab } from "./direct-booking-parador-lab.js";

export async function submitHeldCheckout(db: PrismaClient, hold: DirectBookingPricingSnapshot, stripe: Stripe, firstAttempt = false) {
  const params = hold.pendingCheckout as unknown as Stripe.Checkout.SessionCreateParams;
  if (!isParadorLab(hold.propertyId) || !hold.heldRooms || !params ||
      params.metadata?.pricingSnapshotId !== hold.id ||
      params.metadata?.stripeConnectedAccountId !== hold.holdAccountId ||
      Date.now() - hold.createdAt.getTime() >= 23 * 3600000) {
    throw new Error("PARADOR_CHECKOUT_REPLAY_UNAVAILABLE");
  }
  const session = await stripe.checkout.sessions.create(params, {
    idempotencyKey: hold.id, stripeAccount: hold.holdAccountId!, maxNetworkRetries: 2,
  }).catch(async error => {
    // A transport failure or Stripe 5xx can follow a successful creation.
    if (firstAttempt && error?.type === "StripeInvalidRequestError" && error.statusCode === 400) {
      await db.directBookingPricingSnapshot.updateMany({ where: { id: hold.id, holdSessionId: null },
        data: { heldRooms: 0, pendingCheckout: Prisma.DbNull } });
    }
    throw error;
  });
  await db.directBookingPricingSnapshot.update({ where: { id: hold.id, heldRooms: { gt: 0 },
    OR: [{ holdSessionId: null }, { holdSessionId: session.id }] },
    data: { holdSessionId: session.id, pendingCheckout: Prisma.DbNull } });
  return session;
}

export async function recoverPendingCheckouts(db: PrismaClient, stripe: Stripe, propertyId: string) {
  if (!isParadorLab(propertyId)) return;
  const pending = await db.directBookingPricingSnapshot.findMany({ where: { propertyId, heldRooms: { gt: 0 },
    holdSessionId: null, pendingCheckout: { not: Prisma.DbNull },
    createdAt: { gt: new Date(Date.now() - 23 * 3600000), lt: new Date(Date.now() - 60000) } } });
  for (const hold of pending) {
    try { await submitHeldCheckout(db, hold, stripe); }
    catch { console.warn("PARADOR_CHECKOUT_RETRY_PENDING", hold.id); }
  }
}
