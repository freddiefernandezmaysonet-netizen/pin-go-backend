import express, { Router, type ErrorRequestHandler, type Request, type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { requireAuth } from "../middleware/requireAuth.js";
import { requireTrustedReviewMutationOrigin } from "../services/reviews/review-route-security.js";
import {
  createHotelSetup, getHotelSetup, HotelSetupError, listHotelSetups,
  searchHotelSetupOrganizations, submitHotelSetupStructure, updateHotelSetup,
  type HotelSetupActor,
} from "../services/hotel-setup.service.js";
import { createHotelOwnerInvitation, getHotelOwnerAccess, revokeHotelOwnerInvitation } from "../services/hotel-owner-access.service.js";

const BASE = "/api/internal/admin/hotel-setups";

/** Mounted only at BASE, before the application's smaller general JSON parser. */
export function buildHotelSetupBodyParser() {
  const router = Router();
  router.use(express.json({ limit: "256kb" }));
  const errorHandler: ErrorRequestHandler = (error, _req, res, next) => {
    if (error?.type === "entity.too.large") {
      res.status(413).json({ ok: false, error: "HOTEL_SETUP_PAYLOAD_TOO_LARGE", message: "El borrador supera el tamaño permitido." });
      return;
    }
    if (error?.type === "entity.parse.failed") {
      res.status(400).json({ ok: false, error: "HOTEL_SETUP_INPUT_INVALID", message: "El contenido JSON no es válido." });
      return;
    }
    next(error);
  };
  router.use(errorHandler);
  return router;
}

export function buildAdminHotelSetupRouter(db: PrismaClient) {
  const router = Router();
  const actor = (req: Request) => (req as Request & { user: HotelSetupActor }).user;
  router.use(BASE, (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); }, requireAuth,
    (req, res, next) => {
      if (actor(req)?.role !== "PLATFORM_ADMIN") {
        res.status(403).json({ ok: false, error: "PLATFORM_ADMIN_REQUIRED" });
        return;
      }
      next();
    });
  const wrap = (action: (req: Request) => Promise<{ body: object; status?: number }>): RequestHandler => async (req, res) => {
    try {
      const result = await action(req);
      res.status(result.status ?? 200).json({ ok: true, ...result.body });
    } catch (error) {
      if (error instanceof HotelSetupError) {
        res.status(error.status).json({ ok: false, error: error.code, message: error.message,
          ...(error.issues.length ? { issues: error.issues } : {}) });
        return;
      }
      console.error("[HOTEL_SETUP_ERROR]", { name: error instanceof Error ? error.name : "UnknownError" });
      res.status(503).json({ ok: false, error: "HOTEL_SETUP_UNAVAILABLE", message: "No se pudo completar la operación. Vuelve a intentarlo." });
    }
  };
  router.get(`${BASE}/organizations`, wrap(async req => ({ body: {
    items: await searchHotelSetupOrganizations(db, actor(req), req.query),
  } })));
  router.get(BASE, wrap(async req => ({ body: await listHotelSetups(db, actor(req), req.query) })));
  router.post(BASE, requireTrustedReviewMutationOrigin, wrap(async req => {
    const result = await createHotelSetup(db, actor(req), req.body);
    return { body: result, status: result.replayed ? 200 : 201 };
  }));
  router.get(`${BASE}/:id`, wrap(async req => ({ body: { item: await getHotelSetup(db, actor(req), String(req.params.id ?? "")) } })));
  router.put(`${BASE}/:id`, requireTrustedReviewMutationOrigin, wrap(async req => ({ body: {
    item: await updateHotelSetup(db, actor(req), String(req.params.id ?? ""), req.body),
  } })));
  router.post(`${BASE}/:id/submit-structure`, requireTrustedReviewMutationOrigin, wrap(async req => ({ body: {
    item: await submitHotelSetupStructure(db, actor(req), String(req.params.id ?? ""), req.body),
  } })));
  router.get(`${BASE}/:id/owner-access`, wrap(async req => ({ body: {
    access: await getHotelOwnerAccess(db, actor(req), String(req.params.id ?? "")),
  } })));
  router.post(`${BASE}/:id/owner-invitations`, requireTrustedReviewMutationOrigin, wrap(async req => ({
    status: 201, body: await createHotelOwnerInvitation(db, actor(req), String(req.params.id ?? ""), req.body),
  })));
  router.post(`${BASE}/:id/owner-invitations/:invitationId/revoke`, requireTrustedReviewMutationOrigin, wrap(async req => ({
    body: await revokeHotelOwnerInvitation(db, actor(req), String(req.params.id ?? ""), String(req.params.invitationId ?? ""), req.body),
  })));
  return router;
}
