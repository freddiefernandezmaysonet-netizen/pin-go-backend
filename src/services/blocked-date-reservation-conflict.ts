import { ReservationStatus, type Prisma } from "@prisma/client";
import { formatInTimeZone } from "date-fns-tz";

const DAY_MS = 86_400_000;

export async function findBlockedDateReservationConflict(
  db: Pick<Prisma.TransactionClient, "reservation">,
  { propertyId, timezone, start, end, dateOnly }: {
    propertyId: string;
    timezone: string;
    start: Date;
    end: Date;
    dateOnly: boolean;
  },
) {
  const select = { id: true, checkIn: true, checkOut: true, guestName: true } as const;
  const where = { propertyId, status: ReservationStatus.ACTIVE } as const;

  // Keep the existing interval semantics for callers that send timestamp boundaries.
  if (!dateOnly) {
    return db.reservation.findFirst({
      where: { ...where, checkIn: { lt: end }, checkOut: { gt: start } },
      select,
    });
  }

  // Date-only blocks name local nights, though their storage boundaries are UTC dates.
  // A one-day cushion covers either direction of a property timezone's UTC offset.
  const candidates = await db.reservation.findMany({
    where: {
      ...where,
      checkIn: { lt: new Date(end.getTime() + DAY_MS) },
      checkOut: { gt: new Date(start.getTime() - DAY_MS) },
    },
    select,
  });
  const firstNight = start.toISOString().slice(0, 10);
  const exclusiveEnd = end.toISOString().slice(0, 10);
  return candidates.find(({ checkIn, checkOut }) => {
    const arrival = formatInTimeZone(checkIn, timezone, "yyyy-MM-dd");
    const departure = formatInTimeZone(checkOut, timezone, "yyyy-MM-dd");
    return arrival < departure && arrival < exclusiveEnd && departure > firstNight;
  }) ?? null;
}
