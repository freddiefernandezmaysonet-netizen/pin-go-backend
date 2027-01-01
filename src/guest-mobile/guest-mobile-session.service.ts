import { createHash, randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { ACTIVATION_PREFIX, activationHash, activeAppStayWhere, lockAppStay } from "./ota-guest-app-activation.service.js";
import { guestAppVerificationChannel } from "./guest-app-verification-channel.policy.js";

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// Turn on client retention metadata only after all reservation writers are
// running the reconciliation code and the previous API deployment is drained.
// Default preserves the existing client expiry contract during staged rollout.
export function guestDeviceContinuityClientEnabled() {
  return process.env.GUEST_DEVICE_SESSION_CONTINUITY_CLIENT_ENABLED === "true";
}

function normalizeToken(value: unknown) {
  const token = String(value ?? "").trim();
  if (!/^[A-Za-z0-9_-]{16,200}$/.test(token)) {
    throw new Error("GUEST_MOBILE_INVALID_STAY_TOKEN");
  }
  return token;
}

function hashToken(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function makeBearer() {
  return randomBytes(32).toString("base64url");
}

export async function exchangeGuestStayToken(
  prisma: PrismaClient,
  input: {
    guestToken: unknown;
    deviceLabel?: string | null;
    platform?: string | null;
    now?: Date;
  },
) {
  let guestToken = normalizeToken(input.guestToken);
  const now = input.now ?? new Date();

  return prisma.$transaction(async tx => {
    let activationId: string | undefined;
    if (guestToken.startsWith(ACTIVATION_PREFIX)) {
      const activation = await tx.guestAppActivationChallenge.findUnique({
        where: { activationTokenHash: activationHash(guestToken) },
        include: { reservation: { select: { id: true, guestToken: true } } },
      });
      if (!activation || !activation.verifiedAt || !activation.deliveredAt || activation.revokedAt || activation.consumedAt ||
          !activation.activationExpiresAt || activation.activationExpiresAt <= now || !activation.reservation.guestToken ||
          activation.guestTokenHash !== activationHash(activation.reservation.guestToken))
        throw Error("GUEST_MOBILE_ACTIVATION_REQUIRED");
      await lockAppStay(tx, activation.reservationId);
      const consumed = await tx.guestAppActivationChallenge.updateMany({
        where: { id: activation.id, consumedAt: null, revokedAt: null, activationExpiresAt: { gt: now } },
        data: { consumedAt: now },
      });
      if (consumed.count !== 1) throw Error("GUEST_MOBILE_ACTIVATION_REQUIRED");
      activationId = activation.id;
      guestToken = activation.reservation.guestToken;
    }
    const reservation = await tx.reservation.findFirst({
      where: {
        guestToken,
        OR: [
          { guestTokenExpiresAt: null },
          { guestTokenExpiresAt: { gt: now } },
        ],
      },
      select: {
        id: true,
        reservationNumber: true,
        guestName: true,
        guestEmail: true,
        guestPhone: true,
        source: true, externalProvider: true, externalId: true,
        status: true, cancelledAt: true, checkOut: true, guestTokenExpiresAt: true,
        property: { select: { status: true } },
        guestStayLink: {
          select: {
            id: true,
            guestPersonId: true,
            revokedAt: true,
          },
        },
      },
    });

    if (!reservation || !reservation.reservationNumber) {
      throw new Error("GUEST_MOBILE_STAY_NOT_AVAILABLE");
    }

    if (!activationId) throw Error("GUEST_MOBILE_ACTIVATION_REQUIRED");
    if (!guestAppVerificationChannel(reservation) || reservation.status !== "ACTIVE" || reservation.cancelledAt ||
        reservation.property.status !== "ACTIVE" || reservation.checkOut <= now ||
        !reservation.guestTokenExpiresAt || reservation.guestTokenExpiresAt <= now)
      throw Error("GUEST_MOBILE_STAY_NOT_AVAILABLE");

    let guestPersonId: string;

    if (reservation.guestStayLink) {
      if (reservation.guestStayLink.revokedAt) {
        throw new Error("GUEST_MOBILE_STAY_LINK_REVOKED");
      }
      guestPersonId = reservation.guestStayLink.guestPersonId;
    } else {
      const person = await tx.guestPerson.create({
        data: {
          primaryEmail: reservation.guestEmail,
          primaryPhone: reservation.guestPhone,
          displayName: reservation.guestName,
        },
        select: { id: true },
      });

      await tx.guestStayLink.create({
        data: {
          guestPersonId: person.id,
          reservationId: reservation.id,
        },
      });

      guestPersonId = person.id;
    }

    const bearer = makeBearer();
    // Distinguish the device's absolute credential lifetime from the server's
    // effective stay-authorized session expiry. The existing client may discard
    // credentials on its local expiresAt; continuous approved extensions must
    // not require relinking. The persisted expiry still ends at checkout.
    const deviceExpiresAt = new Date(now.getTime() + SESSION_TTL_MS);
    const expiresAt = new Date(Math.min(+deviceExpiresAt, +reservation.checkOut, +reservation.guestTokenExpiresAt!));

    const session = await tx.guestDeviceSession.create({
      data: {
        guestPersonId,
        ...(activationId ? { guestAppActivationId: activationId } : {}),
        tokenHash: hashToken(bearer),
        deviceLabel: String(input.deviceLabel ?? "").trim().slice(0, 120) || null,
        platform: String(input.platform ?? "").trim().toLowerCase().slice(0, 32) || null,
        expiresAt, createdAt: now,
      },
      select: { id: true },
    });

    return {
      bearer,
      sessionId: session.id,
      expiresAt: guestDeviceContinuityClientEnabled() ? deviceExpiresAt : expiresAt,
      authorizationExpiresAt: expiresAt,
      guestPersonId,
      stay: {
        reservationNumber: reservation.reservationNumber,
      },
    };
  });
}

/** Move only an existing live, verified device session's server-side checkout
 * limit after an authoritative reservation date change. Never revive an
 * expired/revoked session, rotate a bearer, or exceed its original 30-day cap.
 * Serializes with activation and rechecks the current reservation snapshot.
 */
export async function reconcileGuestDeviceSessionCheckout(prisma: PrismaClient, input: {
  reservationId: string; previousCheckout: Date; nextCheckout: Date; now?: Date;
}) {
  const now = input.now ?? new Date();
  const { reservationId, previousCheckout, nextCheckout } = input;
  if (+previousCheckout === +nextCheckout) return 0;
  return prisma.$transaction(async tx => {
    await lockAppStay(tx, reservationId);
    const rows = await tx.$queryRaw<Array<{id:string}>>`SELECT id FROM "Reservation" WHERE id = ${reservationId} FOR UPDATE`;
    if (!rows.length) return 0;
    const stay = await tx.reservation.findUnique({ where: { id: reservationId },
      select: { status: true, cancelledAt: true, checkOut: true, lastReconciledCheckOut: true,
        guestToken: true, guestTokenExpiresAt: true, property: { select: { status: true } },
        guestStayLink: { select: { guestPersonId: true, revokedAt: true } } } });
    if (!stay || stay.status !== "ACTIVE" || stay.cancelledAt || stay.property.status !== "ACTIVE" ||
        +stay.checkOut !== +nextCheckout || !stay.lastReconciledCheckOut || +stay.lastReconciledCheckOut !== +previousCheckout ||
        !stay.guestToken || !stay.guestTokenExpiresAt || stay.guestTokenExpiresAt <= now ||
        !stay.guestStayLink || stay.guestStayLink.revokedAt) return 0;
    // A closed or already expired prior window cannot be reopened via renewal.
    if (nextCheckout > previousCheckout && previousCheckout <= now) return 0;
    const proof = {
      reservationId, guestTokenHash: activationHash(stay.guestToken), revokedAt: null,
      verifiedAt: { not: null }, deliveredAt: { not: null }, consumedAt: { not: null },
    };
    const sessions = await tx.guestDeviceSession.findMany({
      where: { guestPersonId: stay.guestStayLink.guestPersonId, revokedAt: null,
        expiresAt: { gt: now }, guestAppActivation: { is: proof } },
      select: { id: true, expiresAt: true, createdAt: true },
    });
    let updated = 0;
    for (const session of sessions) {
      const deadline = new Date(Math.min(+nextCheckout, +stay.guestTokenExpiresAt, +session.createdAt + SESSION_TTL_MS));
      if (+deadline === +session.expiresAt) continue;
      // Extend only a session demonstrably capped by the prior checkout.
      // A shorter independent expiry is never relaxed.
      if (deadline > session.expiresAt && +session.expiresAt !== +previousCheckout) continue;
      const result = await tx.guestDeviceSession.updateMany({
        where: { id: session.id, guestPersonId: stay.guestStayLink.guestPersonId, revokedAt: null,
          expiresAt: session.expiresAt, guestAppActivation: { is: proof } },
        data: { expiresAt: deadline },
      });
      updated += result.count;
    }
    return updated;
  });
}

export async function resolveGuestMobileSession(
  prisma: PrismaClient,
  bearerValue: unknown,
  now = new Date(),
) {
  const bearer = normalizeToken(bearerValue);
  const session = await prisma.guestDeviceSession.findUnique({
    where: { tokenHash: hashToken(bearer) },
    select: {
      id: true,
      guestPersonId: true,
      expiresAt: true,
      createdAt: true,
      revokedAt: true,
      guestAppActivation: { select: {
        revokedAt: true, guestTokenHash: true,
        reservation: { select: { id: true, guestToken: true, reservationNumber: true } },
      } },
    },
  });

  if (!session || session.revokedAt || session.expiresAt <= now) {
    throw new Error("GUEST_MOBILE_UNAUTHENTICATED");
  }

  if (session.guestAppActivation) {
    const proof = session.guestAppActivation;
    if (proof.revokedAt || !proof.reservation.guestToken ||
        proof.guestTokenHash !== activationHash(proof.reservation.guestToken) ||
        !await prisma.reservation.findFirst({ where: { id: proof.reservation.id, ...activeAppStayWhere(now) }, select: { id: true } }))
      throw Error("GUEST_MOBILE_UNAUTHENTICATED");
  } else {
    // A session originally created with just a copied stay link must reverify.
    throw Error("GUEST_MOBILE_UNAUTHENTICATED");
  }

  return { ...session, deviceSessionExpiresAt: new Date(+session.createdAt + SESSION_TTL_MS) };
}

export async function authorizeGuestMobileStay(
  prisma: PrismaClient,
  input: {
    guestPersonId: string;
    reservationNumber: string;
    now?: Date;
  },
) {
  const now = input.now ?? new Date();
  const link = await prisma.guestStayLink.findFirst({
    where: {
      guestPersonId: input.guestPersonId,
      revokedAt: null,
      reservation: {
        reservationNumber: input.reservationNumber,
      },
    },
    select: {
      reservation: {
        select: {
          id: true,
          reservationNumber: true,
          status: true,
          checkIn: true,
          checkOut: true,
          guestTokenExpiresAt: true,
        },
      },
    },
  });

  if (!link?.reservation?.reservationNumber) {
    throw new Error("GUEST_MOBILE_STAY_NOT_AUTHORIZED");
  }

  return {
    reservationId: link.reservation.id,
    reservationNumber: link.reservation.reservationNumber,
    status: link.reservation.status,
    checkIn: link.reservation.checkIn,
    checkOut: link.reservation.checkOut,
    stayEnded: link.reservation.checkOut <= now,
  };
}

export async function readGuestMobileStay(
  prisma: PrismaClient,
  input: { guestPersonId: string; reservationNumber: string },
) {
  const link = await prisma.guestStayLink.findFirst({
    where: {
      guestPersonId: input.guestPersonId,
      revokedAt: null,
      reservation: { reservationNumber: input.reservationNumber },
    },
    select: {
      reservation: {
        select: {
          reservationNumber: true,
          status: true,
          preferredLanguage: true,
          checkIn: true,
          checkOut: true,
          verificationStatus: true,
          guestAccessReleaseStatus: true,
          property: {
            select: { name: true, timezone: true },
          },
          guestJourney: {
            select: { currentState: true },
          },
        },
      },
    },
  });

  if (!link?.reservation?.reservationNumber) {
    throw new Error("GUEST_MOBILE_STAY_NOT_AUTHORIZED");
  }

  const stay = link.reservation;
  return {
    reservationNumber: stay.reservationNumber,
    status: stay.status,
    preferredLanguage: stay.preferredLanguage,
    checkIn: stay.checkIn,
    checkOut: stay.checkOut,
    verificationStatus: stay.verificationStatus,
    accessReleaseStatus: stay.guestAccessReleaseStatus,
    guestJourneyState: stay.guestJourney?.currentState ?? null,
    property: {
      name: stay.property.name,
      timezone: stay.property.timezone,
    },
  };
}

export async function resolveGuestMobilePinAIScope(
  prisma: PrismaClient,
  input: { guestPersonId: string; reservationNumber: string; now?: Date },
) {
  const now = input.now ?? new Date();
  const link = await prisma.guestStayLink.findFirst({
    where: {
      guestPersonId: input.guestPersonId,
      revokedAt: null,
      reservation: {
        reservationNumber: input.reservationNumber,
        status: "ACTIVE",
        property: { status: "ACTIVE" },
      },
    },
    select: {
      reservation: {
        select: {
          id: true,
          propertyId: true,
          guestToken: true,
          guestTokenExpiresAt: true,
          property: { select: { organizationId: true } },
        },
      },
    },
  });

  const reservation = link?.reservation;
  if (
    !reservation?.guestToken ||
    !reservation.guestTokenExpiresAt ||
    reservation.guestTokenExpiresAt <= now
  ) {
    throw new Error("GUEST_MOBILE_PIN_AI_NOT_AVAILABLE");
  }

  return {
    reservationId: reservation.id,
    propertyId: reservation.propertyId,
    organizationId: reservation.property.organizationId,
    guestToken: reservation.guestToken,
  };
}
