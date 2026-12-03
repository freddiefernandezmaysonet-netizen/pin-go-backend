import { buildVillaTrialRouter } from "./routes/lab-villa-trial.route";
import { dispatchLabRoomAccess } from "./services/lab-room-access.service";
import { recoverPendingCheckouts } from "./services/parador-checkout-recovery.js";
import { roomBookingPilotIds } from "./services/direct-booking-parador-lab.js";
import checkoutStripe from "./billing/stripe";
import { adminHaasRouter } from "./routes/admin.haas.routes.js";
import "dotenv/config";
import { buildCleanerAccountRouter } from "./routes/cleaner-account.routes.js";
import { buildCleaningChecklistRouter } from "./routes/cleaning-checklist.routes.js";
import { buildCleaningRecoveryPolicyRouter } from "./routes/cleaning-recovery-policy.routes.js";
import { buildCleanerSurfaceGuard } from "./middleware/cleanerSurfaceGuard.js";
import { requireAuth } from "./middleware/requireAuth.js";
import { buildHostCalendarRouter } from "./routes/dashboard.host-calendar.route.js";
import { calculateDirectBookingPricing as calendarPricing } from "./services/direct-booking-pricing.service.js";
import { guestMobileIdentityRouter } from "./routes/guest-mobile-identity.routes.js";
import express from "express";
import crypto from "crypto";
import { prisma } from "./lib/prisma";
import bodyParser from "body-parser";
import { withGuestAppFormCors } from "./middleware/guest-app-form-cors.js";
import { registerStripeWebhook } from "./webhooks/stripe.webhook";
import { mountSalesVoiceLiveSipWebhook } from "./services/sales-voice-live-sip-mount.service.js";
import cors from "cors";

// Routers (NO TOCAR)
import { pmsWebhookRouter } from "./pms/ingest/webhook.routes";
import { buildGuestRouter } from "./routes/guest.routes";
import { buildBillingRouter } from "./routes/billing.routes";
import { buildBillingPortalRouter } from "./routes/billing.portal.route";
import billingPreviewRouter from "./routes/billing.preview.routes";
import billingCapacityRouter from "./routes/billing.capacity.routes";
import ingestRoutes from "./routes/ingest.routes";
import { buildStaffRouter } from "./routes/staff.routes";
import adminReactivateRoutes from "./routes/admin.reactivate.routes";
import buildNfcSyncRouter from "./routes/nfc.sync.routes";
import { buildPropertySettingsRouter } from "./routes/property.settings.routes";
import { buildPropertiesRouter } from "./routes/properties.route";
import { buildPropertyNearbyPlacesRouter } from "./routes/property-nearby-places.routes";
import { buildAdminLocksRouter } from "./routes/admin.locks.routes";
import { buildAdminLocksSwapRouter } from "./routes/admin.locks.swap.routes";
import buildDeviceHealthRouter from "./routes/deviceHealth.routes";
import buildDeviceBatteryRouter from "./routes/deviceBattery.routes";
import buildDeviceGatewayRouter from "./routes/deviceGateway.routes";
import adminUsageRoutes from "./routes/admin.usage.routes";
import adminCapacityRoutes from "./routes/admin.capacity.routes";
import adminSubscriptionRoutes from "./routes/admin.subscription.routes";
import { debugRouter } from "./routes/debug.routes";
import { buildListingsMappingRouter } from "./pms/routes/listings.mapping.routes";
import { meRouter } from "./routes/me.route";
import { dashboardRouter } from "./routes/dashboard.route";
import { dashboardReservationsRouter } from "./routes/dashboard.reservations.route";
import { buildDashboardDamageCasesRouter } from "./routes/dashboard.damage-cases.routes";
import { directDiscountsRouter } from "./routes/dashboard.direct-discounts.routes";
import { dashboardPropertiesRouter } from "./routes/dashboard.properties.route";
import { buildDashboardPropertyListingDetailsRouter } from "./routes/dashboard.property-listing-details.routes";
import { buildDashboardChannexFullSyncRouter } from "./routes/dashboard.channex-full-sync.route";
import { buildDashboardDistributionConnectionCenterRouter } from "./routes/dashboard.distribution-connection-center.route";
import { buildRuntimeOtaConnectionCenterComposition } from "./distribution/ota-connection-center.runtime-composition";
import { buildHostInboxRuntime } from "./channex-messaging/host-inbox.runtime.js";
import { buildDashboardChannexHostInboxRouter } from "./routes/dashboard.channex-host-inbox.route.js";
import { buildChannexMessagesWebhookRouter } from "./routes/channex-messages.webhook.route.js";
import { autoConfig } from "./channex-messaging/pin-ai-auto.policy.js";
import {
  dashboardGuestAccessSettingsRouter,
} from "./routes/dashboard.guest-access-settings.routes";
import { dashboardLocksRouter } from "./routes/dashboard.locks.route";
import { dashboardAccessRouter } from "./routes/dashboard.access.route";
import { dashboardMetricsRouter } from "./routes/dashboard.metrics.route";
import { dashboardLocksCapacityRouter } from "./routes/dashboard.locks.capacity.route";
import { dashboardAlertsRouter } from "./routes/dashboard.alerts.route";
import { buildDashboardHealthRouter } from "./routes/dashboard.health.routes";
import { buildOrgPmsRouter } from "./routes/org.pms.routes";
import { dashboardPmsRouter } from "./routes/dashboard.pms.route";
import { devPmsRouter } from "./routes/dev.pms.routes";

import { authRouter } from "./routes/auth.routes";
import { eventsRouter } from "./routes/events.route";
import messagesRouter from "./routes/dashboard.messages.routes";
import { buildMessageDeliveryWebhookRouter } from "./routes/message-delivery.webhooks.routes";
import { buildTtlockCallbackCanaryRouter } from "./routes/ttlock-callback.routes";

import { buildOrgTtlockSyncRouter } from "./routes/org.ttlock.sync.router";
import { buildOrgLocksSwapRouter } from "./routes/org.locks.swap.router";
import { buildOrgTtlockInventoryRouter } from "./routes/org.ttlock.inventory.router";
import { buildOrgLocksActivateV2Router } from "./routes/org.locks.activate.v2.router";
import { buildOrgTtlockConnectV2Router } from "./routes/org.ttlock.connect.v2.router";
import { buildBillingOverviewRouter } from "./routes/billing.overview.route";
import { orgTtlockStatusRouter } from "./routes/org.ttlock.status.route";
import signupPublicRoutes from "./routes/public.signup.routes";
import tuyaRoutes from "./routes/tuya.routes";
import orgTuyaRoutes from "./routes/org.tuya.routes";
import devAutomationRoutes from "./routes/dev.automation.routes";
import { buildPropertyAutomationRouter } from "./routes/property.automation.routes";
import buildTuyaAccessRouter from "./routes/tuya.access.routes";
import buildTuyaBillingRouter from "./routes/tuya.billing.routes";
import adminFinancialRoutes from "./routes/admin.financial.routes";
import ttlockDisconnectRoutes from "./routes/org/ttlock.disconnect.routes";
import { onboardingAppointmentsRouter } from "./routes/onboarding.appointments.routes";
import { adminSalesFollowupsRouter } from "./routes/admin.sales-followups.routes";
import { adminDemoRouter } from "./routes/admin.demo.routes";
import { adminBrandingRouter } from "./routes/admin.branding.routes";
import { organizationBrandingRouter } from "./routes/organization.branding.routes";
import { signupSuccessRouter } from "./routes/public.signup.success.routes";
import { publicOrganizationInvitationRouter } from "./routes/public.organization-invitation.routes";
import { publicBrandContextRouter } from "./routes/public.brand-context.routes";
import { cleaningConfirmRouter } from "./routes/cleaning-confirm.routes";
import { teamRouter } from "./routes/team.routes";
import publicBookingRouter from "./routes/public-booking.routes";
import { buildPublicBookingPinAIRouter } from "./routes/public-booking.pin-ai.routes.js";
import { publicReviewsRouter } from "./routes/public-reviews.routes";
import { dashboardReviewsRouter } from "./routes/dashboard.reviews.routes";
import { buildHostIncidentRouter } from "./routes/dashboard.pin-ai-host-incidents.routes.js";
import { uploadsRouter } from "./routes/uploads.route";
import { dashboardOrganizationRouter } from "./routes/dashboard.organization.route";
import { dashboardPayoutsRouter } from "./routes/dashboard-payouts.routes";
import { dashboardCancellationPolicyRouter } from "./routes/dashboard.cancellation-policy.routes";
import { buildDashboardPropertyKnowledgeRouter } from "./routes/dashboard.property-knowledge.routes";
import { buildDashboardStayTimeSettingsRouter } from "./routes/dashboard.stay-time-settings.routes.js";
import { buildPinAIActivationRouter } from "./routes/dashboard.pin-ai-activation.routes.js";
import {
  hostnameFromSecureRequestOrigin,
  isPublishedBrandOriginAllowed,
} from "./services/branding/published-brand-origin.policy.js";
import { resolvePublishedBrandContextByHostname } from "./services/branding/published-brand-context.service.js";
import { reviewsE1Enabled } from "./config/reviews.config.js";
import { assertReviewTokenEncryptionConfigured } from "./services/reviews/review-token-crypto.service.js";

if (reviewsE1Enabled()) {
  assertReviewTokenEncryptionConfigured();
}

const app = express();

const PORT = Number(process.env.PORT ?? 3000);
const FRONTEND_ORIGIN = process.env.FRONTEND_ORIGIN;
const ENABLE_DEV_AUTH = process.env.ENABLE_DEV_AUTH === "true";

// =====================
// 🔒 CRÍTICO PRODUCCIÓN
// =====================
app.set("trust proxy", 1);

// =====================
// ENV VALIDATION (mínima)
// =====================
if (!process.env.DATABASE_URL) {
  throw new Error("❌ DATABASE_URL missing");
}

if (!process.env.JWT_SECRET) {
  throw new Error("❌ JWT_SECRET missing");
}

if (!FRONTEND_ORIGIN) {
  throw new Error("❌ FRONTEND_ORIGIN missing");
}

// =====================
// CORS
// =====================
const splitEnvOrigins = (value?: string) =>
  String(value ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

const localDevelopmentOrigins = process.env.NODE_ENV === "production"
  ? []
  : ["http://localhost:5173", "http://localhost:4173"];

const allowedOrigins = [
  ...splitEnvOrigins(FRONTEND_ORIGIN),
  ...splitEnvOrigins(process.env.API_BASE_URL),
  ...splitEnvOrigins(process.env.PUBLIC_API_BASE_URL),
  ...localDevelopmentOrigins,
].filter(Boolean) as string[];
// =====================
// LOG SAFE
// =====================
console.log("[server] ENV CHECK", {
  nodeEnv: process.env.NODE_ENV,
  database: process.env.DATABASE_URL ? "SET" : "MISSING",
  jwtSecret: process.env.JWT_SECRET ? "SET" : "MISSING",
  frontendOrigin: FRONTEND_ORIGIN,
  enableDevAuth: ENABLE_DEV_AUTH,
});

console.log("[server] START", {
  port: PORT,
  env: process.env.NODE_ENV,
});

// =====================
// Webhooks PRIMERO
// =====================
registerStripeWebhook(app);
// Signed OpenAI GPT-Live webhook must run before the application JSON parser.
// Double-gated OFF by default; signed metadata only, never accepts calls.
mountSalesVoiceLiveSipWebhook(app, prisma, process.env);
// =====================
// Middleware
// =====================
app.use(
  withGuestAppFormCors(cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      if (allowedOrigins.includes(origin)) return callback(null, true);

      void isPublishedBrandOriginAllowed(origin)
        .then((allowed) => {
          if (allowed) return callback(null, true);
          return callback(new Error("Not allowed by CORS"));
        })
        .catch((error) => {
          console.error("[CORS_BRAND_ORIGIN_CHECK_FAILED]", {
            name: error instanceof Error ? error.name : "UnknownError",
          });
          callback(new Error("Not allowed by CORS"));
        });
    },
    credentials: true,
  }))
);

app.use(
  express.json({
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

app.use(bodyParser.urlencoded({ extended: true }));
app.use(buildCleanerSurfaceGuard(prisma));
app.use(buildCleanerAccountRouter(prisma));
app.use(buildCleaningChecklistRouter(prisma));
app.use(buildCleaningRecoveryPolicyRouter(prisma));
app.use(buildTtlockCallbackCanaryRouter(prisma, process.env));
app.use(buildMessageDeliveryWebhookRouter(prisma));
const hostInboxRuntime = buildHostInboxRuntime({ prisma, env: process.env });
app.use(buildChannexMessagesWebhookRouter({ enabled: Boolean(hostInboxRuntime) && autoConfig(process.env).enabled,
  secret: process.env.PIN_AI_CHANNEX_WEBHOOK_SECRET, receive: body => hostInboxRuntime!.automation.receive(body) }));
app.use("/webhooks", pmsWebhookRouter);
const connectionCenterActions = buildRuntimeOtaConnectionCenterComposition({
    prisma,
    env: process.env,
    trustedMutationOrigins: allowedOrigins,
    isTenantOriginAllowed: async (origin, organizationId) => {
      const hostname = hostnameFromSecureRequestOrigin(origin);
      if (!hostname) return false;
      const context = await resolvePublishedBrandContextByHostname(hostname);
      return context.kind === "CUSTOM_BRAND" && context.organizationId === organizationId;
    },
  });
app.use(buildDashboardDistributionConnectionCenterRouter(prisma, connectionCenterActions));
app.use(buildDashboardChannexHostInboxRouter({
  runtime: hostInboxRuntime,
  isTrustedOrigin: connectionCenterActions.isTrustedOrigin,
}));

// =====================
// Health
// =====================
app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

// ✅ readiness real (DB)
app.get("/ready", async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ ok: true });
  } catch (err) {
    console.error("READY CHECK FAILED", err);
    res.status(500).json({ ok: false });
  }
});

// =====================
// Public routes
// =====================
app.use(signupPublicRoutes);
app.use(authRouter);
app.use(teamRouter);
app.use(uploadsRouter);
app.use("/api/onboarding/appointments", onboardingAppointmentsRouter);
app.use(signupSuccessRouter);
app.use(publicOrganizationInvitationRouter);
app.use(publicBrandContextRouter);
app.use("/api/public-booking", publicBookingRouter);
app.use(guestMobileIdentityRouter);
app.use(
  "/api/public-booking",
  buildPublicBookingPinAIRouter({ prisma, env: process.env }),
);
// Includes the guest-token read route; mount before root Dashboard auth.
// Host endpoints retain their own scoped requireAuth middleware.
app.use(buildHostIncidentRouter({ prisma, env: process.env }));
app.use(publicReviewsRouter);
app.use(cleaningConfirmRouter);

// =====================
// DEV ROUTES (bloqueadas en producción)
// =====================
if (process.env.NODE_ENV !== "production") {
  app.get("/api/dev/test-open", (_req, res) => {
    res.json({ ok: true });
  });

  app.get("/api/dev/locks/:lockId/device-health-test", (req, res) => {
    res.json({ ok: true, lockId: req.params.lockId });
  });
}

// =====================
// Core
// =====================
app.use(meRouter);
app.use(orgTtlockStatusRouter);
app.use(buildVillaTrialRouter(prisma));
app.use(buildGuestRouter(prisma));
app.use("/api/ingest", ingestRoutes);

app.use(buildDeviceHealthRouter(prisma));
app.use(buildDeviceBatteryRouter(prisma));
app.use(buildDeviceGatewayRouter(prisma));
app.use(dashboardAlertsRouter);

app.use("/billing", buildBillingRouter(prisma));
app.use("/billing", buildBillingOverviewRouter(prisma));
app.use("/billing", buildBillingPortalRouter(prisma));
app.use("/billing", billingCapacityRouter);
app.use("/billing", billingPreviewRouter);

app.use(buildPropertiesRouter(prisma));
app.use(buildPropertyNearbyPlacesRouter(prisma));
app.use("/api/properties", buildPropertyAutomationRouter(prisma));

app.use("/api/admin", adminReactivateRoutes);

app.use("/access/nfc", buildNfcSyncRouter(prisma));

app.use("/api/admin/properties", buildPropertySettingsRouter(prisma));
app.use("/api/admin", buildAdminLocksRouter(prisma));
app.use("/api/admin", buildAdminLocksSwapRouter(prisma));
app.use("/api/admin", adminUsageRoutes);
app.use("/api/admin", adminCapacityRoutes);
app.use("/api/admin", adminSubscriptionRoutes);
app.use("/api/internal", adminFinancialRoutes);
app.use(adminBrandingRouter);
app.use(organizationBrandingRouter);

if (process.env.NODE_ENV !== "production") {
app.use("/debug", debugRouter);
}


app.use("/api/pms/listings", buildListingsMappingRouter(prisma));
app.use("/api/org", buildOrgPmsRouter(prisma));

app.use("/api/org", buildOrgTtlockSyncRouter(prisma));
app.use("/api/org", buildOrgLocksSwapRouter(prisma));
app.use("/api/org", buildOrgTtlockInventoryRouter(prisma));
app.use("/api/org", buildOrgLocksActivateV2Router(prisma));
app.use("/api/org", buildOrgTtlockConnectV2Router(prisma));

app.use("/api/org/tuya/access", buildTuyaAccessRouter(prisma));
app.use("/api/org/tuya/billing", buildTuyaBillingRouter(prisma));

app.use("/api/dashboard", messagesRouter);
app.use("/api/dashboard/health", buildDashboardHealthRouter(prisma));
app.use("/api/org", ttlockDisconnectRoutes);

app.use(adminSalesFollowupsRouter);
app.use(adminHaasRouter);
app.use(adminDemoRouter);

app.use(dashboardRouter);
app.use(dashboardReservationsRouter);
app.use(buildDashboardDamageCasesRouter(prisma));
app.use(buildDashboardChannexFullSyncRouter(prisma));
app.use(buildHostCalendarRouter(prisma, calendarPricing));
app.use(dashboardPropertiesRouter);
app.use(directDiscountsRouter);
app.use(buildDashboardPropertyListingDetailsRouter(prisma));
app.use(dashboardGuestAccessSettingsRouter);
app.use(dashboardLocksRouter);
app.use(dashboardAccessRouter);
app.use(dashboardMetricsRouter);
app.use(dashboardLocksCapacityRouter);
app.use(dashboardPmsRouter);
app.use(dashboardOrganizationRouter);
app.use(dashboardPayoutsRouter);
app.use(dashboardCancellationPolicyRouter);
app.use(buildDashboardPropertyKnowledgeRouter(prisma));
app.use(buildDashboardStayTimeSettingsRouter(prisma));
app.use(buildPinAIActivationRouter(prisma));
app.use(dashboardReviewsRouter);

if (process.env.NODE_ENV !== "production") {
  app.use(devPmsRouter);
}

app.use(devAutomationRoutes);

app.use(eventsRouter);
app.use(tuyaRoutes);
app.use(orgTuyaRoutes);

app.use("/staff", requireAuth, buildStaffRouter(prisma));


// =====================
// Debug protegido
// =====================
if (process.env.NODE_ENV !== "production") {
  app.get("/debug/locks", async (_req, res) => {
    const locks = await prisma.lock.findMany({
      orderBy: { updatedAt: "desc" },
      take: 20,
    });
    res.json({ ok: true, locks });
  });

  app.get("/debug/reservations/latest", async (_req, res) => {
    const items = await prisma.reservation.findMany({
      orderBy: { createdAt: "desc" },
      take: 5,
    });
    res.json({ ok: true, items });
  });

  app.post("/debug/reservations/:id/fix-token", async (req, res) => {
    const id = String(req.params.id);

    const r = await prisma.reservation.findUnique({
      where: { id },
      select: { id: true, checkOut: true },
    });

    if (!r) {
      return res.status(404).json({ ok: false });
    }

    const guestToken = crypto.randomUUID();
    const guestTokenExpiresAt = new Date(
      r.checkOut.getTime() + 24 * 60 * 60 * 1000
    );

    const updated = await prisma.reservation.update({
      where: { id },
      data: { guestToken, guestTokenExpiresAt },
    });

    res.json({ ok: true, updated });
  });
}

// =====================
// Crash handling
// =====================
process.on("unhandledRejection", (err) => {
  console.error("UNHANDLED REJECTION", err);
});

process.on("uncaughtException", (err) => {
  console.error("UNCAUGHT EXCEPTION", err);
});

export default app;

// =====================
// Start server
// =====================
app.listen(PORT, () => {
  console.log(`🚀 Pin&Go API running on port ${PORT}`);
  for (const propertyId of roomBookingPilotIds()) {
    let dispatching = false;
    const dispatch = async () => {
      if (dispatching) return;
      dispatching = true;
      try { await dispatchLabRoomAccess(prisma, propertyId); }
      catch { console.warn("LAB_ROOM_ACCESS_TICK_FAILED"); }
      finally { dispatching = false; }
    };
    void dispatch();
    setInterval(dispatch, 15000).unref();
    let running = false;
    const recover = async () => {
      if (running) return;
      running = true;
      try { await recoverPendingCheckouts(prisma, checkoutStripe, propertyId); }
      catch { console.warn("PARADOR_CHECKOUT_RECOVERY_UNAVAILABLE"); }
      finally { running = false; }
    };
    void recover();
    setInterval(recover, 60000).unref();
  }
});
