import assert from "node:assert/strict";
import test from "node:test";
import {
  HotelGuestRegisterError, HOTEL_GUEST_REGISTER_LIMITS, exportHotelGuestRegisterCsv,
  planHotelGuestRegisterRevision, resolveHotelGuestRegisterApplicability,
  type HotelGuestRegisterScope, type HotelGuestRegisterSnapshot, type ResolvedHotelGuestRegisterStay,
} from "./hotel-guest-register.policy.js";

const scope: HotelGuestRegisterScope = { organizationId: "org-one", hotelId: "hotel-one", reservationId: "stay-one" };
function stay(overrides: Partial<ResolvedHotelGuestRegisterStay> = {}): ResolvedHotelGuestRegisterStay {
  return { organizationId: scope.organizationId, reservationId: scope.reservationId, hotelBinding: { ...scope },
    jurisdictionCode: "US-PR",
    arrival: { localDate: "2026-11-30", basis: "SCHEDULED" },
    departure: { localDate: "2026-12-02", basis: "SCHEDULED" }, timezone: "America/Puerto_Rico", occupantCount: 2, ...overrides };
}
const guests = () => [{ fullName: "José Rivera", residentialAddress: "Calle Sol 123, San Juan, PR 00901" },
  { fullName: "Ana Rivera", residentialAddress: "Calle Sol 123, San Juan, PR 00901" }];
function command(overrides: Record<string, unknown> = {}) {
  return { requestId: "request-one", expectedVersion: 0, guests: guests(), ...overrides };
}
type Input = Parameters<typeof planHotelGuestRegisterRevision>[0];
function input(overrides: Partial<Input> = {}): Input {
  return { scope: { ...scope }, stay: stay(), command: command(), history: [],
    actor: { kind: "GUEST", reference: "guest-session-one" }, recordedAt: "2026-11-30T16:00:00.000Z", ...overrides };
}
function planned(overrides: Partial<Input> = {}) {
  const result = planHotelGuestRegisterRevision(input(overrides));
  if (result.outcome === "NOT_APPLICABLE") throw new Error("Expected a bound register plan");
  return result;
}
function fails(code: string, work: () => unknown) {
  assert.throws(work, error => error instanceof HotelGuestRegisterError && error.code === code);
}
function correction(first = planned(), overrides: Partial<Input> = {}) {
  return planned({ history: first.history, recordedAt: "2026-11-30T17:00:00.000Z",
    command: command({ requestId: "request-two", expectedVersion: 1, correctionReason: "Corrected residential address",
      guests: [{ ...guests()[0]!, residentialAddress: "Calle Luna 12, Ponce, PR" }, guests()[1]!] }), ...overrides });
}

test("unbound stay is not applicable even within the hotel owner's organization", () => {
  assert.deepEqual(resolveHotelGuestRegisterApplicability(scope, stay({ hotelBinding: null })), { outcome: "NOT_APPLICABLE" });
  assert.deepEqual(planHotelGuestRegisterRevision(input({ stay: stay({ hotelBinding: null }), command: { irrelevant: true } })), { outcome: "NOT_APPLICABLE" });
});

test("PR template requires an explicit resolved jurisdiction", () => {
  for (const jurisdictionCode of [null, "US-FL", "US", "ES-M"]) {
    assert.deepEqual(planHotelGuestRegisterRevision(input({ stay: stay({ jurisdictionCode }) })), { outcome: "NOT_APPLICABLE" });
  }
  const missing = stay();
  delete (missing as { jurisdictionCode?: string | null }).jurisdictionCode;
  assert.deepEqual(planHotelGuestRegisterRevision(input({ stay: missing })), { outcome: "NOT_APPLICABLE" });
  for (const jurisdictionCode of ["Puerto Rico", "us-pr", " US-PR "]) {
    fails("REGISTER_JURISDICTION_INVALID", () => planned({ stay: stay({ jurisdictionCode }) }));
  }
});

for (const [label, invalid] of [
  ["different hotel in same organization", stay({ hotelBinding: { ...scope, hotelId: "hotel-two" } })],
  ["different organization in binding", stay({ hotelBinding: { ...scope, organizationId: "org-two" } })],
  ["different reservation in binding", stay({ hotelBinding: { ...scope, reservationId: "stay-two" } })],
  ["different resolved organization", stay({ organizationId: "org-two" })],
  ["different resolved reservation", stay({ reservationId: "stay-two" })],
] as const) {
  test(`rejects ${label}`, () => fails("REGISTER_SCOPE_MISMATCH", () => planned({ stay: invalid })));
}

test("captures Unicode names and multiline residential addresses for every occupant", () => {
  const result = planned({ command: command({ guests: [
    { fullName: "Jose\u0301 李", residentialAddress: "123 Calle Sol\r\nApartamento 2, San Juan" },
    { fullName: "فاطمة", residentialAddress: "東京都千代田区 1-2-3" },
  ] }) });
  assert.equal(result.snapshot.guests[0]?.fullName, "José 李");
  assert.equal(result.snapshot.guests[0]?.residentialAddress, "123 Calle Sol\nApartamento 2, San Juan");
  assert.equal(result.snapshot.guests.length, result.snapshot.stay.occupantCount);
  assert.equal(result.snapshot.retention.taxClassification, "UNKNOWN");
});

test("requires exact occupant coverage and valid resolved count", () => {
  fails("REGISTER_GUEST_COUNT_MISMATCH", () => planned({ command: command({ guests: guests().slice(0, 1) }) }));
  for (const occupantCount of [0, 1.5, HOTEL_GUEST_REGISTER_LIMITS.guests + 1]) {
    fails("REGISTER_OCCUPANT_COUNT_INVALID", () => planned({ stay: stay({ occupantCount }) }));
  }
  fails("REGISTER_INPUT_INVALID", () => planned({ command: command({ guests: Array(2) }) }));
});

test("rejects blank or excessive addresses and missing guest names", () => {
  for (const residentialAddress of [" \n ", "a".repeat(HOTEL_GUEST_REGISTER_LIMITS.address + 1), null]) {
    fails("REGISTER_INPUT_INVALID", () => planned({ command: command({ guests: [{ ...guests()[0]!, residentialAddress }, guests()[1]] }) }));
  }
  fails("REGISTER_INPUT_INVALID", () => planned({ command: command({ guests: [{ residentialAddress: "Calle 1" }, guests()[1]] }) }));
  fails("REGISTER_INPUT_INVALID", () => planned({ command: command({ guests: [{ ...guests()[0]!, fullName: "x".repeat(201) }, guests()[1]] }) }));
});

test("does not accept identity files, passport numbers, DOB or injected scope fields", () => {
  for (const field of ["passportNumber", "idDocument", "selfie", "dateOfBirth", "fileId", "identityStatus"]) {
    fails("REGISTER_INPUT_INVALID", () => planned({ command: command({ guests: [{ ...guests()[0]!, [field]: "unwanted" }, guests()[1]] }) }));
    fails("REGISTER_INPUT_INVALID", () => planned({ command: command({ [field]: "unwanted" }) }));
  }
  fails("REGISTER_INPUT_INVALID", () => planned({ command: command({ hotelId: "another-hotel" }) }));
});

for (const date of ["11/30/2026", "2026-2-01", "2026-02-29", "1900-02-29", "2026-04-31", "2026-13-01", "2026-01-00", "0000-01-01"]) {
  test(`rejects ambiguous or impossible date ${date}`, () => {
    fails("REGISTER_DATE_INVALID", () => planned({ stay: stay({ arrival: { localDate: date, basis: "SCHEDULED" } }) }));
  });
}

test("uses local calendar dates and supplied timezone without UTC date conversion", () => {
  const result = planned({ stay: stay({ arrival: { localDate: "2024-02-28", basis: "CONFIRMED" },
    departure: { localDate: "2024-02-29", basis: "CONFIRMED" }, timezone: "Pacific/Kiritimati" }) });
  assert.equal(result.snapshot.stay.departure.localDate, "2024-02-29");
  assert.equal(result.snapshot.stay.timezone, "Pacific/Kiritimati");
  assert.equal(result.snapshot.retention.registerFloorDate, "2025-03-01");
  assert.equal(result.snapshot.retention.floorAnchor, "CONFIRMED_DEPARTURE_DESIGN_CHOICE");
  assert.equal(result.snapshot.retention.automaticDeletionAllowed, false);
});

test("rejects date order, invalid timezone and noncanonical capture timestamps", () => {
  fails("REGISTER_DATE_ORDER_INVALID", () => planned({ stay: stay({ departure: { localDate: "2026-11-29", basis: "SCHEDULED" } }) }));
  fails("REGISTER_TIMEZONE_INVALID", () => planned({ stay: stay({ timezone: "Not/A_Timezone" }) }));
  for (const recordedAt of ["2026-02-30T16:00:00.000Z", "2026-11-30 16:00:00", "2026-11-30T12:00:00.000-04:00"]) {
    fails("REGISTER_TIMESTAMP_INVALID", () => planned({ recordedAt }));
  }
});

test("permits a same-day hotel stay without inventing a minimum overnight duration", () => {
  const saved = planned({ stay: stay({ departure: { localDate: "2026-11-30", basis: "CONFIRMED" } }) }).snapshot;
  assert.equal(saved.stay.arrival.localDate, saved.stay.departure.localDate);
});

test("copies and deeply freezes snapshots instead of retaining mutable input references", () => {
  const original = input(), guestRows = guests();
  original.command = command({ guests: guestRows });
  const result = planned(original), before = JSON.stringify(result.snapshot);
  guestRows[0]!.fullName = "Changed later";
  (original.stay.arrival as { localDate: string }).localDate = "2026-12-01";
  (original.scope as { hotelId: string }).hotelId = "another-hotel";
  assert.equal(JSON.stringify(result.snapshot), before);
  assert.ok(Object.isFrozen(result.history));
  assert.ok(Object.isFrozen(result.snapshot));
  assert.ok(Object.isFrozen(result.snapshot.guests[0]));
  assert.ok(Object.isFrozen(result.snapshot.stay.arrival));
});

test("canonical request fingerprint tolerates object key order and normalized Unicode", () => {
  const first = planned();
  const second = planned({ command: { guests: guests().map(({ fullName, residentialAddress }) => ({ residentialAddress, fullName: fullName.normalize("NFD") })),
    expectedVersion: 0, requestId: "request-one" }, history: first.history, recordedAt: "2026-11-30T17:00:00.000Z" });
  assert.equal(second.outcome, "REPLAY");
  assert.deepEqual(second.snapshot, first.snapshot);
});

test("old identical request replays its saved revision after later corrections and stay changes", () => {
  const first = planned(), second = correction(first);
  const replay = planned({ history: second.history, stay: stay({ occupantCount: 3,
    departure: { localDate: "2026-12-03", basis: "CONFIRMED" } }), retention: { hold: true },
    recordedAt: "2026-12-03T16:00:00.000Z" });
  assert.equal(replay.outcome, "REPLAY");
  assert.deepEqual(replay.snapshot, first.snapshot);
  assert.deepEqual(replay.history, second.history);
  assert.equal(replay.snapshot.stay.departure.localDate, "2026-12-02");
});

test("same request ID cannot change content, actor or expected version", () => {
  const first = planned();
  for (const overrides of [
    { command: command({ guests: [{ ...guests()[0]!, fullName: "Another person" }, guests()[1]] }) },
    { command: command({ expectedVersion: 1 }) },
    { actor: { kind: "HOTEL_STAFF" as const, reference: "staff-one" } },
  ]) fails("REGISTER_REQUEST_CONFLICT", () => planned({ history: first.history, ...overrides }));
});

test("corrections append linked revisions while preserving originals", () => {
  const first = planned(), original = JSON.stringify(first), second = correction(first);
  assert.equal(second.outcome, "APPEND");
  assert.equal(second.expectedVersion, 1);
  assert.equal(second.snapshot.version, 2);
  assert.equal(second.snapshot.previousFingerprint, first.snapshot.fingerprint);
  assert.deepEqual(second.history[0], first.snapshot);
  assert.equal(JSON.stringify(first), original);
  assert.notEqual(second.snapshot.fingerprint, first.snapshot.fingerprint);
});

test("a competing correction using a stale version is rejected after one plan is applied", () => {
  const first = planned(), second = correction(first);
  fails("REGISTER_VERSION_CONFLICT", () => planned({ history: second.history,
    command: command({ requestId: "request-three", expectedVersion: 1, correctionReason: "Competing edit" }) }));
  fails("REGISTER_CORRECTION_REASON_REQUIRED", () => planned({ history: first.history,
    command: command({ requestId: "request-two", expectedVersion: 1 }) }));
});

test("rejects altered, truncated, reordered and foreign-scope history", () => {
  const first = planned(), second = correction(first);
  const altered = structuredClone(first.history) as HotelGuestRegisterSnapshot[];
  (altered[0]!.guests[0] as { fullName: string }).fullName = "Altered history";
  for (const history of [altered, [second.snapshot], [...second.history].reverse(), Array(1)]) {
    fails("REGISTER_HISTORY_INVALID", () => planned({ history }));
  }
  const otherScope = { ...scope, hotelId: "hotel-two" };
  fails("REGISTER_HISTORY_INVALID", () => planned({ history: first.history, scope: otherScope, stay: stay({ hotelBinding: otherScope }) }));
});

test("correction timestamps cannot move backward", () => {
  fails("REGISTER_TIMESTAMP_ORDER_INVALID", () => correction(planned(), { recordedAt: "2026-11-30T15:00:00.000Z" }));
});

test("scheduled dates, unknown tax status and holds never grant deletion permission", () => {
  for (const retention of [{}, { hold: true }, { taxClassification: "UNKNOWN" as const }, { taxClassification: "NOT_TAX_RELATED" as const }]) {
    const saved = planned({ retention }).snapshot.retention;
    assert.equal(saved.registerFloorDate, null);
    assert.equal(saved.automaticDeletionAllowed, false);
    assert.equal(saved.deletionDecision, "MANUAL_REVIEW_REQUIRED");
    assert.equal(saved.statutoryRegisterMinimumYears, 1);
  }
});

test("corrections inherit holds and fiscal classification, never shorten a prior floor", () => {
  const first = planned({ retention: { hold: true, taxClassification: "TAX_RELATED" },
    stay: stay({ arrival: { localDate: "2026-11-28", basis: "CONFIRMED" }, departure: { localDate: "2026-11-29", basis: "CONFIRMED" } }) });
  const second = correction(first);
  assert.equal(second.snapshot.retention.hold, true);
  assert.equal(second.snapshot.retention.taxClassification, "TAX_RELATED");
  assert.equal(second.snapshot.retention.registerFloorDate, "2027-11-29");
  assert.equal(second.snapshot.retention.automaticDeletionAllowed, false);
  fails("REGISTER_HOLD_RELEASE_NOT_SUPPORTED", () => correction(first, { retention: { hold: false } }));
  fails("REGISTER_RETENTION_DOWNGRADE_NOT_SUPPORTED", () => correction(first, { retention: { taxClassification: "NOT_TAX_RELATED" } }));
});

test("CSV quotes commas, quotes and newlines and neutralizes spreadsheet formulas", () => {
  const saved = planned({ command: command({ guests: [
    { fullName: '=HYPERLINK("https://invalid.example")', residentialAddress: '123 Main, "Unit 2"\nSan Juan' },
    { fullName: "@SUM(1+1)", residentialAddress: "+123 Calle Sol" },
  ] }) }).snapshot;
  const csv = exportHotelGuestRegisterCsv(saved);
  assert.ok(csv.includes('"\'=HYPERLINK(""https://invalid.example"")"'));
  assert.ok(csv.includes('"123 Main, ""Unit 2""\nSan Juan"'));
  assert.ok(csv.includes('"\'@SUM(1+1)"'));
  assert.ok(csv.includes('"\'+123 Calle Sol"'));
  assert.equal(exportHotelGuestRegisterCsv(saved), csv);
});

test("CSV remains safe for control-prefixed legacy cells without changing the saved record", () => {
  const legacy = structuredClone(planned().snapshot);
  (legacy.guests[0] as { fullName: string }).fullName = "\t\u0000=2+2";
  (legacy.guests[1] as { residentialAddress: string }).residentialAddress = "\u200B-1+2";
  const before = JSON.stringify(legacy), csv = exportHotelGuestRegisterCsv(legacy);
  assert.equal(/[\u0000\t]/.test(csv), false);
  assert.ok(csv.includes('"\'  =2+2"'));
  assert.ok(csv.includes('"\'\u200B-1+2"'));
  assert.equal(JSON.stringify(legacy), before);
});

test("CSV exports original captured dates after a corrected revision exists", () => {
  const first = planned(), before = exportHotelGuestRegisterCsv(first.snapshot);
  const second = correction(first, { stay: stay({ departure: { localDate: "2026-12-04", basis: "CONFIRMED" } }) });
  assert.equal(exportHotelGuestRegisterCsv(second.history[0]!), before);
  assert.ok(exportHotelGuestRegisterCsv(second.snapshot).includes('"2026-12-04","CONFIRMED"'));
  assert.ok(before.includes('"2026-12-02","SCHEDULED"'));
});

test("rejects control-character injection in newly captured names and addresses", () => {
  for (const value of ["Name\u0000X", "Name\u001BX", "Name\u202EX", "Name\tX"]) {
    fails("REGISTER_INPUT_INVALID", () => planned({ command: command({ guests: [{ fullName: value, residentialAddress: "Address" }, guests()[1]] }) }));
  }
});
