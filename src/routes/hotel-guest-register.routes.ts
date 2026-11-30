import express, { Router, type ErrorRequestHandler, type Request, type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { requireAuth } from "../middleware/requireAuth.js";
import { requireTrustedReviewMutationOrigin } from "../services/reviews/review-route-security.js";
import { HotelSetupError, type HotelSetupActor } from "../services/hotel-setup.service.js";
import {
  HotelGuestRegisterServiceError, createHotelGuestStay, exportOwnerHotelGuestRegister, getOwnerHotelGuestRegister,
  listAdminHotelGuestRegister, listOwnerHotelGuestRegister, lookupAdminHotelGuestReservation,
  reviseOwnerHotelGuestRegister, setHotelGuestStayCapture, type HotelGuestRegisterOwner,
} from "../services/hotel-guest-register.service.js";

const OWNER = "/api/dashboard/hotels/:hotelId/guest-register";
const ADMIN = "/api/internal/admin/hotel-setups/:hotelId/guest-register";

/** Mount before the general parsers; the larger body limit applies only here. */
export function buildHotelGuestRegisterBodyParser() {
  const router = Router();
  router.use([OWNER, ADMIN], express.json({ limit: "512kb", strict: true }));
  const errors: ErrorRequestHandler = (error, _req, res, next) => {
    if (error?.type === "entity.too.large" || error?.type === "entity.parse.failed") {
      res.setHeader("Cache-Control", "no-store");
      res.status(error.type === "entity.too.large" ? 413 : 400).json({ ok: false,
        error: error.type === "entity.too.large" ? "REGISTER_PAYLOAD_TOO_LARGE" : "REGISTER_INPUT_INVALID" });
      return;
    }
    next(error);
  };
  router.use(errors);
  return router;
}
export function buildHotelGuestRegisterRouter(db: PrismaClient) {
  const router = Router();
  const owner = (req: Request) => (req as Request & { user: HotelGuestRegisterOwner }).user;
  const admin = (req: Request) => (req as Request & { user: HotelSetupActor }).user;
  const id = (req: Request, field: string) => String(req.params[field] ?? "");
  router.use([OWNER, ADMIN], (_req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    next();
  }, requireAuth);
  const jsonOnly: RequestHandler = (req, res, next) => {
    if (!req.is("application/json")) { res.status(415).json({ ok: false, error: "REGISTER_JSON_REQUIRED" }); return; }
    next();
  };
  const report = (error: unknown, res: express.Response) => {
    if (error instanceof HotelGuestRegisterServiceError || error instanceof HotelSetupError) {
      res.status(error.status).json({ ok: false, error: error.code, message: error.message });
      return;
    }
    // No token, request payload, name, address or driver error text enters logs.
    console.error("[HOTEL_GUEST_REGISTER_ERROR]", { name: error instanceof Error ? error.name : "UnknownError" });
    res.status(503).json({ ok: false, error: "REGISTER_UNAVAILABLE", message: "No se pudo completar la operación del registro." });
  };
  const wrap = (action: (req: Request) => Promise<object>, status = 200): RequestHandler => async (req, res) => {
    try { res.status(status).json({ ok: true, ...await action(req) }); }
    catch (error) { report(error, res); }
  };
  router.get(OWNER, wrap(req => listOwnerHotelGuestRegister(db, owner(req), id(req, "hotelId"), req.query)));
  router.get(`${OWNER}/:stayId`, wrap(req => getOwnerHotelGuestRegister(db, owner(req), id(req, "hotelId"), id(req, "stayId"), req.query)));
  router.get(`${OWNER}/:stayId/export.csv`, async (req, res) => {
    try {
      const exported = await exportOwnerHotelGuestRegister(db, owner(req), id(req, "hotelId"), id(req, "stayId"), req.query);
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("X-Organization-Id", exported.organizationId);
      res.setHeader("X-Hotel-Id", exported.hotelId);
      res.setHeader("X-Guest-Stay-Id", exported.stayId);
      res.setHeader("X-Guest-Register-Version", String(exported.version));
      res.setHeader("Access-Control-Expose-Headers", "X-Organization-Id, X-Hotel-Id, X-Guest-Stay-Id, X-Guest-Register-Version, Content-Disposition");
      res.setHeader("Content-Disposition", `attachment; filename="hotel-guest-register-${exported.stayId.replace(/[^A-Za-z0-9_-]/g, "_")}-v${exported.version}.csv"`);
      res.send(exported.csv);
    } catch (error) { report(error, res); }
  });
  router.post(`${OWNER}/:stayId/revisions`, jsonOnly, requireTrustedReviewMutationOrigin,
    wrap(req => reviseOwnerHotelGuestRegister(db, owner(req), id(req, "hotelId"), id(req, "stayId"), req.body)));
  router.get(ADMIN, wrap(req => listAdminHotelGuestRegister(db, admin(req), id(req, "hotelId"), req.query)));
  router.get(`${ADMIN}/reservation`, wrap(req => lookupAdminHotelGuestReservation(db, admin(req), id(req, "hotelId"), req.query)));
  router.post(`${ADMIN}/associations`, jsonOnly, requireTrustedReviewMutationOrigin, async (req, res) => {
    try {
      const result = await createHotelGuestStay(db, admin(req), id(req, "hotelId"), req.body);
      res.status(result.replayed ? 200 : 201).json({ ok: true, ...result });
    } catch (error) { report(error, res); }
  });
  router.patch(`${ADMIN}/:stayId`, jsonOnly, requireTrustedReviewMutationOrigin,
    wrap(req => setHotelGuestStayCapture(db, admin(req), id(req, "hotelId"), id(req, "stayId"), req.body)));
  return router;
}
