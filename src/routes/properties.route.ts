import {archiveWithMonthlyBillingGuard,PinAIMonthlyBillingOpenError} from "../pin-ai/monthly-membership-lifecycle.js";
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

export function buildPropertiesRouter(prisma: PrismaClient) {
  const router = Router();

  router.use(requireAuth);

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
      const property = await prisma.property.create({
        data: {
          organizationId: orgId,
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

      const archived = await archiveWithMonthlyBillingGuard(prisma,{organizationId:orgId,propertyId:id});

      return res.json({
        ok: true,
        item: archived,
      });
    } catch (error: any) {
      if(error instanceof PinAIMonthlyBillingOpenError)return res.status(409).json({ok:false,error:"Stop Pin AI monthly renewal or cancel its pending payment request before archiving this property. Archive is available after confirmed cancellation."});
      if(error?.code==="P2034")return res.status(409).json({ok:false,error:"Property billing state changed. Refresh and try again."});
      console.error("POST /api/properties/:id/archive error:", error);
      return res.status(500).json({
        ok: false,
        error: error?.message ?? "Failed to archive property",
      });
    }
  });

  return router;
}