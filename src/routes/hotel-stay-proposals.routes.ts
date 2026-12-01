import { Router, type Request, type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { requireAuth } from "../middleware/requireAuth.js";
import { requireTrustedReviewMutationOrigin } from "../services/reviews/review-route-security.js";
import { HotelStayProposalError } from "../hotel-stay-proposals/model.js";
import {
  applyHotelStayProposalCommand, getHotelStayProposalWorkspace, previewHotelStayProposal,
} from "../hotel-stay-proposals/service.js";

const BASE = "/api/dashboard/hotels/:hotelId/stay-proposals";
type OwnerActor = Readonly<{ id: string; orgId: string; role?: string }>;
export type HotelStayProposalRouteServices = {
  workspace: typeof getHotelStayProposalWorkspace;
  preview: typeof previewHotelStayProposal;
  command: typeof applyHotelStayProposalCommand;
};
const services: HotelStayProposalRouteServices = {
  workspace: getHotelStayProposalWorkspace, preview: previewHotelStayProposal, command: applyHotelStayProposalCommand,
};

/** Isolated, unmounted staff-proposal prototype. The normal hotel journey must
 * use configured rules and guest consent without routine staff approval.
 * See docs/hotels/automation-direction-2026-12-01.md before integrating.
 * This prototype cannot apply a change, accept for a guest or take payment. */
export function buildHotelStayProposalsRouter(db: PrismaClient, injected: HotelStayProposalRouteServices = services) {
  const router = Router();
  const actor = (req: Request) => (req as Request & { user: OwnerActor }).user;
  const scope = (req: Request) => ({ organizationId: actor(req).orgId, hotelId: String(req.params.hotelId ?? "") });
  router.use(BASE, (_req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    next();
  }, requireAuth, (req, res, next) => {
    if (!actor(req)?.orgId || !actor(req)?.role || !["ADMIN", "ORG_ADMIN"].includes(actor(req).role!)) {
      res.status(403).json({ ok: false, error: "HOTEL_OWNER_REQUIRED" }); return;
    }
    next();
  });
  const jsonOnly: RequestHandler = (req, res, next) => {
    if (!req.is("application/json")) { res.status(415).json({ ok: false, error: "HOTEL_STAY_PROPOSAL_JSON_REQUIRED" }); return; }
    next();
  };
  const wrap = (operation: (req: Request) => Promise<object>): RequestHandler => async (req, res) => {
    try { res.json({ ok: true, ...await operation(req) }); }
    catch (error) {
      if (error instanceof HotelStayProposalError) {
        res.status(error.status).json({ ok: false, error: error.code }); return;
      }
      console.error("[HOTEL_STAY_PROPOSAL_ERROR]", { name: error instanceof Error ? error.name : "UnknownError" });
      res.status(503).json({ ok: false, error: "HOTEL_STAY_PROPOSAL_UNAVAILABLE" });
    }
  };
  function body(req: Request, kind: "CREATE" | "QUOTE" | "APPROVE" | "WITHDRAW") {
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body) || Object.hasOwn(req.body, "kind") ||
        (kind !== "CREATE" && Object.hasOwn(req.body, "proposalId"))) {
      throw new HotelStayProposalError(400, "HOTEL_STAY_PROPOSAL_INPUT_INVALID");
    }
    return { ...req.body, kind, ...(kind === "CREATE" ? {} : { proposalId: String(req.params.proposalId ?? "") }) };
  }
  router.get(BASE, wrap(req => injected.workspace(db, actor(req), scope(req), req.query)));
  router.post(`${BASE}/preview`, jsonOnly, requireTrustedReviewMutationOrigin,
    wrap(req => injected.preview(db, actor(req), scope(req), body(req, "CREATE"))));
  router.post(BASE, jsonOnly, requireTrustedReviewMutationOrigin,
    wrap(req => injected.command(db, actor(req), scope(req), body(req, "CREATE"))));
  for (const kind of ["QUOTE", "APPROVE", "WITHDRAW"] as const) {
    router.post(`${BASE}/:proposalId/${kind.toLowerCase()}`, jsonOnly, requireTrustedReviewMutationOrigin,
      wrap(req => injected.command(db, actor(req), scope(req), body(req, kind))));
  }
  return router;
}
