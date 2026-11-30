import assert from "node:assert/strict";
import test from "node:test";
import type { Prisma } from "@prisma/client";
import { findBlockedDateReservationConflict, isValidPropertyTime } from "../routes/dashboard.properties.route.js";

test("accepts valid HH:mm property checkout times", () => {
  for (const value of ["11:00", "10:30", "23:59", "00:00"]) {
    assert.equal(isValidPropertyTime(value), true, value);
  }
});

test("rejects invalid property checkout times", () => {
  for (const value of ["24:00", "11:60", "11", "text", ""]) {
    assert.equal(isValidPropertyTime(value), false, value);
  }
});

const day = (d: number) => new Date(Date.UTC(2026, 11, d));

function stay(id: string, checkIn: string, checkOut: string, status = "ACTIVE", propertyId = "hotel-1") {
  return { id, checkIn: new Date(checkIn), checkOut: new Date(checkOut), guestName: "Test", status, propertyId };
}

function dbFor(...rows: ReturnType<typeof stay>[]) {
  type Conditions = { where: { propertyId: string; status: string; checkIn: { lt: Date }; checkOut: { gt: Date } } };
  const match = ({ where }: Conditions) => rows.filter((r) =>
    r.status === where.status && r.propertyId === where.propertyId &&
    r.checkIn < where.checkIn.lt && r.checkOut > where.checkOut.gt
  );
  return {
    reservation: {
      findMany: async (args: Conditions) => match(args),
      findFirst: async (args: Conditions) => match(args)[0] ?? null,
    },
  } as unknown as Pick<Prisma.TransactionClient, "reservation">;
}

const block = {
  propertyId: "hotel-1",
  timezone: "America/Puerto_Rico",
  start: day(10),
  end: day(11),
  dateOnly: true,
};
const departing = stay("departure", "2026-12-08T20:00Z", "2026-12-10T16:00Z");

test("permits blocking a Puerto Rico checkout night without changing the stay", async () => {
  assert.equal(await findBlockedDateReservationConflict(dbFor(departing), block), null);
  assert.equal(departing.checkOut.toISOString(), "2026-12-10T16:00:00.000Z");
});

test("still rejects an existing same-day arrival or an occupied night", async () => {
  const arriving = stay("arrival", "2026-12-10T20:00Z", "2026-12-11T16:00Z");
  assert.equal((await findBlockedDateReservationConflict(dbFor(departing, arriving), block))?.id, "arrival");
  assert.equal((await findBlockedDateReservationConflict(dbFor(departing), { ...block, start: day(9) }))?.id, "departure");
});

test("accepts a reservation starting at the block's exclusive end", async () => {
  const adjacent = stay("adjacent", "2026-12-11T20:00Z", "2026-12-12T16:00Z");
  assert.equal(await findBlockedDateReservationConflict(dbFor(adjacent), block), null);
});

test("uses local date even when check-in and checkout cross UTC date boundaries", async () => {
  const timezone = "America/Los_Angeles";
  const late = stay("late", "2026-12-11T05:00Z", "2026-12-12T03:00Z");
  assert.equal((await findBlockedDateReservationConflict(dbFor(late), { ...block, timezone }))?.id, "late");
  assert.equal(await findBlockedDateReservationConflict(dbFor(late), { ...block, timezone, start: day(11), end: day(12) }), null);
  const east = stay("east", "2026-12-09T13:00Z", "2026-12-10T13:00Z");
  assert.equal((await findBlockedDateReservationConflict(dbFor(east), { ...block, timezone: "Pacific/Auckland" }))?.id, "east");
});

test("ignores cancelled stays and stays at another property", async () => {
  const cancelled = stay("cancelled", "2026-12-10T20:00Z", "2026-12-11T16:00Z", "CANCELLED");
  const other = stay("other", "2026-12-10T20:00Z", "2026-12-11T16:00Z", "ACTIVE", "other-property");
  assert.equal(await findBlockedDateReservationConflict(dbFor(cancelled, other), block), null);
});

test("preserves previous behavior for exact timestamp intervals", async () => {
  assert.equal((await findBlockedDateReservationConflict(dbFor(departing), { ...block, dateOnly: false }))?.id, "departure");
});
