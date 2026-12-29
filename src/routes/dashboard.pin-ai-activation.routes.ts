import {getMonthlyPinAISettings,beginMonthlyPinAICheckout,cancelMonthlyPinAI,enableIncludedHaasPinAI} from "../pin-ai/monthly-membership.service.js";
import {createMonthlyPinAIProvider} from "../pin-ai/monthly-membership.stripe-provider.js";
import {monthlyStripeLiveMode} from "../pin-ai/monthly-membership.webhook.js";
import { Router, type Request, type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { requireAuth, type AuthenticatedUser } from "../middleware/requireAuth.js";
import { createReviewRateLimit, reviewActorClientKey, requireTrustedReviewMutationOrigin } from "../services/reviews/review-route-security.js";
import { getPinAIProperty, setPinAIProperty, listPinAIOrganizations, setPinAIOrganization, getPinAIFeeOverview, PinAIActivationError } from "../services/pin-ai-activation.service.js";

import type { ConnectDebitProvider } from "../pin-ai/fee-connect.service.js";
import { createPinAIConnectStripeProvider } from "../pin-ai/fee-connect-stripe.provider.js";
import { pinAIAllOrganizationsAvailable } from "../pin-ai/fee-connect.service.js";

export function buildPinAIActivationRouter(db: PrismaClient, env: NodeJS.ProcessEnv = process.env,
  provider: Pick<ConnectDebitProvider, "eligibility"> = {
    eligibility: async accountId => {
      const { default: stripe } = await import("../billing/stripe.js");
      return createPinAIConnectStripeProvider(stripe).eligibility(accountId);
    },
  }) {
  const router = Router();
  const property = "/api/dashboard/properties/:propertyId/pin-ai-settings";
  const monthly = "/api/dashboard/properties/:propertyId/pin-ai-monthly";
  const monthlyProvider = async()=>createMonthlyPinAIProvider((await import("../billing/stripe.js")).default,env,monthlyStripeLiveMode(env));
  const organizations = "/api/internal/pin-ai/organizations";
  const billing = "/api/dashboard/pin-ai/billing";
  const actor = (req: Request) => (req as Request & { user: AuthenticatedUser }).user;
  const wrap = (work: (req: Request) => Promise<unknown>): RequestHandler => async (req, res) => {
    try { res.json({ ok: true, ...await work(req) as object }); }
    catch (error) {
      const conflict = (error as { code?: string })?.code === "P2034";
      res.status(error instanceof PinAIActivationError ? error.status : conflict ? 409 : 503).json({ ok: false,
        error: error instanceof PinAIActivationError ? error.code : conflict ? "PIN_AI_ACTIVATION_CONFLICT" : "PIN_AI_ACTIVATION_UNAVAILABLE" });
    }
  };
  router.use([property, organizations, billing], (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); }, requireAuth,
    createReviewRateLimit({ namespace: "pin-ai-activation", max: 60, windowMs: 60_000, key: reviewActorClientKey }));
  router.use([monthly,`${monthly}/checkout`,`${monthly}/included`,`${monthly}/cancel`], (_req,res,next)=>{res.setHeader("Cache-Control","no-store");next();},requireAuth,createReviewRateLimit({namespace:"pin-ai-monthly",max:30,windowMs:60_000,key:reviewActorClientKey}));
  router.get(monthly,wrap(req=>getMonthlyPinAISettings(db,env,actor(req),String(req.params.propertyId))));
  router.post(`${monthly}/checkout`,requireTrustedReviewMutationOrigin,wrap(async req=>beginMonthlyPinAICheckout(db,env,actor(req),String(req.params.propertyId),req.body,await monthlyProvider())));
  router.post(`${monthly}/included`,requireTrustedReviewMutationOrigin,wrap(req=>enableIncludedHaasPinAI(db,env,actor(req),String(req.params.propertyId),req.body)));
  router.post(`${monthly}/cancel`,requireTrustedReviewMutationOrigin,wrap(async req=>cancelMonthlyPinAI(db,env,actor(req),String(req.params.propertyId),await monthlyProvider(),monthlyStripeLiveMode(env))));
  router.get(property, wrap(req => getPinAIProperty(db, env, actor(req), String(req.params.propertyId))));
  router.get(billing, wrap(req => getPinAIFeeOverview(db, actor(req), env)));
  router.put(property, requireTrustedReviewMutationOrigin,
    wrap(req => setPinAIProperty(db, env, actor(req), String(req.params.propertyId), req.body, provider)));
  router.get(organizations, wrap(async req => ({ ...await listPinAIOrganizations(db, actor(req), req.query.q ?? ""),
    allOrganizationsAvailable: pinAIAllOrganizationsAvailable(env),
    monthlyBillingActive: env.PIN_AI_MONTHLY_MEMBERSHIP_NEW_CHECKOUT_ENABLED === "true",
    haasIncludedActive: env.PIN_AI_HAAS_INCLUDED_ENABLED === "true",
    rolloutActive: env.PIN_AI_PROPERTY_ACTIVATION_ENABLED === "true" })));
  router.put(`${organizations}/:organizationId`, requireTrustedReviewMutationOrigin,
    wrap(req => setPinAIOrganization(db, actor(req), String(req.params.organizationId), req.body)));
  return router;
}
