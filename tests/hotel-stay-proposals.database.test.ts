import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Prisma, type PrismaClient } from "@prisma/client";
import { applyHotelInventoryBooking, getHotelInventory } from "../src/hotel-inventory-persistence/repository.js";
import { promoteHotelInventory } from "../src/hotel-inventory-persistence/promotion.js";
import type { HotelInventoryActor } from "../src/hotel-inventory-persistence/model.js";
import type { HotelBookedRoom, HotelBookingCommand } from "../src/hotel-inventory/model.js";
import { applyHotelStayChange, getHotelStayPlan } from "../src/hotel-stay-changes/service.js";
import {
  applyHotelStayProposalCommand, getHotelStayProposalWorkspace, previewHotelStayProposal,
} from "../src/hotel-stay-proposals/service.js";
import type {
  HotelStayProposal, HotelStayProposalCreateCommand, HotelStayProposalQuoteCommand,
  HotelStayProposalApproveCommand, HotelStayProposalOptions,
} from "../src/hotel-stay-proposals/model.js";
import {
  db, ARRIVAL, DEPARTURE, doubleKeys, suiteKeys, admin, owner, outsider, inactive, member,
  otherCustomerId, fixture, promoted, stay, command, evidence, isolatedClient, blockedRace, code, sqlError,
  type Fixture,
} from "./hotel-stay-proposals.support.js";

const NOW = "2030-05-30T16:00:00.000Z";
const beforeArrival = clock(NOW);
function clock(instant: string): HotelStayProposalOptions { return { now: () => new Date(instant) }; }
async function managed(f: Fixture, bookingId: string, options: {
  source?: HotelBookingCommand["source"]; actor?: HotelInventoryActor; rooms?: HotelBookedRoom[];
} = {}) {
  const actor = options.actor ?? owner, source = options.source ?? "DIRECT";
  await applyHotelInventoryBooking(db, source === "OTA" ? admin : actor, f.scope,
    command(f, bookingId, options.rooms ?? [stay(`${bookingId}-stay`)], { source }));
  const initial = await getHotelStayPlan(db, actor, f.scope, bookingId);
  return applyHotelStayChange(db, source === "OTA" ? admin : actor, f.scope,
    { requestId: randomUUID(), bookingId, expectedBookingVersion: initial.booking.version,
      kind: "ASSIGN_ROOM", logicalStayId: `${bookingId}-stay`, roomId: doubleKeys[0]! }, beforeArrival);
}
function create(bookingId: string, version: number): HotelStayProposalCreateCommand {
  return { kind: "CREATE", commandId: randomUUID(), proposalId: randomUUID(), note: "Guest requested two additional nights; review by hotel staff.",
    change: { kind: "EXTEND_STAY", bookingId, expectedBookingVersion: version,
      logicalStayId: `${bookingId}-stay`, departureDate: "2030-06-05" } };
}
function quote(proposal: HotelStayProposal, overrides: Partial<HotelStayProposalQuoteCommand> = {}): HotelStayProposalQuoteCommand {
  return { kind: "QUOTE", commandId: randomUUID(), proposalId: proposal.id, expectedVersion: proposal.version,
    lines: [
      { id: "extra-nights", description: "Two additional nights", kind: "CHARGE", amountMinor: 15000 },
      { id: "hotel-discount", description: "Hotel adjustment", kind: "CREDIT", amountMinor: 2500 },
    ], validForMinutes: 60, terms: "Manual hotel quotation for the requested change only.", ...overrides };
}
function approval(proposal: HotelStayProposal): HotelStayProposalApproveCommand {
  assert.ok(proposal.quote);
  return { kind: "APPROVE", commandId: randomUUID(), proposalId: proposal.id,
    expectedVersion: proposal.version, quoteFingerprint: proposal.quote.fingerprint };
}
async function proposalRows(f: Fixture) {
  const result: Record<string, unknown> = {};
  for (const table of ["HotelStayProposal", "HotelStayProposalCommand"] as const) {
    result[table] = await db.$queryRaw(Prisma.sql`SELECT to_jsonb(r) AS row FROM ${Prisma.raw(`"${table}"`)} r
      WHERE "organizationId" = ${f.scope.organizationId} AND "hotelId" = ${f.scope.hotelId}
      ORDER BY ${table === "HotelStayProposal" ? Prisma.raw('"proposalId"') : Prisma.raw('"commandId"')}`);
  }
  return result;
}
async function operationalSnapshot(f: Fixture) {
  const rows: Record<string, unknown> = {};
  for (const table of ["HotelInventory", "HotelInventoryBooking", "HotelInventoryCommand", "HotelInventoryStayIdentity",
    "HotelInventoryIntent", "HotelStayPlan", "HotelStayChange"] as const) {
    rows[table] = await db.$queryRaw(Prisma.sql`SELECT to_jsonb(r) AS row FROM ${Prisma.raw(`"${table}"`)} r
      WHERE "organizationId" = ${f.scope.organizationId} AND "hotelId" = ${f.scope.hotelId}
      ORDER BY to_jsonb(r)::text`);
  }
  return { inventory: await getHotelInventory(db, admin, f.scope), counts: await evidence(f.scope), rows };
}
async function saved(f: Fixture) { return { operational: await operationalSnapshot(f), proposals: await proposalRows(f) }; }
async function createProposal(f: Fixture, bookingId: string, version: number) {
  const input = create(bookingId, version);
  return applyHotelStayProposalCommand(db, owner, f.scope, input, beforeArrival);
}
async function quoted(f: Fixture, bookingId: string, version: number) {
  const created = await createProposal(f, bookingId, version);
  return applyHotelStayProposalCommand(db, owner, f.scope, quote(created.item.proposal), beforeArrival);
}

test("preview, request, manual quote and hotel approval leave operational inventory and guest domains unchanged", async () => {
  const f = await promoted(), assigned = await managed(f, "proposal-life");
  const input = create("proposal-life", assigned.booking.version), before = await saved(f);
  const preview = await previewHotelStayProposal(db, owner, f.scope, input, beforeArrival);
  assert.deepEqual(preview.scope, f.scope);
  assert.equal(preview.inventoryRevision, assigned.inventoryRevision);
  assert.deepEqual(preview.beforePlan, assigned.plan);
  assert.equal(preview.afterPlan.logicalStays[0]!.segments.at(-1)!.departureDate, "2030-06-05");
  assert.deepEqual(await saved(f), before, "preview must not create a proposal, hold or inventory intent");
  const created = await applyHotelStayProposalCommand(db, owner, f.scope, input, beforeArrival);
  assert.equal(created.outcome, "APPLIED"); assert.equal(created.appliedVersion, 1);
  assert.equal(created.item.proposal.status, "REQUESTED"); assert.equal(created.item.effectiveStatus, "REQUESTED");
  assert.equal(created.item.proposal.quote, null, "a request without pricing is not a free change");
  assert.deepEqual(created.item.proposal.beforePlan, preview.beforePlan);
  assert.deepEqual(created.item.proposal.afterPlan, preview.afterPlan);
  const priced = await applyHotelStayProposalCommand(db, owner, f.scope, quote(created.item.proposal), beforeArrival);
  const price = priced.item.proposal.quote!;
  assert.equal(price.currency, "USD"); assert.equal(price.minorUnit, 2);
  assert.equal(price.amountDifferenceMinor, 12500); assert.equal(price.settlement, "PAYMENT_DUE");
  assert.equal(priced.item.proposal.status, "QUOTED"); assert.equal(priced.item.proposal.version, 2);
  const approved = await applyHotelStayProposalCommand(db, owner, f.scope, approval(priced.item.proposal), beforeArrival);
  assert.equal(approved.item.proposal.status, "APPROVED"); assert.equal(approved.item.proposal.version, 3);
  assert.deepEqual(approved.item.proposal.quote, price);
  assert.deepEqual(await operationalSnapshot(f), before.operational,
    "hotel approval neither applies the plan nor creates payment, guest acceptance or access evidence");
  const final = await saved(f);
  await assert.rejects(applyHotelStayProposalCommand(db, owner, f.scope, quote(approved.item.proposal), beforeArrival), code("HOTEL_STAY_PROPOSAL_STATE_CONFLICT"));
  assert.deepEqual(await saved(f), final);
  const fresh = await isolatedClient(`proposal-reconnect-${randomUUID()}`);
  try {
    const view = await getHotelStayProposalWorkspace(fresh, owner, f.scope, {}, beforeArrival);
    assert.deepEqual(view.proposals[0]!.proposal, approved.item.proposal);
    assert.deepEqual(view.bookings[0]!.plan, assigned.plan);
  } finally { await fresh.$disconnect(); }
});

test("USD quotes preserve integer cents, explicit no-charge reasons and credits without implying a refund", async () => {
  const f = await promoted(), assigned = await managed(f, "price-signs"), before = await operationalSnapshot(f);
  const zero = await createProposal(f, "price-signs", assigned.booking.version);
  const zeroInput = quote(zero.item.proposal, { lines: [
    { id: "charge", description: "Additional night", kind: "CHARGE", amountMinor: 12501 },
    { id: "waiver", description: "Courtesy waiver", kind: "CREDIT", amountMinor: 12501 },
  ] });
  const unpriced = await saved(f);
  await assert.rejects(applyHotelStayProposalCommand(db, owner, f.scope, zeroInput, beforeArrival), code("HOTEL_STAY_PROPOSAL_NO_CHARGE_REASON_REQUIRED"));
  assert.deepEqual(await saved(f), unpriced);
  const free = await applyHotelStayProposalCommand(db, owner, f.scope,
    { ...zeroInput, noChargeReason: "Hotel manager authorized a courtesy change." }, beforeArrival);
  assert.equal(free.item.proposal.quote!.amountDifferenceMinor, 0);
  assert.equal(free.item.proposal.quote!.settlement, "NO_CHARGE");
  assert.equal(free.item.proposal.quote!.noChargeReason, "Hotel manager authorized a courtesy change.");
  const moveInput: HotelStayProposalCreateCommand = { ...create("price-signs", assigned.booking.version),
    change: { kind: "MOVE_ROOM", bookingId: "price-signs", expectedBookingVersion: assigned.booking.version,
      logicalStayId: "price-signs-stay", effectiveDate: "2030-06-02", roomId: doubleKeys[1]!, ratePlanId: "double-flexible" } };
  const creditRequest = await applyHotelStayProposalCommand(db, owner, f.scope, moveInput, beforeArrival);
  const credit = await applyHotelStayProposalCommand(db, owner, f.scope, quote(creditRequest.item.proposal, {
    lines: [{ id: "credit", description: "Hotel-approved credit", kind: "CREDIT", amountMinor: 2501 }],
  }), beforeArrival);
  assert.equal(credit.item.proposal.quote!.amountDifferenceMinor, -2501);
  assert.equal(credit.item.proposal.quote!.settlement, "CREDIT_DUE");
  assert.equal(credit.item.proposal.quote!.currency, "USD");
  assert.deepEqual(credit.item.proposal.beforePlan, assigned.plan);
  assert.deepEqual(credit.item.proposal.afterPlan.logicalStays[0]!.segments.map(segment => ({
    arrival: segment.arrivalDate, departure: segment.departureDate, roomId: segment.roomId, ratePlanId: segment.ratePlanId,
  })), [
    { arrival: ARRIVAL, departure: "2030-06-02", roomId: doubleKeys[0], ratePlanId: "double-flexible" },
    { arrival: "2030-06-02", departure: DEPARTURE, roomId: doubleKeys[1], ratePlanId: "double-flexible" },
  ]);
  await assert.rejects(applyHotelStayProposalCommand(db, owner, f.scope,
    { ...moveInput, change: { ...moveInput.change, effectiveDate: ARRIVAL } }, beforeArrival), code("HOTEL_STAY_PROPOSAL_CONFLICT"));
  const fresh = await isolatedClient(`proposal-move-credit-${randomUUID()}`);
  try {
    const workspace = await getHotelStayProposalWorkspace(fresh, owner, f.scope, {}, beforeArrival);
    const restored = workspace.proposals.find(item => item.proposal.id === credit.item.proposal.id);
    assert.ok(restored);
    assert.deepEqual(restored.proposal, credit.item.proposal, "reconnect verifies the complete move and quote history");
    const { requestId: _requestId, ...persistedChange } = restored.proposal.change;
    assert.deepEqual(persistedChange, moveInput.change);
    assert.equal(restored.proposal.quote!.fingerprint, credit.item.proposal.quote!.fingerprint);
    assert.deepEqual(workspace.bookings.find(view => view.booking.id === assigned.booking.id)!.plan, assigned.plan);
  } finally { await fresh.$disconnect(); }
  assert.deepEqual(await operationalSnapshot(f), before);
});

test("quote validation rejects fractional amounts, overflow and a caller-supplied currency atomically", async () => {
  const f = await promoted(), assigned = await managed(f, "invalid-prices");
  const created = await createProposal(f, "invalid-prices", assigned.booking.version), before = await saved(f);
  const invalid: Array<{ input: unknown; error: string }> = [
    { input: quote(created.item.proposal, { lines: [{ id: "fraction", description: "Invalid fraction", kind: "CHARGE", amountMinor: 1.5 }] }), error: "HOTEL_STAY_PROPOSAL_INPUT_INVALID" },
    { input: quote(created.item.proposal, { lines: [
      { id: "large-one", description: "Large charge", kind: "CHARGE", amountMinor: Number.MAX_SAFE_INTEGER },
      { id: "large-two", description: "Second charge", kind: "CHARGE", amountMinor: 1 },
    ] }), error: "HOTEL_STAY_PROPOSAL_AMOUNT_OVERFLOW" },
    { input: { ...quote(created.item.proposal), currency: "USD" }, error: "HOTEL_STAY_PROPOSAL_INPUT_INVALID" },
  ];
  for (const item of invalid) {
    await assert.rejects(applyHotelStayProposalCommand(db, owner, f.scope, item.input, beforeArrival), code(item.error));
    assert.deepEqual(await saved(f), before);
  }
  const euro = await fixture();
  await promoteHotelInventory(db, admin, euro.setup.id, { ...euro.input, currency: "EUR" });
  const euroStay = await managed(euro, "euro-price"), euroProposal = await createProposal(euro, "euro-price", euroStay.booking.version);
  const euroBefore = await saved(euro);
  await assert.rejects(applyHotelStayProposalCommand(db, owner, euro.scope, quote(euroProposal.item.proposal), beforeArrival), code("PRICE_CURRENCY_UNSUPPORTED"));
  assert.deepEqual(await saved(euro), euroBefore);
});

test("requote replaces the fingerprint and old approval cannot approve the new price", async () => {
  const f = await promoted(), assigned = await managed(f, "requote"), initial = await quoted(f, "requote", assigned.booking.version);
  const oldFingerprint = initial.item.proposal.quote!.fingerprint;
  const revised = await applyHotelStayProposalCommand(db, owner, f.scope, quote(initial.item.proposal, {
    lines: [{ id: "new-price", description: "Revised hotel price", kind: "CHARGE", amountMinor: 18999 }],
  }), beforeArrival);
  assert.notEqual(revised.item.proposal.quote!.fingerprint, oldFingerprint);
  assert.equal(revised.item.proposal.version, 3);
  const before = await saved(f);
  await assert.rejects(applyHotelStayProposalCommand(db, owner, f.scope,
    { ...approval(revised.item.proposal), quoteFingerprint: oldFingerprint }, beforeArrival), code("HOTEL_STAY_PROPOSAL_QUOTE_CONFLICT"));
  assert.deepEqual(await saved(f), before);
  const approved = await applyHotelStayProposalCommand(db, owner, f.scope, approval(revised.item.proposal), beforeArrival);
  assert.equal(approved.item.proposal.status, "APPROVED");
  assert.equal(approved.item.proposal.quote!.amountDifferenceMinor, 18999);
});

test("quote expiration blocks approval and replay cannot extend its lifetime; withdrawal remains possible", async () => {
  const f = await promoted(), assigned = await managed(f, "expiry"), created = await createProposal(f, "expiry", assigned.booking.version);
  const input = quote(created.item.proposal), priced = await applyHotelStayProposalCommand(db, owner, f.scope, input, beforeArrival);
  const expiresAt = priced.item.proposal.quote!.expiresAt;
  assert.equal(expiresAt, "2030-05-30T17:00:00.000Z");
  const expiredClock = clock(expiresAt), before = await saved(f);
  await assert.rejects(applyHotelStayProposalCommand(db, owner, f.scope, approval(priced.item.proposal), expiredClock), code("HOTEL_STAY_PROPOSAL_QUOTE_EXPIRED"));
  const replay = await applyHotelStayProposalCommand(db, owner, f.scope, input, expiredClock);
  assert.equal(replay.outcome, "REPLAYED"); assert.equal(replay.appliedVersion, priced.appliedVersion);
  assert.equal(replay.item.effectiveStatus, "EXPIRED");
  assert.equal(replay.item.proposal.quote!.expiresAt, expiresAt);
  assert.deepEqual(await saved(f), before);
  const withdrawn = await applyHotelStayProposalCommand(db, owner, f.scope,
    { kind: "WITHDRAW", commandId: randomUUID(), proposalId: priced.item.proposal.id, expectedVersion: priced.item.proposal.version,
      reason: "Expired quote no longer offered." }, expiredClock);
  assert.equal(withdrawn.item.proposal.status, "WITHDRAWN");
  assert.equal(withdrawn.item.proposal.withdrawalReason, "Expired quote no longer offered.");
});

test("changed booking version fences quote and approval, but staff may withdraw the stale proposal", async () => {
  const f = await promoted(), assigned = await managed(f, "stale"), priced = await quoted(f, "stale", assigned.booking.version);
  await applyHotelStayChange(db, owner, f.scope, { requestId: randomUUID(), kind: "EXTEND_STAY", bookingId: assigned.booking.id,
    expectedBookingVersion: assigned.booking.version, logicalStayId: "stale-stay", departureDate: "2030-06-06" }, beforeArrival);
  const before = await saved(f);
  await assert.rejects(applyHotelStayProposalCommand(db, owner, f.scope, quote(priced.item.proposal), beforeArrival), code("HOTEL_STAY_PROPOSAL_BOOKING_STALE"));
  await assert.rejects(applyHotelStayProposalCommand(db, owner, f.scope, approval(priced.item.proposal), beforeArrival), code("HOTEL_STAY_PROPOSAL_BOOKING_STALE"));
  const workspace = await getHotelStayProposalWorkspace(db, owner, f.scope, {}, beforeArrival);
  assert.equal(workspace.proposals[0]!.effectiveStatus, "STALE");
  assert.deepEqual(await saved(f), before);
  const withdrawn = await applyHotelStayProposalCommand(db, owner, f.scope,
    { kind: "WITHDRAW", commandId: randomUUID(), proposalId: priced.item.proposal.id,
      expectedVersion: priced.item.proposal.version, reason: "The stay has changed." }, beforeArrival);
  assert.equal(withdrawn.item.proposal.status, "WITHDRAWN");
  assert.deepEqual(await operationalSnapshot(f), before.operational);
});

test("quote and approval recheck both current category capacity and physical continuity without holding rooms", async () => {
  for (const physical of [false, true]) {
    const f = await promoted({ doubles: 2, suites: 1 }), id = physical ? "physical-proposal" : "capacity-proposal";
    const assigned = await managed(f, id), pending = await createProposal(f, id, assigned.booking.version), priced = await quoted(f, id, assigned.booking.version);
    const rooms = [stay("future-one-stay", { arrivalDate: DEPARTURE, departureDate: "2030-06-05" })];
    await applyHotelInventoryBooking(db, owner, f.scope, command(f, "future-one", rooms));
    if (physical) {
      await applyHotelStayChange(db, owner, f.scope, { requestId: randomUUID(), kind: "ASSIGN_ROOM", bookingId: "future-one",
        expectedBookingVersion: 1, logicalStayId: "future-one-stay", roomId: doubleKeys[0]! }, beforeArrival);
    } else {
      await applyHotelInventoryBooking(db, owner, f.scope, command(f, "future-two",
        [stay("future-two-stay", { arrivalDate: DEPARTURE, departureDate: "2030-06-05" })]));
    }
    const before = await saved(f), expected = physical ? "HOTEL_ROOM_UNAVAILABLE" : "HOTEL_INVENTORY_EXHAUSTED";
    await assert.rejects(applyHotelStayProposalCommand(db, owner, f.scope, quote(pending.item.proposal), beforeArrival), code(expected));
    await assert.rejects(applyHotelStayProposalCommand(db, owner, f.scope, approval(priced.item.proposal), beforeArrival), code(expected));
    assert.deepEqual(await saved(f), before);
  }
});

test("active authority, full tenant scope, managed assignment and direct source are mandatory", async () => {
  const f = await promoted(), assigned = await managed(f, "authority"), input = create("authority", assigned.booking.version), before = await saved(f);
  for (const actor of [outsider, inactive, member, { ...owner, role: "PLATFORM_ADMIN" }, { ...owner, orgId: otherCustomerId }]) {
    await assert.rejects(getHotelStayProposalWorkspace(db, actor, f.scope, {}, beforeArrival), code("HOTEL_INVENTORY_FORBIDDEN"));
    await assert.rejects(previewHotelStayProposal(db, actor, f.scope, input, beforeArrival), code("HOTEL_INVENTORY_FORBIDDEN"));
    await assert.rejects(applyHotelStayProposalCommand(db, actor, f.scope, input, beforeArrival), code("HOTEL_INVENTORY_FORBIDDEN"));
  }
  await assert.rejects(getHotelStayProposalWorkspace(db, admin, { ...f.scope, organizationId: otherCustomerId }, {}, beforeArrival), code("HOTEL_NOT_FOUND"));
  await db.dashboardUser.update({ where: { id: owner.id }, data: { isActive: false } });
  try { await assert.rejects(applyHotelStayProposalCommand(db, owner, f.scope, input, beforeArrival), code("HOTEL_INVENTORY_FORBIDDEN")); }
  finally { await db.dashboardUser.update({ where: { id: owner.id }, data: { isActive: true } }); }
  assert.deepEqual(await saved(f), before);
  const unassigned = await promoted();
  await applyHotelInventoryBooking(db, owner, unassigned.scope, command(unassigned, "unassigned"));
  await assert.rejects(applyHotelStayProposalCommand(db, owner, unassigned.scope, create("unassigned", 1), beforeArrival), code("HOTEL_STAY_PROPOSAL_MANAGED_REQUIRED"));
  const ota = await promoted(), otaStay = await managed(ota, "ota", { source: "OTA" });
  await assert.rejects(applyHotelStayProposalCommand(db, admin, ota.scope, create("ota", otaStay.booking.version), beforeArrival), code("HOTEL_STAY_PROPOSAL_DIRECT_REQUIRED"));
  const foreign = await promoted({ organizationId: otherCustomerId });
  const foreignStay = await managed(foreign, "authority", { actor: outsider });
  assert.equal(foreignStay.booking.version, assigned.booking.version);
  await applyHotelStayProposalCommand(db, owner, f.scope, input, beforeArrival);
  const other = await applyHotelStayProposalCommand(db, outsider, foreign.scope, input, beforeArrival);
  assert.deepEqual(other.scope, foreign.scope);
  assert.deepEqual(other.item.proposal.scope, foreign.scope);
  assert.equal((await getHotelStayProposalWorkspace(db, owner, f.scope, {}, beforeArrival)).proposals.length, 1);
});

test("command identity includes actor, physical destination and quote price; replay returns current state", async () => {
  const f = await promoted(), assigned = await managed(f, "identity"), input = create("identity", assigned.booking.version);
  const created = await applyHotelStayProposalCommand(db, owner, f.scope, input, beforeArrival);
  const quoteInput = quote(created.item.proposal), priced = await applyHotelStayProposalCommand(db, owner, f.scope, quoteInput, beforeArrival);
  const before = await saved(f);
  await assert.rejects(applyHotelStayProposalCommand(db, owner, f.scope,
    { ...input, change: { ...input.change, roomId: doubleKeys[1] } }, beforeArrival), code("HOTEL_STAY_PROPOSAL_CONFLICT"));
  await assert.rejects(applyHotelStayProposalCommand(db, admin, f.scope, input, beforeArrival), code("HOTEL_STAY_PROPOSAL_CONFLICT"));
  await assert.rejects(applyHotelStayProposalCommand(db, owner, f.scope,
    { ...quoteInput, lines: [{ id: "altered", description: "Other amount", kind: "CHARGE", amountMinor: 1 }] }, beforeArrival), code("HOTEL_STAY_PROPOSAL_CONFLICT"));
  assert.deepEqual(await saved(f), before);
  const withdrawn = await applyHotelStayProposalCommand(db, owner, f.scope,
    { kind: "WITHDRAW", commandId: randomUUID(), proposalId: priced.item.proposal.id,
      expectedVersion: priced.item.proposal.version, reason: "Request withdrawn by hotel." }, beforeArrival);
  const afterWithdrawal = await saved(f);
  const replay = await applyHotelStayProposalCommand(db, owner, f.scope, input, clock("2030-07-01T16:00:00.000Z"));
  assert.equal(replay.outcome, "REPLAYED"); assert.equal(replay.appliedVersion, created.appliedVersion);
  assert.deepEqual(replay.item.proposal, withdrawn.item.proposal);
  assert.deepEqual(await saved(f), afterWithdrawal);
});

test("two independent PostgreSQL clients converge on one request while input changes during their lock wait", async t => {
  const f = await promoted(), assigned = await managed(f, "concurrent-create"), input = create("concurrent-create", assigned.booking.version);
  const mutable = { ...input, change: { ...input.change } }, actor = { ...owner }, scope = { ...f.scope };
  const before = await operationalSnapshot(f);
  const results = await blockedRace(t, f, "inventory",
    client => applyHotelStayProposalCommand(client, actor, scope, mutable, beforeArrival),
    client => applyHotelStayProposalCommand(client, owner, f.scope, input, beforeArrival),
    () => { mutable.note = "MUTATED AFTER CAPTURE"; mutable.change.roomId = doubleKeys[1]!; actor.orgId = otherCustomerId; scope.hotelId = "other-hotel"; });
  const values = results.map(result => {
    assert.equal(result.status, "fulfilled");
    assert.ok(result.status === "fulfilled");
    return result.value as Awaited<ReturnType<typeof applyHotelStayProposalCommand>>;
  });
  assert.deepEqual(values.map(value => value.outcome).sort(), ["APPLIED", "REPLAYED"]);
  assert.deepEqual(values[0]!.item.proposal, values[1]!.item.proposal);
  assert.equal(values[0]!.item.proposal.note, input.note);
  assert.equal(values[0]!.item.proposal.afterPlan.logicalStays[0]!.segments.at(-1)!.roomId, doubleKeys[0]);
  const rows = await proposalRows(f);
  assert.equal((rows.HotelStayProposal as unknown[]).length, 1);
  assert.equal((rows.HotelStayProposalCommand as unknown[]).length, 1);
  assert.deepEqual(await operationalSnapshot(f), before);
});

test("two independent PostgreSQL clients cannot both requote and approve the same proposal version", async t => {
  const f = await promoted(), assigned = await managed(f, "concurrent-quote"), priced = await quoted(f, "concurrent-quote", assigned.booking.version);
  const replacement = quote(priced.item.proposal, { lines: [{ id: "replacement", description: "Replacement price", kind: "CHARGE", amountMinor: 20000 }] });
  const approve = approval(priced.item.proposal), before = await operationalSnapshot(f);
  const results = await blockedRace(t, f, "inventory",
    client => applyHotelStayProposalCommand(client, owner, f.scope, replacement, beforeArrival),
    client => applyHotelStayProposalCommand(client, owner, f.scope, approve, beforeArrival));
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  const rejected = results.find(result => result.status === "rejected");
  assert.ok(rejected && rejected.status === "rejected" && code("HOTEL_STAY_PROPOSAL_VERSION_CONFLICT")(rejected.reason));
  const view = await getHotelStayProposalWorkspace(db, owner, f.scope, {}, beforeArrival);
  assert.equal(view.proposals[0]!.proposal.version, 3);
  assert.equal((await proposalRows(f)).HotelStayProposalCommand instanceof Array, true);
  assert.equal(((await proposalRows(f)).HotelStayProposalCommand as unknown[]).length, 3);
  assert.deepEqual(await operationalSnapshot(f), before);
});

for (const table of ["HotelStayProposal", "HotelStayProposalCommand"] as const) {
  test(`${table} failure rolls back request or quote and preserves its retry identity`, async () => {
    const f = await promoted(), assigned = await managed(f, "proposal-rollback"), input = create("proposal-rollback", assigned.booking.version);
    const failing = await isolatedClient(`proposal-failure-${randomUUID()}`);
    try {
      await db.$executeRawUnsafe(`CREATE FUNCTION hotel_proposal_test_fail_write() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW."hotelId" = current_setting('pingo_proposal_test.fail_hotel', true) THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'SYNTHETIC_PROPOSAL_FAILURE';
          END IF;
          RETURN NEW;
        END $$`);
      await db.$executeRawUnsafe(`CREATE TRIGGER hotel_proposal_test_fail_write BEFORE INSERT OR UPDATE ON "${table}"
        FOR EACH ROW EXECUTE FUNCTION hotel_proposal_test_fail_write()`);
      await failing.$queryRaw`SELECT set_config('pingo_proposal_test.fail_hotel', ${f.scope.hotelId}, false)`;
      const beforeCreate = await saved(f);
      await assert.rejects(applyHotelStayProposalCommand(failing, owner, f.scope, input, beforeArrival), sqlError("P0001"));
      assert.deepEqual(await saved(f), beforeCreate);
      await failing.$queryRaw`SELECT set_config('pingo_proposal_test.fail_hotel', '', false)`;
      const created = await applyHotelStayProposalCommand(failing, owner, f.scope, input, beforeArrival);
      const quoteInput = quote(created.item.proposal), beforeQuote = await saved(f);
      await failing.$queryRaw`SELECT set_config('pingo_proposal_test.fail_hotel', ${f.scope.hotelId}, false)`;
      await assert.rejects(applyHotelStayProposalCommand(failing, owner, f.scope, quoteInput, beforeArrival), sqlError("P0001"));
      assert.deepEqual(await saved(f), beforeQuote);
      await failing.$queryRaw`SELECT set_config('pingo_proposal_test.fail_hotel', '', false)`;
      const priced = await applyHotelStayProposalCommand(failing, owner, f.scope, quoteInput, beforeArrival);
      assert.equal(priced.outcome, "APPLIED"); assert.equal(priced.appliedVersion, 2);
      assert.equal(((await proposalRows(f)).HotelStayProposalCommand as unknown[]).length, 2);
      assert.deepEqual(await operationalSnapshot(f), beforeCreate.operational);
    } finally {
      await failing.$disconnect();
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS hotel_proposal_test_fail_write ON "${table}"`);
      await db.$executeRawUnsafe("DROP FUNCTION IF EXISTS hotel_proposal_test_fail_write()");
    }
  });
}

test("a projection and latest journal changed together cannot rewrite the original proposal history", async () => {
  const f = await promoted(), assigned = await managed(f, "proposal-corrupt"), priced = await quoted(f, "proposal-corrupt", assigned.booking.version);
  const proposal = priced.item.proposal;
  const [original] = await db.$queryRaw<Array<{ snapshot: unknown }>>`SELECT "snapshot" FROM "HotelStayProposalCommand"
    WHERE "organizationId" = ${f.scope.organizationId} AND "hotelId" = ${f.scope.hotelId}
      AND "proposalId" = ${proposal.id} AND "appliedVersion" = ${proposal.version}`;
  assert.ok(original);
  const before = await saved(f);
  try {
    await db.$transaction(async tx => {
      await tx.$executeRaw`UPDATE "HotelStayProposal" SET "snapshot" = jsonb_set("snapshot", '{note}', ${JSON.stringify("FORGED ORIGINAL REQUEST NOTE")}::jsonb)
        WHERE "organizationId" = ${f.scope.organizationId} AND "hotelId" = ${f.scope.hotelId} AND "proposalId" = ${proposal.id}`;
      await tx.$executeRaw`UPDATE "HotelStayProposalCommand" SET "snapshot" = jsonb_set("snapshot", '{note}', ${JSON.stringify("FORGED ORIGINAL REQUEST NOTE")}::jsonb)
        WHERE "organizationId" = ${f.scope.organizationId} AND "hotelId" = ${f.scope.hotelId}
          AND "proposalId" = ${proposal.id} AND "appliedVersion" = ${proposal.version}`;
    });
    await assert.rejects(getHotelStayProposalWorkspace(db, owner, f.scope, {}, beforeArrival), code("HOTEL_STAY_PROPOSAL_CORRUPT"));
    await assert.rejects(applyHotelStayProposalCommand(db, owner, f.scope, approval(proposal), beforeArrival), code("HOTEL_STAY_PROPOSAL_CORRUPT"));
    assert.deepEqual(await operationalSnapshot(f), before.operational);
  } finally {
    await db.$transaction(async tx => {
      await tx.$executeRaw`UPDATE "HotelStayProposal" SET "snapshot" = ${JSON.stringify(proposal)}::jsonb
        WHERE "organizationId" = ${f.scope.organizationId} AND "hotelId" = ${f.scope.hotelId} AND "proposalId" = ${proposal.id}`;
      await tx.$executeRaw`UPDATE "HotelStayProposalCommand" SET "snapshot" = ${JSON.stringify(original.snapshot)}::jsonb
        WHERE "organizationId" = ${f.scope.organizationId} AND "hotelId" = ${f.scope.hotelId}
          AND "proposalId" = ${proposal.id} AND "appliedVersion" = ${proposal.version}`;
    });
  }
  assert.deepEqual(await saved(f), before);
  assert.deepEqual((await getHotelStayProposalWorkspace(db, owner, f.scope, {}, beforeArrival)).proposals[0]!.proposal, proposal);
});

test("workspace distinguishes an existing unpromoted hotel and paginates bookings and proposals within its scope", async () => {
  const prepared = await fixture(), empty = await getHotelStayProposalWorkspace(db, owner, prepared.scope, {}, beforeArrival);
  assert.equal(empty.kind, "HOTEL_STAY_PROPOSALS"); assert.equal(empty.readiness, "NOT_PROMOTED");
  assert.deepEqual(empty.scope, prepared.scope); assert.equal(empty.configuration, null);
  assert.deepEqual(empty.bookings, []); assert.deepEqual(empty.proposals, []);
  const f = await promoted(), assigned = await managed(f, "page-booking");
  for (let index = 0; index < 26; index++) {
    const arrival = new Date(Date.UTC(2031, 0, index + 1)).toISOString().slice(0, 10);
    const departure = new Date(Date.UTC(2031, 0, index + 2)).toISOString().slice(0, 10);
    const id = `page-${String(index).padStart(2, "0")}`;
    await applyHotelInventoryBooking(db, owner, f.scope, command(f, id, [stay(`${id}-stay`, { arrivalDate: arrival, departureDate: departure })]));
    await createProposal(f, "page-booking", assigned.booking.version);
  }
  const first = await getHotelStayProposalWorkspace(db, owner, f.scope, {}, beforeArrival);
  assert.equal(first.readiness, "READY"); assert.deepEqual(first.scope, f.scope);
  assert.equal(first.bookings.length, 25); assert.equal(first.proposals.length, 25);
  assert.ok(first.nextBookingCursor); assert.ok(first.nextProposalCursor);
  const second = await getHotelStayProposalWorkspace(db, owner, f.scope,
    { bookingCursor: first.nextBookingCursor, proposalCursor: first.nextProposalCursor }, beforeArrival);
  assert.equal(second.bookings.length, 2); assert.equal(second.proposals.length, 1);
  assert.equal(second.nextBookingCursor, null); assert.equal(second.nextProposalCursor, null);
  assert.equal(new Set([...first.bookings, ...second.bookings].map(view => view.booking.id)).size, 27);
  assert.equal(new Set([...first.proposals, ...second.proposals].map(view => view.proposal.id)).size, 26);
  for (const view of [...first.bookings, ...second.bookings]) assert.deepEqual(view.booking.scope, f.scope);
  for (const view of [...first.proposals, ...second.proposals]) assert.deepEqual(view.proposal.scope, f.scope);
  await assert.rejects(getHotelStayProposalWorkspace(db, owner, f.scope, { limit: "100" }, beforeArrival), code("HOTEL_STAY_PROPOSAL_QUERY_INVALID"));
  const other = await promoted({ organizationId: otherCustomerId });
  const otherView = await getHotelStayProposalWorkspace(db, outsider, other.scope, {}, beforeArrival);
  assert.deepEqual(otherView.bookings, []); assert.deepEqual(otherView.proposals, []);
});
