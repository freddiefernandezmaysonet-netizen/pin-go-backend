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

type Inventory = NonNullable<Awaited<ReturnType<typeof doubleInventory>>>;
type BookedPeriod = { checkIn: Date; checkOut: Date; roomStays?: Array<{categoryId: string}> };

async function occupiedRoomNights(client: AvailabilityClient, inventory: Inventory, propertyId: string,
  from: Date, to: Date, reservations: BookedPeriod[]) {
  const nights = new Map<string, Map<string, number>>();
  const holds = await client.directBookingPricingSnapshot.findMany({
    where: {propertyId, heldRooms: {gt: 0}, checkIn: {lt: to}, checkOut: {gt: from}},
    select: {checkIn: true, checkOut: true, roomSelection: true, heldRooms: true},
  });
  function occupy(start: Date, end: Date, ids: unknown[]) {
    const demand = new Map<string, number>();
    for (const raw of ids) {
      const id = raw === "double" ? inventory.categoryId : raw;
      if (typeof id !== "string" || !inventory.categories.some(c => c.categoryId === id)) {
        demand.clear();
        break;
      }
      demand.set(id, (demand.get(id) ?? 0) + 1);
    }
    // Whole-property and unrecognizable legacy bookings block every category.
    if (!demand.size) for (const c of inventory.categories) demand.set(c.categoryId, c.capacity);
    for (const night of paradorNights(start, end)) {
      const used = nights.get(night) ?? new Map<string, number>();
      for (const [id, count] of demand) used.set(id, (used.get(id) ?? 0) + count);
      nights.set(night, used);
    }
  }
  for (const r of reservations) occupy(r.checkIn, r.checkOut, (r.roomStays ?? []).map(l => l.categoryId));
  for (const h of holds) {
    const lines = Array.isArray(h.roomSelection) && h.roomSelection.length === h.heldRooms ? h.roomSelection : [];
    occupy(h.checkIn, h.checkOut, lines.map(l => l && typeof l === "object" && "categoryId" in l ? l.categoryId : null));
  }
  return nights;
}

export async function checkPropertyAvailability(input: {
  propertyId: string;
  checkIn: Date;
  checkOut: Date;
  requestedDoubleRooms?: number;
  categoryIds?: unknown;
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
    const ids = input.categoryIds === undefined ? Array(count).fill(inventory.categoryId) : input.categoryIds;
    if (!Array.isArray(ids) || ids.length !== count || ids.some(id => !inventory.categories.some(c => c.categoryId === id))) {
      return { available: false, conflict: { type: "INVALID_ROOM_CATEGORY" } };
    }
    const rows = await client.reservation.findMany({ where: reservationWhere, select: {
      checkIn: true, checkOut: true, roomStays: {select:{categoryId:true}},
    } });
    const nights = await occupiedRoomNights(client, inventory, propertyId, checkIn, checkOut, rows);
    const demand = new Map<string, number>();
    for (const id of ids) demand.set(id, (demand.get(id) ?? 0) + 1);
    if (paradorNights(checkIn, checkOut).some(night => inventory.categories.some(c =>
      (demand.get(c.categoryId) ?? 0) > Math.max(0, c.capacity - (nights.get(night)?.get(c.categoryId) ?? 0))))) {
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
      ...(input.doubleRoomCalendar ? { roomStays: { select: { categoryId: true } } } : {}),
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
    const nights = await occupiedRoomNights(client, inventory, propertyId, from, to, reservations);
    for (const [night, used] of nights) {
      if (inventory.categories.every(c => (used.get(c.categoryId) ?? 0) >= c.capacity)) blockedDateKeys.add(night);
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
