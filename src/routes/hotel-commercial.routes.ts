import { Router, type Request, type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { requireAuth } from "../middleware/requireAuth.js";
import { requireTrustedReviewMutationOrigin } from "../services/reviews/review-route-security.js";
import { HotelSetupError, type HotelSetupActor } from "../services/hotel-setup.service.js";
import { HotelCommercialError, hotelCommercialObject } from "../services/hotel-commercial.policy.js";
import {
  acceptHotelCommercialOffer, createHotelCommercialOffer, getAdminHotelCommercial, getOwnerHotelCommercial,
  publishHotelCommercialOffer, updateHotelCommercialOffer, withdrawHotelCommercialOffer,
  requireHotelCommercialOwner, type HotelCommercialOptions, type HotelCommercialOwnerActor,
} from "../services/hotel-commercial.service.js";

const ADMIN_BASE = "/api/internal/admin/hotel-setups";
const OWNER_BASE = "/api/dashboard/hotels";
type Provider = {
  checkout: (db: PrismaClient, actor: HotelCommercialOwnerActor, hotelId: string, raw: unknown) => Promise<{ url: string; attemptId: string; replayed: boolean }>;
  portal: (db: PrismaClient, actor: HotelCommercialOwnerActor, hotelId: string, raw: unknown) => Promise<{ url: string }>;
  reconcile: (db: PrismaClient, actor: HotelCommercialOwnerActor, hotelId: string) => Promise<unknown>;
};
const provider: Provider = {
  checkout: async (...args) => (await import("../services/hotel-commercial-stripe.service.js")).createHotelCommercialCheckout(...args),
  portal: async (...args) => (await import("../services/hotel-commercial-stripe.service.js")).createHotelCommercialPortal(...args),
  reconcile: async (...args) => (await import("../services/hotel-commercial-stripe.service.js")).reconcileHotelCommercialBilling(...args),
};
const noStore: RequestHandler = (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); };
function wrap(action: (req: Request) => Promise<object>): RequestHandler {
  return async (req, res) => {
    try { res.json({ ok: true, ...await action(req) }); }
    catch (error) {
      if (error instanceof HotelCommercialError || error instanceof HotelSetupError) {
        res.status(error.status).json({ ok: false, error: error.code, message: error.message,
          ...(error.issues.length ? { issues: error.issues } : {}) });
        return;
      }
      // Never log request bodies, provider session URLs, payment data or secrets.
      console.error("[HOTEL_COMMERCIAL_ERROR]", { name: error instanceof Error ? error.name : "UnknownError" });
      res.status(503).json({ ok: false, error: "HOTEL_COMMERCIAL_UNAVAILABLE", message: "No se pudo confirmar la operación. Conserva esta solicitud para reintentar sin duplicarla." });
    }
  };
}
export function buildAdminHotelCommercialRouter(db: PrismaClient, options: HotelCommercialOptions = {}) {
  const router = Router();
  const actor = (req: Request) => (req as Request & { user: HotelSetupActor }).user;
  const hotelId = (req: Request) => String(req.params.id ?? "");
  const offerId = (req: Request) => String(req.params.offerId ?? "");
  router.use(`${ADMIN_BASE}/:id/commercial`, noStore, requireAuth, (req, res, next) => {
    if (actor(req)?.role !== "PLATFORM_ADMIN") { res.status(403).json({ ok: false, error: "PLATFORM_ADMIN_REQUIRED" }); return; }
    next();
  });
  router.get(`${ADMIN_BASE}/:id/commercial`, wrap(async req => ({ commercial: await getAdminHotelCommercial(db, actor(req), hotelId(req), options) })));
  router.post(`${ADMIN_BASE}/:id/commercial/offers`, requireTrustedReviewMutationOrigin,
    wrap(req => createHotelCommercialOffer(db, actor(req), hotelId(req), req.body, options)));
  router.put(`${ADMIN_BASE}/:id/commercial/offers/:offerId`, requireTrustedReviewMutationOrigin,
    wrap(req => updateHotelCommercialOffer(db, actor(req), hotelId(req), offerId(req), req.body, options)));
  router.post(`${ADMIN_BASE}/:id/commercial/offers/:offerId/publish`, requireTrustedReviewMutationOrigin,
    wrap(req => publishHotelCommercialOffer(db, actor(req), hotelId(req), offerId(req), req.body, options)));
  router.post(`${ADMIN_BASE}/:id/commercial/offers/:offerId/withdraw`, requireTrustedReviewMutationOrigin,
    wrap(req => withdrawHotelCommercialOffer(db, actor(req), hotelId(req), offerId(req), req.body, options)));
  return router;
}
export function buildDashboardHotelCommercialRouter(db: PrismaClient, options: HotelCommercialOptions = {}, injectedProvider: Provider = provider) {
  const router = Router();
  const actor = (req: Request) => (req as Request & { user: HotelCommercialOwnerActor }).user;
  const hotelId = (req: Request) => String(req.params.id ?? "");
  router.use(`${OWNER_BASE}/:id/commercial`, noStore, requireAuth, (req, res, next) => {
    if (!actor(req)?.role || !["ADMIN", "ORG_ADMIN"].includes(actor(req).role!)) {
      res.status(403).json({ ok: false, error: "HOTEL_OWNER_REQUIRED" }); return;
    }
    next();
  });
  router.get(`${OWNER_BASE}/:id/commercial`, wrap(async req => ({ commercial: await getOwnerHotelCommercial(db, actor(req), hotelId(req), options) })));
  router.post(`${OWNER_BASE}/:id/commercial/accept`, requireTrustedReviewMutationOrigin,
    wrap(req => acceptHotelCommercialOffer(db, actor(req), hotelId(req), req.body, options)));
  router.post(`${OWNER_BASE}/:id/commercial/checkout`, requireTrustedReviewMutationOrigin, wrap(async req => {
    await requireHotelCommercialOwner(db, actor(req), hotelId(req));
    return injectedProvider.checkout(db, actor(req), hotelId(req), req.body);
  }));
  router.post(`${OWNER_BASE}/:id/commercial/portal`, requireTrustedReviewMutationOrigin, wrap(async req => {
    await requireHotelCommercialOwner(db, actor(req), hotelId(req));
    return injectedProvider.portal(db, actor(req), hotelId(req), req.body);
  }));
  router.post(`${OWNER_BASE}/:id/commercial/reconcile`, requireTrustedReviewMutationOrigin, wrap(async req => {
    await requireHotelCommercialOwner(db, actor(req), hotelId(req));
    hotelCommercialObject(req.body ?? {}, []);
    await injectedProvider.reconcile(db, actor(req), hotelId(req));
    return { commercial: await getOwnerHotelCommercial(db, actor(req), hotelId(req), options) };
  }));
  return router;
}
