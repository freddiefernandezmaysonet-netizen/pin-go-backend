import {stopMonthlyForTerminatedBase,baseRequiresMonthlyPinAIStop} from "../pin-ai/monthly-membership.service.js";
import {createMonthlyPinAIProvider} from "../pin-ai/monthly-membership.stripe-provider.js";
import {monthlyStripeLiveMode} from "../pin-ai/monthly-membership.webhook.js";
import { assertBaseMembershipSubscription, isPinAIMonthlySubscription } from "../pin-ai/monthly-membership.policy.js";
import { Router } from "express";
import { PrismaClient, SubscriptionStatus } from "@prisma/client";
import { platformPriceIds } from "../services/signup-pricing.service.js";
import stripe from "../billing/stripe"; // tu instancia ya configurada

const router = Router();
const prisma = new PrismaClient();

/**
 * Admin key middleware
 * Header: x-admin-key: <ADMIN_KEY>
 */
router.use((req, res, next) => {
  const key = req.header("x-admin-key");
  const expected = process.env.ADMIN_KEY;

  if (!expected) return res.status(500).json({ ok: false, error: "ADMIN_KEY not configured" });
  if (!key || key !== expected) return res.status(401).json({ ok: false, error: "Unauthorized" });
  next();
});

function mapStripeStatus(stripeStatus: string): SubscriptionStatus {
  return stripeStatus === "active"
    ? SubscriptionStatus.ACTIVE
    : stripeStatus === "trialing"
    ? SubscriptionStatus.TRIALING
    : stripeStatus === "past_due"
    ? SubscriptionStatus.PAST_DUE
    : stripeStatus === "canceled"
    ? SubscriptionStatus.CANCELED
    : stripeStatus === "unpaid"
    ? SubscriptionStatus.UNPAID
    : stripeStatus === "incomplete"
    ? SubscriptionStatus.INCOMPLETE
    : stripeStatus === "incomplete_expired"
    ? SubscriptionStatus.INCOMPLETE_EXPIRED
    : SubscriptionStatus.INCOMPLETE;
}

/**
 * POST /api/admin/subscription/sync
 * Body: { organizationId } OR { stripeSubscriptionId }
 *
 * - Refresca la suscripción desde Stripe (expand items.price)
 * - Calcula entitledLocks usando quantity del price STRIPE_PRICE_LOCK_MONTHLY
 * - Upsert en Prisma Subscription
 */
router.post("/subscription/sync", async (req, res) => {
  try {
    const { organizationId, stripeSubscriptionId } = req.body ?? {};

    if (!organizationId && !stripeSubscriptionId) {
      return res.status(400).json({
        ok: false,
        error: "Missing organizationId or stripeSubscriptionId",
      });
    }

    // 1) Resolver stripeSubscriptionId si no vino
    
      let subId = String(stripeSubscriptionId ?? "").trim() || null;

      let row:
        | {
            stripeSubscriptionId: string | null;
            stripeCustomerId: string | null;
          }
        | null = null;

      if (!subId && organizationId) {
        row = await prisma.subscription.findUnique({
          where: { organizationId: String(organizationId) },
          select: {
            stripeSubscriptionId: true,
            stripeCustomerId: true,
         },
       });

       subId = row?.stripeSubscriptionId ?? null;
     }

     if (!subId && row?.stripeCustomerId) {
       const subs = await stripe.subscriptions.list({
         customer: row.stripeCustomerId,
         status: "all",
         limit: 10,
       });

       const baseSubscriptions = subs.data.filter(s=>!isPinAIMonthlySubscription(s));
       const preferred =
         baseSubscriptions.find((s) => s.status === "active") ??
         baseSubscriptions.find((s) => s.status === "trialing") ??
         baseSubscriptions[0];

      subId = preferred?.id ?? null;
    }

    if (!subId) {
      return res.status(404).json({
        ok: false,
        error: "No stripeSubscriptionId found for organization or customer",
      });
    }

    // 2) Traer subscription FULL desde Stripe
    const fullSub = await stripe.subscriptions.retrieve(subId, {
      expand: ["items.data.price"],
    });
    assertBaseMembershipSubscription(fullSub);

    // 3) Resolver orgId (preferimos metadata)
    let orgId =
      (fullSub.metadata?.organizationId as string | undefined) ??
      (organizationId ? String(organizationId) : null);

    // Fallback si aún no hay orgId: buscar por stripeCustomerId
    if (!orgId) {
      const found = await prisma.subscription.findFirst({
        where: { stripeCustomerId: String(fullSub.customer) },
        select: { organizationId: true },
      });
      orgId = found?.organizationId ?? null;
    }

    if (!orgId) {
      return res.status(409).json({
        ok: false,
        error: "Cannot resolve organizationId for subscription",
      });
    }

    // 4) Encontrar el item correcto por price id (locks)
    const lockPriceId = process.env.STRIPE_PRICE_LOCK_MONTHLY;
    const items = fullSub.items?.data ?? [];

    const item =
      items.find((i: any) => i?.price?.id === lockPriceId || platformPriceIds().includes(i?.price?.id)) ?? items[0];

    const quantity = Number(item?.quantity ?? 0);

    // 5) Mapear status + entitlement
    const status = mapStripeStatus(String(fullSub.status));
    
     const activeLocks = await prisma.lock.count({
  where: {
    isActive: true,
    property: {
      organizationId: orgId,
    },
  },
});

const stripeEntitledLocks =
  status === SubscriptionStatus.ACTIVE || status === SubscriptionStatus.TRIALING
    ? quantity
    : 0;

const entitledLocks =
  status === SubscriptionStatus.ACTIVE || status === SubscriptionStatus.TRIALING
    ? Math.max(stripeEntitledLocks, activeLocks)
    : 0;

const belowActiveLocks =
  (status === SubscriptionStatus.ACTIVE || status === SubscriptionStatus.TRIALING) &&
  stripeEntitledLocks < activeLocks;

if (belowActiveLocks) {
  console.error("❌ admin sync detected Stripe quantity below active locks", {
    orgId,
    stripeSubscriptionId: fullSub.id,
    stripeQuantity: quantity,
    stripeEntitledLocks,
    activeLocks,
    persistedEntitledLocks: entitledLocks,
  });
}

const currentPeriodStart = fullSub.current_period_start
  ? new Date(fullSub.current_period_start * 1000)
  : null;

    // Only the exact previously-current terminal base may terminate add-ons.
    const previousBase=process.env.PIN_AI_MONTHLY_MEMBERSHIP_ROUTING_ENABLED==="true"&&baseRequiresMonthlyPinAIStop(status)?await prisma.subscription.findUnique({where:{organizationId:orgId},select:{stripeSubscriptionId:true,stripeCustomerId:true}}):null;
    // 6) Upsert a DB
    const saved = await prisma.subscription.upsert({
      where: { organizationId: orgId },
      create: {
        organizationId: orgId,
        stripeCustomerId: String(fullSub.customer),
        stripeSubscriptionId: fullSub.id,
        stripeSubscriptionItemId: item?.id ?? null,
        status,
        entitledLocks,
        currentPeriodStart,
        currentPeriodEnd,
      },
      update: {
        stripeCustomerId: String(fullSub.customer),
        stripeSubscriptionId: fullSub.id,
        stripeSubscriptionItemId: item?.id ?? null,
        status,
        entitledLocks,
        currentPeriodStart,
        currentPeriodEnd,
      },
    });

    if(previousBase?.stripeSubscriptionId===fullSub.id&&previousBase.stripeCustomerId===String(fullSub.customer)){
      const live=monthlyStripeLiveMode(process.env);
      if(fullSub.livemode!==live)throw Error("PIN_AI_MONTHLY_BASE_MODE_MISMATCH");
      await stopMonthlyForTerminatedBase(prisma,process.env,{organizationId:orgId,stripeCustomerId:String(fullSub.customer),stripeSubscriptionId:fullSub.id},createMonthlyPinAIProvider(stripe,process.env,live),live);
    }
    return res.json({
      ok: true,
      organizationId: orgId,
      stripeSubscriptionId: fullSub.id,
      stripeStatus: fullSub.status,
      mappedStatus: status,
      lockPriceId: lockPriceId ?? null,
      quantity,
      entitledLocks,
      currentPeriodStart,
      currentPeriodEnd,
      saved,
    });
  } catch (e: any) {
    console.error("admin/subscription/sync error:", e?.message ?? e);
    return res.status(500).json({ ok: false, error: e?.message ?? "sync failed" });
  }
});

export default router;
