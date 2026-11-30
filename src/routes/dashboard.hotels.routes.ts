import { Router, type Request, type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { requireAuth } from "../middleware/requireAuth.js";
import { getOwnerHotel, HotelWorkspaceError, listOwnerHotels, type HotelOwnerActor } from "../services/hotel-workspace.service.js";

export function buildDashboardHotelsRouter(db: PrismaClient) {
  const router = Router();
  const base = "/api/dashboard/hotels";
  const actor = (req: Request) => (req as Request & { user: HotelOwnerActor }).user;
  router.use(base, (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); }, requireAuth);
  const wrap = (action: (req: Request) => Promise<object>): RequestHandler => async (req, res) => {
    try { res.json({ ok: true, ...await action(req) }); }
    catch (error) {
      if (error instanceof HotelWorkspaceError) {
        res.status(error.status).json({ ok: false, error: error.code, message: error.message });
        return;
      }
      console.error("[HOTEL_WORKSPACE_ERROR]", { name: error instanceof Error ? error.name : "UnknownError" });
      res.status(503).json({ ok: false, error: "HOTEL_WORKSPACE_UNAVAILABLE", message: "No se pudo cargar el espacio hotelero." });
    }
  };
  router.get(base, wrap(req => listOwnerHotels(db, actor(req), req.query)));
  router.get(`${base}/:id`, wrap(async req => ({ item: await getOwnerHotel(db, actor(req), String(req.params.id ?? "")) })));
  return router;
}
