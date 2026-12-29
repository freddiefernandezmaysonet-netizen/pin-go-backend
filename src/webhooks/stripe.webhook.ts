import {stopMonthlyForTerminatedBase,baseRequiresMonthlyPinAIStop} from "../pin-ai/monthly-membership.service.js";
import {createMonthlyPinAIProvider} from "../pin-ai/monthly-membership.stripe-provider.js";
import {monthlyStripeLiveMode} from "../pin-ai/monthly-membership.webhook.js";
import {handleMonthlyPinAIStripeEvent} from "../pin-ai/monthly-membership.webhook.js";
import { assertBaseMembershipSubscription } from "../pin-ai/monthly-membership.policy.js";
import { haasPriceIds, platformPriceIds } from "../services/signup-pricing.service.js";
import { recordHaasPayment } from "../services/haas-admin.service.js";
import { persistSubscriptionWithGrace } from "../services/subscription-grace.service.js";
import type { Express, Request, Response } from "express";
import bodyParser from "body-parser";
import Stripe from "stripe";
import {
  PrismaClient,
  DashboardUserRole,
  PendingSignupStatus,
} from "@prisma/client";
import stripe from "../billing/stripe";
import syncTuyaEntitlementFromStripeEvent from "../billing/stripe/stripe.tuya.entitlement";
import { handleDirectBookingCheckoutCompleted } from "../services/direct-booking.service";
import { handleGuestReservationModificationCheckoutPaid } from "../services/guest-reservation-modification-payment.service";
import { handleStayTimePaymentEvent } from "../services/stay-time-payment-event.service.js";
import { processStayTimePayment } from "../services/stay-time-payment-flow.service.js";
import { createStayTimeStripeProvider } from "../services/stay-time-stripe-provider.js";
import { reconcileReservation } from "../services/reservation.reconcile.service.js";
import {
  handleGuestIdentityStripeEvent,
  reconcileGuestIdentityVerificationSession,
} from "../services/guest-identity-webhook.service";
import {
  claimStripeFinancialEvent,
  markStripeFinancialEventFailed,
  markStripeFinancialEventProcessed,
} from "../services/stripe-financial-event-ledger.service";
import { syncStripeDirectChargeDispute } from "../services/stripe-direct-charge-dispute.service";
import { reconcileDamageCasePaymentIntent } from "../services/damage-case-payment-webhook.service.js";
import { syncDamageCaseMissionControlSafely } from "../services/damage-case-mission-control.service.js";

import {handleVerifiedManualReductionRefundEvent,isManualReductionRefundEvent} from "../services/manual-reservation-reduction-refund";
import {handleVerifiedManualRefundEvent,isManualRefundEvent} from "../services/manual-reservation-payment-refund-event";
import {handleVerifiedManualPaymentEvent} from "../services/manual-reservation-payment.stripe";
import {canonicalManualPaymentPorts} from "../services/manual-reservation-payment.canonical";
import {processManualPaidActivation,createCanonicalActivationPorts,processManualPaidDateChangeActivation} from "../services/manual-reservation-payment.activation";
import {manualStripeLiveMode} from "../services/manual-reservation-payment.runtime";
import type {DB} from "../services/manual-reservation-payment.store";

const prisma = new PrismaClient();

async function handleModificationPaymentEvent(event: Stripe.Event, session: Stripe.Checkout.Session) {
  const now = () => new Date();
  const result = await handleStayTimePaymentEvent(event, {
    client: prisma,
    processPayment: scope => processStayTimePayment(scope, {
      client: prisma, now, reconcile: reconcileReservation,
      ...createStayTimeStripeProvider(stripe, now),
    }),
  });
  if (result.handled) return result;
  return handleGuestReservationModificationCheckoutPaid(session);
}

export function registerStripeWebhook(app: Express) {
  const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET ?? "";

  app.post(
    "/webhooks/stripe",
    bodyParser.raw({ type: "application/json" }),
    async (req: Request, res: Response) => {
      const sig = req.headers["stripe-signature"] as string | undefined;

      let event: Stripe.Event;

      try {
        if (!sig) {
          return res.status(400).send("Missing Stripe-Signature header");
        }

        if (!endpointSecret) {
          return res.status(500).send("Missing STRIPE_WEBHOOK_SECRET");
        }

        event = stripe.webhooks.constructEvent(req.body, sig, endpointSecret);
      } catch (err: any) {
        console.error("❌ Stripe webhook signature error:", err?.message ?? err);
        return res.status(400).send(`Webhook Error: ${err?.message ?? "Invalid signature"}`);
      }

      let ledgerClaim;

      try {
        ledgerClaim = await claimStripeFinancialEvent(
          prisma,
          event
        );
      } catch (ledgerError: any) {
        console.error(
          "[STRIPE_FINANCIAL_EVENT_LEDGER_CLAIM_FAILED]",
          {
            eventId: event.id,
            eventType: event.type,
            error:
              ledgerError?.message ?? ledgerError,
          }
        );

        return res.status(500).json({
          ok: false,
          error: "stripe_event_ledger_claim_failed",
        });
      }

      if (!ledgerClaim.shouldProcess) {
        return res.json({
          received: true,
          type: event.type,
          duplicate: true,
          ledgerReason: ledgerClaim.reason,
        });
      }

      try {
        const object = event.data.object as Stripe.Checkout.Session;
        const manualPaymentEvent = [
          "checkout.session.completed","checkout.session.async_payment_succeeded",
          "checkout.session.async_payment_failed","checkout.session.expired"
        ].includes(event.type) && object.metadata?.flow==="manual_reservation_payment";
        if(await handleMonthlyPinAIStripeEvent(prisma,stripe,event,process.env)){
          // Dedicated monthly add-on events never update the base membership.
        }else if(isManualReductionRefundEvent(event)){
          await handleVerifiedManualReductionRefundEvent(prisma,stripe,event,manualStripeLiveMode());
        }else if(isManualRefundEvent(event)){
          await handleVerifiedManualRefundEvent(prisma,stripe,event,manualStripeLiveMode());
        }else if(manualPaymentEvent){
          // Reconcile in-flight already-issued links even if new sales are disabled.
          // This branch runs only after existing signature verification and ledger claim.
          const result=await handleVerifiedManualPaymentEvent({db:prisma as unknown as DB,
            ports:canonicalManualPaymentPorts,stripe,event,live:manualStripeLiveMode()});
          if(result.kind==="HANDLED"&&(result.decision.action==="FINALIZE_ATOMICALLY"||result.decision.action==="NOOP")){
            await processManualPaidActivation(prisma,createCanonicalActivationPorts(prisma,"https://api.pin-ngo.com/"),object.metadata!.requestId);
            const {reconcileReservation}=await import("../services/reservation.reconcile.service");
            await processManualPaidDateChangeActivation(prisma,object.metadata!.requestId,reconcileReservation);
          }
        }else{
        // Mantener sync existente de Tuya sin romper nada
        try {
          await syncTuyaEntitlementFromStripeEvent(prisma, event);
        } catch (tuyaErr: any) {
          console.error("⚠️ Tuya webhook sync error:", tuyaErr?.message ?? tuyaErr);
        }

        switch (event.type) {
          case "checkout.session.completed": {
            const session = event.data.object as Stripe.Checkout.Session;

            console.log("🧾 checkout.session.completed", {
              sessionId: session.id,
              customerId: session.customer ? String(session.customer) : null,
              subscriptionId: session.subscription ? String(session.subscription) : null,
              flow: String(session.metadata?.flow ?? "").trim() || null,
              stripeChargeMode:
                String(session.metadata?.stripeChargeMode ?? "").trim() || null,
              organizationId:
                String(session.metadata?.organizationId ?? "").trim() || null,
              propertyId:
                String(session.metadata?.propertyId ?? "").trim() || null,
            });

           const flow = String(session.metadata?.flow ?? "").trim();

           if (flow === "direct_booking") {
             const reservation = await handleDirectBookingCheckoutCompleted(session);

             console.log("✅ direct booking reservation completed", {
               sessionId: session.id,
               reservationId: reservation?.id ?? null,
             });

             break;
           }

           if (flow === "direct_booking_reservation_modification") {
             if (session.payment_status !== "paid") {
               console.log("⏳ reservation modification payment pending", {
                 sessionId: session.id,
                 modificationId:
                   session.metadata?.reservationModificationId ?? null,
                 paymentStatus: session.payment_status,
               });

               break;
             }

             const result =
               await handleModificationPaymentEvent(event, session);

             console.log("✅ reservation modification payment completed", {
               sessionId: session.id,
               modificationId:
                 session.metadata?.reservationModificationId ?? null,
               paymentReplay:
                 "paymentReplay" in result ? result.paymentReplay : null,
             });

             break;
           }

            await maybeCompleteSignupOnboarding(session);
            await recordHaasPayment(prisma, session, new Date(event.created * 1000));

            if (session.subscription) {
              await safeSyncBySubscriptionId(String(session.subscription), {
                source: "checkout.session.completed",
                observedAt: new Date(event.created * 1000),
                session,
              });
            }

            break;
          }

          case "checkout.session.async_payment_succeeded": {
            const session = event.data.object as Stripe.Checkout.Session;
            const flow = String(session.metadata?.flow ?? "").trim();

            if (session.metadata?.pendingSignupId && session.metadata.haasPlan === "haas" && session.payment_status === "paid") {
              await maybeCompleteSignupOnboarding(session);
              await recordHaasPayment(prisma, session, new Date(event.created * 1000));
              if (session.subscription) await safeSyncBySubscriptionId(String(session.subscription), { source: event.type, session, observedAt: new Date(event.created * 1000) });
              break;
            }

            if (flow !== "direct_booking_reservation_modification") {
              console.log("ℹ️ Stripe event ignored:", event.type);
              break;
            }

            const result =
              await handleModificationPaymentEvent(event, session);

            console.log("✅ asynchronous reservation modification payment completed", {
              sessionId: session.id,
              modificationId:
                session.metadata?.reservationModificationId ?? null,
              paymentReplay:
                "paymentReplay" in result ? result.paymentReplay : null,
            });

            break;
          }

          case "payment_intent.succeeded":
          case "payment_intent.processing":
          case "payment_intent.payment_failed":
          case "payment_intent.canceled": {
            const result = await reconcileDamageCasePaymentIntent(
              prisma,
              event
            );
            if (result.handled) {
              const paymentIntent = event.data.object as Stripe.PaymentIntent;
              const damageCaseId = String(
                paymentIntent.metadata?.damageCaseId ?? ""
              ).trim();
              if (damageCaseId) {
                await syncDamageCaseMissionControlSafely({
                  prisma,
                  damageCaseId,
                });
              }
            }
            console.log("[PROPERTY_PROTECTION_PAYMENT_INTENT]", {
              eventId: event.id,
              eventType: event.type,
              handled: result.handled,
              reason: "reason" in result ? result.reason : null,
            });
            break;
          }

          case "charge.dispute.created":
          case "charge.dispute.updated":
          case "charge.dispute.closed": {
            const result = await syncStripeDirectChargeDispute(prisma, event);

            console.log("[STRIPE_DIRECT_CHARGE_DISPUTE]", {
              eventId: event.id,
              eventType: event.type,
              handled: result.handled,
              action: result.action,
            });

            break;
          }

          case "customer.subscription.created":
          case "customer.subscription.updated":
          case "customer.subscription.deleted": {
            const sub = event.data.object as Stripe.Subscription;

            console.log(`🔄 ${event.type}`, {
              subscriptionId: sub.id,
              customer: sub.customer,
              status: sub.status,
              metadata: sub.metadata ?? null,
            });

            await safeSyncBySubscriptionId(sub.id, {
              source: event.type,
              observedAt: new Date(event.created * 1000),
            });

            break;
          }

                    case "identity.verification_session.processing":
          case "identity.verification_session.canceled": {
            const identitySession =
              event.data.object as
                Stripe.Identity.VerificationSession;

            const reservationId = String(
              identitySession.metadata
                ?.reservationId ?? ""
            ).trim();

            if (!reservationId) {
              console.warn(
                "[STRIPE_WEBHOOK] guest identity event skipped",
                {
                  eventId: event.id,
                  eventType: event.type,
                  verificationSessionId:
                    identitySession.id,
                  reason:
                    "RESERVATION_ID_METADATA_MISSING",
                }
              );

              break;
            }

            const identityResult =
              await reconcileGuestIdentityVerificationSession(
                prisma,
                reservationId
              );

            console.log(
              "[STRIPE_WEBHOOK] guest identity state reconciled",
              {
                eventId: event.id,
                eventType: event.type,
                verificationSessionId:
                  identitySession.id,
                reservationNumber:
                  "reservationNumber" in
                  identityResult
                    ? identityResult.reservationNumber
                    : null,
              }
            );

            break;
          }

          case "identity.verification_session.verified":
          case "identity.verification_session.requires_input": {
            const identityResult =
              await handleGuestIdentityStripeEvent(
                prisma,
                event
              );

            console.log(
              "[STRIPE_WEBHOOK] guest identity event processed",
              {
                eventId: event.id,
                eventType: event.type,
                handled: identityResult.handled,
                reservationNumber:
                  "reservationNumber" in identityResult
                    ? identityResult.reservationNumber
                    : null,
              }
            );

            break;
          }

          default: {
            console.log("ℹ️ Stripe event ignored:", event.type);
            break;
          }
        }

        } // Other Stripe flows are unchanged.
        if (ledgerClaim.tracked) {
          await markStripeFinancialEventProcessed(
            prisma,
            event.id
          );
        }

        return res.json({
          received: true,
          type: event.type,
        });
      } catch (err: any) {
        console.error("🔥 Stripe webhook processing error:", err?.message ?? err);

        if (ledgerClaim.tracked) {
          try {
            await markStripeFinancialEventFailed(
              prisma,
              event.id,
              err
            );
          } catch (ledgerError: any) {
            console.error(
              "[STRIPE_FINANCIAL_EVENT_LEDGER_FAILURE_MARK_FAILED]",
              {
                eventId: event.id,
                eventType: event.type,
                error:
                  ledgerError?.message ?? ledgerError,
              }
            );
          }
        }

        return res.status(500).json({
          ok: false,
          error: err?.message ?? "webhook failed",
        });
      }
    }
  );
}

export async function maybeCompleteSignupOnboarding(session: Stripe.Checkout.Session, db: PrismaClient = prisma) {
 const metadata = session.metadata ?? {};
const flow = String(metadata.flow ?? "").trim();
const pendingSignupId = String(metadata.pendingSignupId ?? "").trim();

const isSignupOnboarding =
  flow === "signup_onboarding" || Boolean(pendingSignupId);

if (!isSignupOnboarding) {
  return;
}
  if (!pendingSignupId) {
    console.warn("⚠️ signup_onboarding without pendingSignupId", {
      sessionId: session.id,
    });
    return;
  }

  await db.$transaction(async (tx) => {
    // Different Stripe events for the same checkout have different ledger IDs.
    // Serialize the signup itself and re-read completion under the row lock.
    await tx.$queryRaw`SELECT "id" FROM "PendingSignup" WHERE "id" = ${pendingSignupId} FOR UPDATE`;
    const pending = await tx.pendingSignup.findUnique({
    where: { id: pendingSignupId },
  });

  if (!pending) {
    console.warn("⚠️ PendingSignup not found", {
      pendingSignupId,
      sessionId: session.id,
    });
    return;
  }

  if (pending.status === PendingSignupStatus.COMPLETED && pending.organizationId) {
    // Igual actualizamos IDs Stripe por si faltan
    await tx.pendingSignup.update({
      where: { id: pending.id },
      data: {
        stripeCustomerId: session.customer
          ? String(session.customer)
          : pending.stripeCustomerId,
        stripeSubscriptionId: session.subscription
          ? String(session.subscription)
          : pending.stripeSubscriptionId,
      },
    });

    return;
  }

    let organizationId = pending.organizationId ?? null;

    if (!organizationId) {
      const org = await tx.organization.create({
        data: {
          name: pending.organizationName,
          stripeCustomerId: session.customer ? String(session.customer) : pending.stripeCustomerId,
        },
        select: { id: true },
      });

      organizationId = org.id;
    } else if (session.customer) {
      await tx.organization.update({
        where: { id: organizationId },
        data: {
          stripeCustomerId: String(session.customer),
        },
      });
    }

    const existingUser = await tx.dashboardUser.findUnique({
      where: { email: pending.email },
      select: { id: true },
    });

    if (!existingUser) {
      await tx.dashboardUser.create({
        data: {
          organizationId,
          email: pending.email,
          passwordHash: pending.passwordHash,
          fullName: pending.fullName,
          role: DashboardUserRole.ADMIN,
          isActive: true,
        },
      });
    }

    await tx.pendingSignup.update({
      where: { id: pending.id },
      data: {
        status: PendingSignupStatus.COMPLETED,
        completedAt: new Date(),
        organizationId,
        stripeCustomerId: session.customer
          ? String(session.customer)
          : pending.stripeCustomerId,
        stripeSubscriptionId: session.subscription
          ? String(session.subscription)
          : pending.stripeSubscriptionId,
        stripeCheckoutSessionId: session.id,
      },
    });
  });

  console.log("✅ signup onboarding completed", {
    pendingSignupId,
    sessionId: session.id,
    subscriptionId: session.subscription ? String(session.subscription) : null,
  });
}

type SyncContext = {
  source: string;
  observedAt: Date;
  session?: Stripe.Checkout.Session;
};

async function safeSyncBySubscriptionId(
  subscriptionId: string,
  context: SyncContext
) {
  const fullSub = await stripe.subscriptions.retrieve(subscriptionId, {
    expand: ["items.data.price"],
  });
  // Until the independent add-on handler is installed, fail closed before any membership/grace write.
  assertBaseMembershipSubscription(fullSub);

  const lockPriceId = String(process.env.STRIPE_PRICE_LOCK_MONTHLY ?? "").trim();
  const smartPriceId = String(process.env.STRIPE_PRICE_SMART_PROPERTY ?? "").trim();

  
  if (!lockPriceId) {
    throw new Error("Missing STRIPE_PRICE_LOCK_MONTHLY");
  }

  
  let organizationId =
    typeof fullSub.metadata?.organizationId === "string" &&
    fullSub.metadata.organizationId.trim()
      ? fullSub.metadata.organizationId.trim()
      : null;

  // fallback 1: subscription ya persistida
  if (!organizationId) {
    const existingSub = await prisma.subscription.findFirst({
      where: {
        OR: [
          { stripeSubscriptionId: fullSub.id },
          { stripeCustomerId: String(fullSub.customer) },
        ],
      },
      select: { organizationId: true },
    });

    organizationId = existingSub?.organizationId ?? null;
  }

  // fallback 2: organization con mismo stripeCustomerId
  if (!organizationId) {
    const org = await prisma.organization.findFirst({
      where: { stripeCustomerId: String(fullSub.customer) },
      select: { id: true },
    });

    organizationId = org?.id ?? null;
  }

  // fallback 3: pending signup por stripeSubscriptionId
  if (!organizationId) {
    const pendingBySub = await prisma.pendingSignup.findFirst({
      where: { stripeSubscriptionId: fullSub.id },
      select: { organizationId: true },
    });

    organizationId = pendingBySub?.organizationId ?? null;
  }

  // fallback 4: pending signup por stripeCustomerId
  if (!organizationId) {
    const pendingByCustomer = await prisma.pendingSignup.findFirst({
      where: { stripeCustomerId: String(fullSub.customer) },
      select: { organizationId: true },
    });

    organizationId = pendingByCustomer?.organizationId ?? null;
  }

  // fallback 5: checkout session metadata si vino desde checkout.session.completed
  if (!organizationId && context?.session?.metadata) {
    const sessionOrgId = String(context.session.metadata.organizationId ?? "").trim();
    if (sessionOrgId) {
      organizationId = sessionOrgId;
    }
  }

  if (!organizationId && context?.session?.metadata?.pendingSignupId) {
    const pending = await prisma.pendingSignup.findUnique({
      where: { id: String(context.session.metadata.pendingSignupId) },
      select: { organizationId: true },
    });

    organizationId = pending?.organizationId ?? null;
  }

  if (!organizationId) {
    console.error("❌ safeSyncBySubscriptionId could not resolve organizationId", {
      source: context?.source ?? "unknown",
      subscriptionId: fullSub.id,
      customerId: String(fullSub.customer),
      metadata: fullSub.metadata ?? null,
    });
    throw new Error("STRIPE_SYNC_ORGANIZATION_NOT_RESOLVED");
  }

  const existing = await prisma.subscription.findUnique({
    where: { organizationId },
  });

const items = fullSub.items.data;

const lockItem =
  items.find((i) => i.price?.id === lockPriceId || platformPriceIds().includes(i.price?.id)) ?? null;

const smartItem =
  smartPriceId
    ? items.find((i) => i.price?.id === smartPriceId) ?? null
    : null;

const HAAS_LOCK_PRICE_IDS = [
  ...haasPriceIds(),
  process.env.STRIPE_PRICE_HAAS_ESSENTIAL_LOCK_MONTHLY,
  process.env.STRIPE_PRICE_HAAS_PRO_LOCK_MONTHLY,
  process.env.STRIPE_PRICE_HAAS_ELITE_LOCK_MONTHLY,
]
  .map((v) => String(v ?? "").trim())
  .filter(Boolean);

const HAAS_SMART_PRICE_IDS = [
  process.env.STRIPE_PRICE_HAAS_SMART_1_MONTHLY,
  process.env.STRIPE_PRICE_HAAS_SMART_2_MONTHLY,
]
  .map((v) => String(v ?? "").trim())
  .filter(Boolean);

let lockQty = Number(lockItem?.quantity ?? 0);
let smartQty = Number(smartItem?.quantity ?? 0);

for (const item of items) {
  const priceId = String(item.price?.id ?? "").trim();

 
  if (HAAS_LOCK_PRICE_IDS.includes(priceId)) {
    lockQty += Number(item.quantity ?? 1);
  }

  if (HAAS_SMART_PRICE_IDS.includes(priceId)) {
    smartQty += Number(item.quantity ?? 1);
  }
}
 
  const status =
    fullSub.status === "active"
      ? "ACTIVE"
      : fullSub.status === "trialing"
      ? "TRIALING"
      : fullSub.status === "past_due"
      ? "PAST_DUE"
      : fullSub.status === "canceled"
      ? "CANCELED"
      : fullSub.status === "unpaid"
      ? "UNPAID"
      : fullSub.status === "incomplete"
      ? "INCOMPLETE"
      : fullSub.status === "incomplete_expired"
      ? "INCOMPLETE_EXPIRED"
      : "INCOMPLETE";

  const activeLocks = await prisma.lock.count({
    where: {
      isActive: true,
      property: { organizationId },
    },
  });

  const entitledLocks =
    status === "ACTIVE" || status === "TRIALING"
      ? Math.max(lockQty, activeLocks)
      : activeLocks;

  const entitledSmartProperties =
    status === "ACTIVE" || status === "TRIALING" ? smartQty : 0;

  await persistSubscriptionWithGrace(prisma, {
    where: { organizationId },
    create: {
      organizationId,
      stripeCustomerId: String(fullSub.customer),
      stripeSubscriptionId: fullSub.id,
      stripeSubscriptionItemId:
        lockItem?.id ?? existing?.stripeSubscriptionItemId ?? null,
      stripeSmartSubscriptionItemId:
        smartItem?.id ?? existing?.stripeSmartSubscriptionItemId ?? null,
      status: status as any,
      entitledLocks,
      entitledSmartProperties,
      currentPeriodStart: fullSub.current_period_start
        ? new Date(fullSub.current_period_start * 1000)
        : null,
      currentPeriodEnd: fullSub.current_period_end
        ? new Date(fullSub.current_period_end * 1000)
        : null,
    },
    update: {
      stripeCustomerId: String(fullSub.customer),
      stripeSubscriptionId: fullSub.id,
      stripeSubscriptionItemId:
        lockItem?.id ?? existing?.stripeSubscriptionItemId ?? null,
      stripeSmartSubscriptionItemId:
        smartItem?.id ?? existing?.stripeSmartSubscriptionItemId ?? null,
      status: status as any,
      entitledLocks,
      entitledSmartProperties,
      currentPeriodStart: fullSub.current_period_start
        ? new Date(fullSub.current_period_start * 1000)
        : null,
      currentPeriodEnd: fullSub.current_period_end
        ? new Date(fullSub.current_period_end * 1000)
        : null,
    },
  }, context.observedAt);

  if(process.env.PIN_AI_MONTHLY_MEMBERSHIP_ROUTING_ENABLED==="true"&&existing?.stripeSubscriptionId===fullSub.id&&existing.stripeCustomerId===String(fullSub.customer)&&baseRequiresMonthlyPinAIStop(status)){
    const live=monthlyStripeLiveMode(process.env);
    if(fullSub.livemode!==live)throw Error("PIN_AI_MONTHLY_BASE_MODE_MISMATCH");
    await stopMonthlyForTerminatedBase(prisma,process.env,{organizationId,stripeCustomerId:String(fullSub.customer),stripeSubscriptionId:fullSub.id},createMonthlyPinAIProvider(stripe,process.env,live),live);
  }

  console.log("✅ Stripe subscription synced", {
    source: context?.source ?? "unknown",
    organizationId,
    subscriptionId: fullSub.id,
    lockItemId: lockItem?.id ?? null,
    smartItemId: smartItem?.id ?? null,
    entitledLocks,
    entitledSmartProperties,
    status,
  });
}
