import { z } from "zod";
import { parsePropertyArrivalLocation } from "../services/property-arrival-location.js";
import { Router } from "express";
import type { PrismaClient } from "@prisma/client";
import { requireIanaTimezone } from "../lib/iana-timezone";
import { requireAuth } from "../middleware/requireAuth";
import { provisionProperty } from "../services/property-provisioning.service";

function durationFromCheckInTime(checkInTime: "15:00" | "16:00") {
  return checkInTime === "16:00" ? 240 : 180;
}

function parseOptionalCoordinate(value: unknown): number | null {
  if (value === undefined || value === null || String(value).trim() === "") {
    return null;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : NaN;
}

const category = z.object({
  name: z.string().trim().min(1).max(100),
  maxOccupants: z.number().int().positive(),
  rooms: z.array(z.string().trim().min(1).max(80)).min(1),
});
const roomSetup = z.array(category).min(1).superRefine((categories, ctx) => {
  const unique = (values: string[]) => new Set(values.map(v => v.toLowerCase())).size === values.length;
  if (!unique(categories.map(c => c.name)) || !unique(categories.flatMap(c => c.rooms))) {
    ctx.addIssue({ code: "custom", message: "Duplicate category or room" });
  }
});

export function buildCreatePropertyRouter(prisma: PrismaClient) {
  const router = Router();

  router.post("/api/properties", requireAuth, async (req, res) => {
    try {
      const user = (req as any).user;
      const orgId = String(user.orgId ?? "").trim();

      if (!orgId) {
        return res.status(400).json({
          ok: false,
          error: "Authenticated user has no organization",
        });
      }

      const name = String(req.body?.name ?? "").trim();
      const address1 =
        req.body?.address1 != null ? String(req.body.address1).trim() : null;
      const city =
        req.body?.city != null ? String(req.body.city).trim() : null;
      const region =
        req.body?.region != null ? String(req.body.region).trim() : null;
      const country =
        req.body?.country != null ? String(req.body.country).trim() : null;

      let timezone: string;
      try {
        timezone = requireIanaTimezone(req.body?.timezone);
      } catch (error: any) {
        return res.status(400).json({
          ok: false,
          error:
            error?.message === "PROPERTY_TIMEZONE_REQUIRED"
              ? "Property timezone is required"
              : "Property timezone must be a valid IANA timezone",
        });
      }

      const latitudeRaw = req.body?.latitude;
      const longitudeRaw = req.body?.longitude;

      const checkInTime = req.body?.checkInTime as
        | "15:00"
        | "16:00"
        | undefined;
      const cleaningStartOffsetMinutesRaw =
        req.body?.cleaningStartOffsetMinutes;

      if (!name) {
        return res.status(400).json({
          ok: false,
          error: "Property name is required",
        });
      }

      if (checkInTime !== "15:00" && checkInTime !== "16:00") {
        return res.status(400).json({
          ok: false,
          error: 'Invalid checkInTime. Use "15:00" or "16:00".',
        });
      }

      const cleaningStartOffsetMinutes =
        cleaningStartOffsetMinutesRaw === undefined ||
        cleaningStartOffsetMinutesRaw === null
          ? 30
          : Number(cleaningStartOffsetMinutesRaw);

      if (
        !Number.isFinite(cleaningStartOffsetMinutes) ||
        cleaningStartOffsetMinutes < 0 ||
        cleaningStartOffsetMinutes > 180
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "cleaningStartOffsetMinutes must be a number between 0 and 180",
        });
      }

      const latitude = parseOptionalCoordinate(latitudeRaw);
      const longitude = parseOptionalCoordinate(longitudeRaw);

      if (Number.isNaN(latitude)) {
        return res.status(400).json({
          ok: false,
          error: "latitude must be a valid number",
        });
      }

      if (Number.isNaN(longitude)) {
        return res.status(400).json({
          ok: false,
          error: "longitude must be a valid number",
        });
      }

      const hasLatitude = latitude !== null;
      const hasLongitude = longitude !== null;

      if (hasLatitude !== hasLongitude) {
        return res.status(400).json({
          ok: false,
          error: "latitude and longitude must be provided together",
        });
      }

      if (latitude !== null && (latitude < -90 || latitude > 90)) {
        return res.status(400).json({
          ok: false,
          error: "latitude must be between -90 and 90",
        });
      }

      if (longitude !== null && (longitude < -180 || longitude > 180)) {
        return res.status(400).json({
          ok: false,
          error: "longitude must be between -180 and 180",
        });
      }

      let arrivalLocation;
      try { arrivalLocation = parsePropertyArrivalLocation(req.body ?? {}); }
      catch (error) { return res.status(400).json({ ok: false, error: (error as Error).message }); }
      const categories = roomSetup.optional().safeParse(req.body?.roomCategories);
      if (!categories.success) {
        return res.status(400).json({ ok: false, error: "INVALID_ROOM_CONFIGURATION" });
      }
      const configured = categories.data ?? [];
      const property = await prisma.property.create({
        data: {
          organizationId: orgId,
          ...(configured.length ? { roomCategories: { create: configured.map(c => ({
            name: c.name, maxOccupants: c.maxOccupants, rooms: { create: c.rooms.map(label => ({ label })) },
          })) } } : {}),
          name,
          address1,
          ...arrivalLocation,
          city,
          region,
          country,
          timezone,
          latitude,
          longitude,
          checkInTime,
          cleaningDurationMinutes: durationFromCheckInTime(checkInTime),
          cleaningStartOffsetMinutes,
        },
        select: {
          id: true,
          organizationId: true,
          name: true,
          address1: true,
          city: true,
          region: true,
          country: true,
          timezone: true,
          latitude: true,
          longitude: true,
          cleaningDurationMinutes: true,
          cleaningStartOffsetMinutes: true,
          createdAt: true,
        },
      });

      let provisioningResult = null;

      try {
        provisioningResult = await provisionProperty(property.id);
      } catch (error: any) {
        console.error("[Provisioning Engine]", {
          propertyId: property.id,
          error: error?.message ?? error,
        });
      }

      return res.status(201).json({
        ok: true,
        property: {
          ...property,
          checkInTime,
        },
        provisioningResult,
      });
    } catch (e: any) {
      console.error("create property error:", e?.message ?? e);
      return res.status(500).json({
        ok: false,
        error: e?.message ?? "Failed to create property",
      });
    }
  });

  return router;
}
