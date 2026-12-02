import { z } from "zod";
import { parsePropertyArrivalLocation } from "../services/property-arrival-location.js";
import { Router } from "express";
import type { PrismaClient } from "@prisma/client";
import { requireAuth } from "../middleware/requireAuth";
import { provisionProperty } from "../services/property-provisioning.service";

function parseOptionalCoordinate(value: unknown): number | null {
  if (value === undefined || value === null || String(value).trim() === "") {
    return null;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : NaN;
}

const category = z.object({
  nightlyRate: z.number().positive().max(99999999.99).multipleOf(0.01).optional(),
  baseType: z.enum(["SINGLE", "DOUBLE", "TWIN", "TWIN_DOUBLE", "TRIPLE", "QUADRUPLE", "FAMILY", "SUITE", "STUDIO", "CUSTOM"]).optional(),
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

export function buildPropertiesRouter(prisma: PrismaClient) {
  const router = Router();

  router.use(requireAuth);

  router.put("/api/properties/:propertyId/rooms/:roomId/lock", async (req, res) => {
    const user = (req as any).user;
    if (!user.orgId || !["ADMIN", "ORG_ADMIN", "PLATFORM_ADMIN"].includes(user.role)) return res.sendStatus(403);
    const body = z.object({ lockId: z.string().min(1).nullable(), previousLockId: z.string().min(1).nullable() }).safeParse(req.body);
    if (!body.success) return res.sendStatus(400);
    const { propertyId, roomId } = req.params;
    const { lockId, previousLockId } = body.data;
    try {
      const status = await prisma.$transaction(async tx => {
        const scope = { id: roomId, category: { propertyId, property: { organizationId: user.orgId, status: "ACTIVE" as const } } };
        const room = await tx.propertyRoom.findFirst({ where: scope });
        if (!room) return 404;
        if (lockId && !await tx.lock.findFirst({ where: { id: lockId, propertyId, isActive: true } })) return 422;
        if (room.lockId === lockId) return 204;
        const changed = await tx.propertyRoom.updateMany({ where: { ...scope, lockId: previousLockId }, data: { lockId } });
        return changed.count === 1 ? 204 : 409;
      }, { isolationLevel: "Serializable" });
      return res.sendStatus(status);
    } catch (error: any) {
      return res.sendStatus(["P2002", "P2034"].includes(error?.code) ? 409 : 500);
    }
  });

  // GET /api/properties
  router.get("/api/properties", async (req, res) => {
    try {
      const user = (req as any).user;
      const orgId = user.orgId as string;

      const items = await prisma.property.findMany({
        where: {
          organizationId: orgId,
          status: { not: "ARCHIVED" },
        },
        orderBy: { createdAt: "desc" },
        include: {
  amenities: {
    orderBy: { name: "asc" },
  },
  taxes: {
    orderBy: { name: "asc" },
  },
  _count: {
            select: {
              locks: true,
              reservations: {
                where: {
                  status: "ACTIVE",
                },
              },
            },
          },
        },
      });

      return res.json({
        items: items.map((p) => ({
          id: p.id,
          name: p.name,
          locks: p._count.locks,
          activeReservations: p._count.reservations,
          pms: "—",
          status: p.status,
          address1: p.address1 ?? "",
          city: p.city ?? "",
          region: p.region ?? "",
          country: p.country ?? "",
          postalCode: p.postalCode ?? "",
          timezone: p.timezone ?? "",
          latitude: p.latitude ?? null,
          longitude: p.longitude ?? null,
          checkInTime: p.checkInTime ?? "15:00",
          cleaningStartOffsetMinutes: p.cleaningStartOffsetMinutes ?? 0,
          slug: p.slug ?? null,
          isPublicBookable: p.isPublicBookable ?? false,
          publicTitle: p.publicTitle ?? null,
          publicDescription: p.publicDescription ?? null,
          publicPhotos: p.publicPhotos ?? null,
          baseNightlyRate: p.baseNightlyRate ?? null,
          cleaningFee: p.cleaningFee ?? null,
          maxGuests: p.maxGuests ?? null,
          minimumNights: p.minimumNights ?? 1,
          maximumNights: p.maximumNights ?? null,
          checkOutTime: p.checkOutTime ?? null,
          amenities: p.amenities ?? [],
          taxes: p.taxes ?? [],
        })),
      });
    } catch (error: any) {
      console.error("GET /api/properties error:", error);
      return res.status(500).json({
        ok: false,
        error: error?.message ?? "Failed to fetch properties",
      });
    }
  });

  // POST /api/properties
  router.post("/api/properties", async (req, res) => {
    try {
      const user = (req as any).user;
      const orgId = user.orgId as string;

const {
  name,
  address1,
  city,
  region,
  country,
  postalCode,
  timezone,
  checkInTime,
  cleaningStartOffsetMinutes,
  latitude: latitudeRaw,
  longitude: longitudeRaw,
} = req.body ?? {};

      
      if (!name || typeof name !== "string" || !name.trim()) {
        return res.status(400).json({
          ok: false,
          error: "Property name is required",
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

      if ((latitude !== null) !== (longitude !== null)) {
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
          ...(configured.length ? {
            roomCategories: {
              create: configured.map(category => ({
                baseType: category.baseType, nightlyRate: category.nightlyRate,
                name: category.name,
                maxOccupants: category.maxOccupants,
                rooms: { create: category.rooms.map(label => ({ label })) },
              })),
            },
          } : {}),
          name: name.trim(),
          address1: address1?.trim() || null,
          ...arrivalLocation,
          city: city?.trim() || null,
          region: region?.trim() || null,
          country: country?.trim() || null,
          postalCode: postalCode?.trim() || null,
          timezone: timezone?.trim() || "America/Puerto_Rico",
          latitude,
          longitude,
          checkInTime: checkInTime || "15:00",
          cleaningStartOffsetMinutes:
            typeof cleaningStartOffsetMinutes === "number"
              ? cleaningStartOffsetMinutes
              : 0,
          status: "ACTIVE",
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
        item: property,
        property: { id: property.id },
        provisioningResult,
     });
    } catch (error: any) {
      console.error("POST /api/properties error:", error);
      return res.status(500).json({
        ok: false,
        error: error?.message ?? "Failed to create property",
      });
    }
  });

  // PATCH /api/properties/:id
  router.patch("/api/properties/:id", async (req, res) => {
    try {
      const user = (req as any).user;
      const orgId = user.orgId as string;
      const { id } = req.params;

      const existing = await prisma.property.findFirst({
        where: {
          id,
          organizationId: orgId,
        },
      });

      if (!existing) {
        return res.status(404).json({
          ok: false,
          error: "Property not found",
        });
      }

      const {
        name,
        address1,
        city,
        region,
        country,
        postalCode,
        timezone,
        checkInTime,
        cleaningStartOffsetMinutes,
        latitude: latitudeRaw,
        longitude: longitudeRaw,
      } = req.body ?? {};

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

      if (
        latitudeRaw !== undefined ||
        longitudeRaw !== undefined
      ) {
        if ((latitude !== null) !== (longitude !== null)) {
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
      }

      let arrivalLocation;
      try { arrivalLocation = parsePropertyArrivalLocation(req.body ?? {}); }
      catch (error) { return res.status(400).json({ ok: false, error: (error as Error).message }); }
      const updated = await prisma.property.update({
        where: { id },
        data: {
          ...arrivalLocation,
          ...(name !== undefined ? { name: String(name).trim() } : {}),
          ...(address1 !== undefined ? { address1: address1?.trim() || null } : {}),
          ...(city !== undefined ? { city: city?.trim() || null } : {}),
          ...(region !== undefined ? { region: region?.trim() || null } : {}),
          ...(country !== undefined ? { country: country?.trim() || null } : {}),
          ...(postalCode !== undefined
            ? { postalCode: String(postalCode || "").trim() || null }
            : {}),
          ...(timezone !== undefined
            ? { timezone: timezone?.trim() || "America/Puerto_Rico" }
            : {}),
          ...(checkInTime !== undefined ? { checkInTime } : {}),
          ...(cleaningStartOffsetMinutes !== undefined
            ? { cleaningStartOffsetMinutes: Number(cleaningStartOffsetMinutes) || 0 }
            : {}),
          ...(latitudeRaw !== undefined ? { latitude } : {}),
          ...(longitudeRaw !== undefined ? { longitude } : {}),
        },
      });

      return res.json({
        ok: true,
        item: updated,
      });
    } catch (error: any) {
      console.error("PATCH /api/properties/:id error:", error);
      return res.status(500).json({
        ok: false,
        error: error?.message ?? "Failed to update property",
      });
    }
  });

  // POST /api/properties/:id/archive (sin cambios)
  router.post("/api/properties/:id/archive", async (req, res) => {
    try {
      const user = (req as any).user;
      const orgId = user.orgId as string;
      const { id } = req.params;

      const existing = await prisma.property.findFirst({
        where: {
          id,
          organizationId: orgId,
        },
        include: {
          _count: {
            select: {
              reservations: {
                where: {
                  status: "ACTIVE",
                },
              },
            },
          },
        },
      });

      if (!existing) {
        return res.status(404).json({
          ok: false,
          error: "Property not found",
        });
      }

      if (existing._count.reservations > 0) {
        return res.status(400).json({
          ok: false,
          error: "Cannot archive a property with active reservations",
        });
      }

      const archived = await prisma.property.update({
        where: { id },
        data: {
          status: "ARCHIVED",
        },
      });

      return res.json({
        ok: true,
        item: archived,
      });
    } catch (error: any) {
      console.error("POST /api/properties/:id/archive error:", error);
      return res.status(500).json({
        ok: false,
        error: error?.message ?? "Failed to archive property",
      });
    }
  });

  return router;
}