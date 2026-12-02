import { doubleInventory } from "./direct-booking-parador-lab.js";
import {
  PrismaClient,
  type Prisma,
  ReservationModificationStatus,
  ReservationStatus,
} from "@prisma/client";

const prisma = new PrismaClient();
type AvailabilityClient = Pick<Prisma.TransactionClient, "propertyRoomCategory" | "reservation" | "reservationModification" | "propertyBlockedDate" | "directBookingPricingSnapshot">;

function toDateKey(date: Date) {
  return date.toISOString().slice(0, 10);
}

function addDays(date: Date, days: number) {
  const next = new Date(date);
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

function eachNightDateKeys(checkIn: Date, checkOut: Date) {
  const dates: string[] = [];

  let cursor = new Date(
    Date.UTC(
      checkIn.getUTCFullYear(),
      checkIn.getUTCMonth(),
      checkIn.getUTCDate()
    )
  );

  const end = new Date(
    Date.UTC(
      checkOut.getUTCFullYear(),
      checkOut.getUTCMonth(),
      checkOut.getUTCDate()
    )
  );

  while (cursor < end) {
    dates.push(toDateKey(cursor));
    cursor = addDays(cursor, 1);
  }

  return dates;
}

const paradorLocalDate = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Puerto_Rico" });
function paradorNights(checkIn: Date, checkOut: Date) {
  return eachNightDateKeys(new Date(paradorLocalDate.format(checkIn)), new Date(paradorLocalDate.format(checkOut)));
}

// Each active booking consumes capacity on occupied nights only. Treat a
// reservation without a room breakdown as exclusive use of the parador.
function occupiedDoubleRooms(reservations: Array<{
  checkIn: Date; checkOut: Date; _count: { roomStays: number };
}>, capacity: number) {
  const nights = new Map<string, number>();
  for (const reservation of reservations) {
    for (const key of paradorNights(reservation.checkIn, reservation.checkOut)) {
      nights.set(key, (nights.get(key) ?? 0) + (reservation._count.roomStays || capacity));
    }
  }
  return nights;
}

async function addCheckoutHolds(client: AvailabilityClient, occupied: Map<string, number>,
  propertyId: string, from: Date, to: Date) {
  const holds = await client.directBookingPricingSnapshot.findMany({
    where: { propertyId, heldRooms: { gt: 0 }, checkIn: { lt: to }, checkOut: { gt: from } },
    select: { heldRooms: true, checkIn: true, checkOut: true },
  });
  for (const hold of holds) {
    for (const night of paradorNights(hold.checkIn, hold.checkOut)) {
      occupied.set(night, (occupied.get(night) ?? 0) + hold.heldRooms);
    }
  }
}

export async function checkPropertyAvailability(input: {
  propertyId: string;
  checkIn: Date;
  checkOut: Date;
  requestedDoubleRooms?: number;
  excludeReservationId?: string;
  excludeReservationModificationId?: string;
}, client: AvailabilityClient = prisma) {
  const {
    propertyId,
    checkIn,
    checkOut,
    excludeReservationId,
    excludeReservationModificationId,
  } = input;

  if (!propertyId) {
    throw new Error("propertyId is required");
  }

  if (!(checkIn instanceof Date) || Number.isNaN(checkIn.getTime())) {
    throw new Error("Invalid checkIn");
  }

  if (!(checkOut instanceof Date) || Number.isNaN(checkOut.getTime())) {
    throw new Error("Invalid checkOut");
  }

  if (checkOut <= checkIn) {
    throw new Error("checkOut must be after checkIn");
  }

  const reservationWhere = {
      propertyId,
      status: ReservationStatus.ACTIVE,
      ...(excludeReservationId
        ? { id: { not: excludeReservationId } }
        : {}),
      checkIn: {
        lt: checkOut,
      },
      checkOut: {
        gt: checkIn,
      },
    };
  if (input.requestedDoubleRooms !== undefined) {
    const count = input.requestedDoubleRooms;
    const inventory = await doubleInventory(client, propertyId);
    if (!inventory || !Number.isSafeInteger(count) || count < 1 || count > inventory.capacity) throw new Error("INVALID_ROOM_COUNT");
    const rows = await client.reservation.findMany({ where: reservationWhere, select: {
      checkIn: true, checkOut: true, _count: { select: { roomStays: true } },
    } });
    // Overlap query may include a longer reservation. Count only requested nights.
    const requested = paradorNights(checkIn, checkOut);
    const occupied = occupiedDoubleRooms(rows, inventory.capacity);
    await addCheckoutHolds(client, occupied, propertyId, checkIn, checkOut);
    if (requested.some(key => (occupied.get(key) ?? 0) + count > inventory.capacity)) {
      return { available: false, conflict: { type: "ROOM_CAPACITY" } };
    }
  } else {
    const reservationConflict = await client.reservation.findFirst({
      where: reservationWhere,
      select: {
        id: true,
        checkIn: true,
        checkOut: true,
        status: true,
      },
    });

    if (reservationConflict) {
      return {
        available: false,
        conflict: {
          type: "RESERVATION",
          ...reservationConflict,
        },
      };
    }
  }

  const now = new Date();
  const modificationHoldConflict =
    await client.reservationModification.findFirst({
      where: {
        ...(excludeReservationModificationId
          ? { id: { not: excludeReservationModificationId } }
          : {}),
        reservation: {
          propertyId,
        },
        proposedCheckIn: {
          lt: checkOut,
        },
        proposedCheckOut: {
          gt: checkIn,
        },
        OR: [
          { status: ReservationModificationStatus.APPLYING },
          {
            status: ReservationModificationStatus.PAYMENT_PROCESSING,
          },
          {
            status: ReservationModificationStatus.AWAITING_PAYMENT,
            checkoutExpiresAt: {
              gt: now,
            },
          },
        ],
      },
      select: {
        id: true,
        proposedCheckIn: true,
        proposedCheckOut: true,
        status: true,
        checkoutExpiresAt: true,
      },
    });

  if (modificationHoldConflict) {
    return {
      available: false,
      conflict: {
        type: "RESERVATION_MODIFICATION_HOLD",
        ...modificationHoldConflict,
      },
    };
  }

  const turnoverConflict = await findLateCheckoutTurnoverConflict(client, input, now);
  if (turnoverConflict) {
    return { available: false, conflict: { type: "STAY_TIME_TURNOVER_HOLD", ...turnoverConflict } };
  }

  const blockedDateConflict = await client.propertyBlockedDate.findFirst({
    where: {
      propertyId,
      startDate: {
        lt: checkOut,
      },
      endDate: {
        gt: checkIn,
      },
    },
    select: {
      id: true,
      startDate: true,
      endDate: true,
      reason: true,
    },
  });

  if (blockedDateConflict) {
    return {
      available: false,
      conflict: {
        type: "BLOCKED_DATE",
        ...blockedDateConflict,
      },
    };
  }

  return {
    available: true,
    conflict: null,
  };
}

export async function getPropertyBlockedDateKeys(input: {
  propertyId: string;
  doubleRoomCalendar?: boolean;
  from: Date;
  to: Date;
  excludeReservationId?: string;
  excludeReservationModificationId?: string;
}, client: AvailabilityClient = prisma) {
  const {
    propertyId,
    from,
    to,
    excludeReservationId,
    excludeReservationModificationId,
  } = input;

  if (!propertyId) {
    throw new Error("propertyId is required");
  }

  if (!(from instanceof Date) || Number.isNaN(from.getTime())) {
    throw new Error("Invalid from");
  }

  if (!(to instanceof Date) || Number.isNaN(to.getTime())) {
    throw new Error("Invalid to");
  }

  if (to <= from) {
    throw new Error("to must be after from");
  }

  const reservations = await client.reservation.findMany({
    where: {
      propertyId,
      status: ReservationStatus.ACTIVE,
      ...(excludeReservationId
        ? { id: { not: excludeReservationId } }
        : {}),
      checkIn: {
        lt: to,
      },
      checkOut: {
        gt: from,
      },
    },
    select: {
      id: true,
      checkIn: true,
      checkOut: true,
      status: true,
      ...(input.doubleRoomCalendar ? { _count: { select: { roomStays: true } } } : {}),
    },
    orderBy: {
      checkIn: "asc",
    },
  });

  const now = new Date();
  const modificationHolds = await client.reservationModification.findMany({
    where: {
      ...(excludeReservationModificationId
        ? { id: { not: excludeReservationModificationId } }
        : {}),
      reservation: {
        propertyId,
      },
      proposedCheckIn: {
        lt: to,
      },
      proposedCheckOut: {
        gt: from,
      },
      OR: [
          { status: ReservationModificationStatus.APPLYING },
        {
          status: ReservationModificationStatus.PAYMENT_PROCESSING,
        },
        {
          status: ReservationModificationStatus.AWAITING_PAYMENT,
          checkoutExpiresAt: {
            gt: now,
          },
        },
      ],
    },
    select: {
      id: true,
      proposedCheckIn: true,
      proposedCheckOut: true,
      status: true,
      checkoutExpiresAt: true,
    },
    orderBy: {
      proposedCheckIn: "asc",
    },
  });

  const manualBlocks = await client.propertyBlockedDate.findMany({
    where: {
      propertyId,
      startDate: {
        lt: to,
      },
      endDate: {
        gt: from,
      },
    },
    select: {
      id: true,
      startDate: true,
      endDate: true,
      reason: true,
    },
    orderBy: {
      startDate: "asc",
    },
  });

  const blockedDateKeys = new Set<string>();

  if (input.doubleRoomCalendar) {
    const inventory = await doubleInventory(client, propertyId);
    if (!inventory) throw new Error("DOUBLE_ROOM_INVENTORY_UNAVAILABLE");
    const counts = occupiedDoubleRooms(reservations, inventory.capacity);
    await addCheckoutHolds(client, counts, propertyId, from, to);
    for (const [key, occupied] of counts) {
      if (occupied >= inventory.capacity) blockedDateKeys.add(key);
    }
  } else {
    for (const reservation of reservations) {
      for (const dateKey of eachNightDateKeys(reservation.checkIn, reservation.checkOut)) {
        blockedDateKeys.add(dateKey);
      }
    }
  }

  for (const hold of modificationHolds) {
    for (const dateKey of eachNightDateKeys(
      hold.proposedCheckIn,
      hold.proposedCheckOut
    )) {
      blockedDateKeys.add(dateKey);
    }
  }

  for (const block of manualBlocks) {
    for (const dateKey of eachNightDateKeys(block.startDate, block.endDate)) {
      blockedDateKeys.add(dateKey);
    }
  }

  return {
    blockedDates: Array.from(blockedDateKeys).sort(),
    reservations,
    modificationHolds,
    manualBlocks,
  };
}

/** Read the immutable promised turnover interval. No calendar/OTA day block is
 * created. This is a reader guard; it does not serialize reservation writers. */
async function findLateCheckoutTurnoverConflict(client: AvailabilityClient, input: {
  propertyId: string; checkIn: Date; checkOut: Date;
  excludeReservationId?: string; excludeReservationModificationId?: string;
}, now: Date) {
  // Validated quote windows cannot exceed 24h offset + 24h committed duration.
  const rows = await client.reservationModification.findMany({ where: {
    ...(input.excludeReservationModificationId ? { id: { not: input.excludeReservationModificationId } } : {}),
    ...(input.excludeReservationId ? { reservationId: { not: input.excludeReservationId } } : {}),
    requestSource: "PIN_AI_GUEST_SERVICES",
    guestConfirmation: { path: ["quoteTerms", "operation"], equals: "LATE_CHECKOUT" },
    reservation: { propertyId: input.propertyId, status: "ACTIVE" },
    proposedCheckOut: { gt: new Date(input.checkIn.getTime() - 2 * 86_400_000), lt: input.checkOut },
    OR: [{ status: "APPLYING" }, { status: "PAYMENT_PROCESSING" }, { status: "APPLIED" },
      { status: "AWAITING_PAYMENT", checkoutExpiresAt: { gt: now } }],
  }, take: 101, select: { id: true, reservationId: true, status: true, appliedAt: true,
    currentCheckOut: true, proposedCheckOut: true, guestConfirmation: true,
    reservation: { select: { checkOut: true, property: { select: { organizationId: true } } } } } });
  if (rows.length > 100) throw new Error("STAY_TIME_TURNOVER_REQUIRES_REVIEW");
  for (const row of rows) {
    // A later canonical date change supersedes this historical applied window.
    if (row.status === "APPLIED" && row.reservation.checkOut.getTime() !== row.proposedCheckOut.getTime()) continue;
    const confirmation = row.guestConfirmation as Record<string, unknown> | null;
    const terms = confirmation?.quoteTerms as Record<string, unknown> | undefined;
    const departure = terms?.departureCleaning as Record<string, unknown> | undefined;
    const until = typeof terms?.requiredFreeUntil === "string" ? new Date(terms.requiredFreeUntil) : new Date(NaN);
    const duration = departure?.durationMinutes;
    const offset = departure?.offsetMinutes;
    if (confirmation?.source !== "PIN_AI_GUEST_SERVICES" || confirmation.confirmed !== true ||
        confirmation.operation !== "LATE_CHECKOUT" || terms?.version !== "stay_time_quote_v1" ||
        terms.propertyId !== input.propertyId || terms.reservationId !== row.reservationId ||
        terms.organizationId !== row.reservation.property.organizationId ||
        terms.currentCheckOut !== row.currentCheckOut.toISOString() ||
        terms.proposedCheckOut !== row.proposedCheckOut.toISOString() ||
        row.proposedCheckOut <= row.currentCheckOut ||
        departure?.version !== "departure_cleaning_v1" ||
        !Number.isInteger(duration) || Number(duration) < 15 || Number(duration) > 1440 ||
        !Number.isInteger(offset) || Number(offset) < 0 || Number(offset) > 1440 ||
        !Number.isFinite(until.getTime()) ||
        until.getTime() !== row.proposedCheckOut.getTime() + (Number(duration) + Number(offset)) * 60_000 ||
        (row.status === "APPLIED" && !row.appliedAt)) throw new Error("STAY_TIME_TURNOVER_REQUIRES_REVIEW");
    if (until > input.checkIn) return { id: row.id, reservationId: row.reservationId,
      startsAt: row.proposedCheckOut, endsAt: until, status: row.status };
  }
  return null;
}
