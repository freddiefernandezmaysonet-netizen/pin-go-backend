import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import {
  acceptHotelCommercialOffer, createHotelCommercialOffer, getAdminHotelCommercial, getOwnerHotelCommercial,
  publishHotelCommercialOffer, updateHotelCommercialOffer, withdrawHotelCommercialOffer,
} from "../src/services/hotel-commercial.service.js";
import { HotelCommercialError, parseHotelCommercialOffer, type HotelCommercialOfferDto, type HotelCommercialOfferInput } from "../src/services/hotel-commercial.policy.js";

const databaseUrl = process.env.HOTEL_COMMERCIAL_TEST_DATABASE_URL;
const input = (): HotelCommercialOfferInput => ({ currency: "USD", interval: "MONTH", pricingModel: "BASE_PLUS_ROOMS",
  fixedAmountMinor: 0, baseAmountMinor: 5000, roomUnitAmountMinor: 1000, roomAllowance: 12, recurringDiscountMinor: 2000,
  services: ["Hotel dashboard", "Card dispenser integration"], oneTimeCharges: [{ label: "Installation", amountMinor: 30000 }],
  termsText: "Synthetic monthly terms. Operation remains subject to separate technical readiness.",
  validFrom: null, expiresAt: null, taxMode: "NONE", taxBehavior: "EXCLUSIVE" });
const expectedError = (status: number, code?: string) => (error: unknown) => error instanceof HotelCommercialError && error.status === status && (!code || error.code === code);
const databaseError = (code: string) => (error: unknown) => Boolean(error && typeof error === "object" && "code" in error && error.code === code);

test("hotel commercial preparation: real PostgreSQL tenant isolation, immutable agreement and concurrency", { skip: !databaseUrl, timeout: 60_000 }, async t => {
  // Explicitly selected synthetic localhost DB only; never use production DATABASE_URL.
  const url = new URL(databaseUrl!);
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol));
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
  assert.equal(url.pathname, "/pingo_hotel_setup_test");
  const db = new PrismaClient({ datasources: { db: { url: databaseUrl! } } });
  const marker = `hotel-commercial-test-${randomUUID()}`;
  const organizations: string[] = [];
  const options = { now: () => new Date("2026-11-30T12:00:00Z"), billingEnabled: true, automaticTaxReady: false, portalConfigured: false };
  t.after(async () => {
    try {
      const setups = await db.hotelSetup.findMany({ where: { organizationId: { in: organizations } }, select: { id: true } });
      const hotelIds = setups.map(row => row.id);
      await db.hotelCheckoutAttempt.deleteMany({ where: { hotelSetupId: { in: hotelIds } } });
      await db.hotelCommercialCommand.deleteMany({ where: { hotelSetupId: { in: hotelIds } } });
      await db.hotelBillingContract.deleteMany({ where: { hotelSetupId: { in: hotelIds } } });
      await db.hotelCommercialOffer.deleteMany({ where: { hotelSetupId: { in: hotelIds } } });
      await db.hotelBillingCustomerProvisioning.deleteMany({ where: { organizationId: { in: organizations } } });
      await db.hotelSetup.deleteMany({ where: { id: { in: hotelIds } } });
      await db.subscription.deleteMany({ where: { organizationId: { in: organizations } } });
      await db.dashboardUser.deleteMany({ where: { organizationId: { in: organizations } } });
      await db.organization.deleteMany({ where: { id: { in: organizations } } });
    } finally { await db.$disconnect(); }
  });
  const makeOrg = async (suffix: string) => { const row = await db.organization.create({ data: { name: `${marker}-${suffix}` } }); organizations.push(row.id); return row; };
  const platform = await makeOrg("platform"), customer = await makeOrg("customer"), other = await makeOrg("other");
  const admin = await db.dashboardUser.create({ data: { organizationId: platform.id, email: `${marker}-admin@example.invalid`, passwordHash: "synthetic-hash", role: "PLATFORM_ADMIN" } });
  const owner = await db.dashboardUser.create({ data: { organizationId: customer.id, email: `${marker}-owner@example.invalid`, passwordHash: "synthetic-hash", role: "ORG_ADMIN" } });
  const otherOwner = await db.dashboardUser.create({ data: { organizationId: other.id, email: `${marker}-other@example.invalid`, passwordHash: "synthetic-hash", role: "ORG_ADMIN" } });
  const actor = { id: admin.id, role: admin.role }, ownerActor = { id: owner.id, orgId: customer.id, role: owner.role };
  const makeHotel = (suffix: string) => db.hotelSetup.create({ data: {
    organizationId: customer.id, name: `${marker}-${suffix}`, clientRequestId: randomUUID(), requestFingerprint: "a".repeat(64),
    status: "PENDING_CONNECTIONS", createdByUserId: admin.id, updatedByUserId: admin.id,
  } });
  const hotel = await makeHotel("hotel"), futureHotel = await makeHotel("future"), raceHotel = await makeHotel("race");
  await db.organization.update({ where: { id: customer.id }, data: { stripeCustomerId: "cus_synthetic_existing_" + randomUUID() } });
  const legacy = await db.subscription.create({ data: {
    organizationId: customer.id, stripeSubscriptionId: "sub_synthetic_existing_" + randomUUID(), stripeCustomerId: "cus_synthetic_legacy_" + randomUUID(),
    status: "ACTIVE", entitledLocks: 27, entitledSmartProperties: 8, stripeSubscriptionItemId: "si_legacy_lock", stripeSmartSubscriptionItemId: "si_legacy_smart",
    currentPeriodStart: new Date("2026-11-01T00:00:00Z"), currentPeriodEnd: new Date("2026-12-01T00:00:00Z"),
  } });
  const baselineOrganization = await db.organization.findUniqueOrThrow({ where: { id: customer.id } });
  const originalHotel = await db.hotelSetup.findUniqueOrThrow({ where: { id: hotel.id } });
  const untouched = async () => {
    assert.deepEqual(await db.subscription.findUniqueOrThrow({ where: { id: legacy.id } }), legacy);
    assert.deepEqual(await db.organization.findUniqueOrThrow({ where: { id: customer.id } }), baselineOrganization);
    assert.equal(await db.property.count({ where: { organizationId: customer.id } }), 0);
    assert.equal(await db.organizationInvitation.count({ where: { organizationId: customer.id } }), 0);
    assert.equal(await db.hotelBillingCustomerProvisioning.count({ where: { organizationId: customer.id } }), 0);
  };
  let draft!: HotelCommercialOfferDto, published!: HotelCommercialOfferDto, accepted!: HotelCommercialOfferDto;

  await t.test("fresh authorization and tenant scoping run before reading commercial data", async () => {
    await assert.rejects(getOwnerHotelCommercial(db, { id: otherOwner.id, orgId: other.id, role: otherOwner.role }, hotel.id), expectedError(404));
    await assert.rejects(getOwnerHotelCommercial(db, { ...ownerActor, orgId: other.id }, hotel.id), expectedError(403));
    await db.dashboardUser.update({ where: { id: owner.id }, data: { isActive: false } });
    await assert.rejects(getOwnerHotelCommercial(db, ownerActor, hotel.id), expectedError(403));
    await db.dashboardUser.update({ where: { id: owner.id }, data: { isActive: true } });
    await assert.rejects(createHotelCommercialOffer(db, { id: owner.id, role: "PLATFORM_ADMIN" }, hotel.id, { requestId: randomUUID(), offer: input() }), (error: unknown) => Boolean(error && typeof error === "object" && "status" in error && error.status === 403));
  });

  const createRequest = { requestId: randomUUID(), offer: input() };
  await t.test("concurrent request retries create exactly one draft, revision and command", async () => {
    const responses = await Promise.all([createHotelCommercialOffer(db, actor, hotel.id, createRequest, options), createHotelCommercialOffer(db, actor, hotel.id, createRequest, options)]);
    assert.deepEqual(responses.map(row => row.replayed).sort(), [false, true]);
    draft = responses[0]!.commercial.draftOffer!;
    assert.equal(draft.id, responses[1]!.commercial.draftOffer!.id);
    assert.equal(draft.recurringAmountMinor, 15000); assert.equal(draft.initialSubtotalMinor, 45000);
    assert.equal(await db.hotelCommercialOffer.count({ where: { hotelSetupId: hotel.id } }), 1);
    assert.equal(await db.hotelCommercialCommand.count({ where: { hotelSetupId: hotel.id } }), 1);
    await assert.rejects(createHotelCommercialOffer(db, actor, hotel.id, { ...createRequest, offer: { ...input(), termsText: "Different terms" } }, options), expectedError(409, "HOTEL_COMMERCIAL_REQUEST_CONFLICT"));
    await assert.rejects(createHotelCommercialOffer(db, actor, hotel.id, { requestId: randomUUID(), offer: input() }, options), expectedError(409, "HOTEL_COMMERCIAL_DRAFT_EXISTS"));
    const ownerView = await getOwnerHotelCommercial(db, ownerActor, hotel.id, options);
    assert.equal(ownerView.draftOffer, undefined); assert.equal(ownerView.currentOffer, null); assert.equal(ownerView.history, undefined);
  });

  await t.test("different writes with the same expected draft version cannot overwrite each other", async () => {
    const responses = await Promise.allSettled([1500, 1700].map(discount => updateHotelCommercialOffer(db, actor, hotel.id, draft.id, {
      requestId: randomUUID(), version: draft.version, offer: { ...input(), recurringDiscountMinor: discount },
    }, options)));
    assert.equal(responses.filter(row => row.status === "fulfilled").length, 1);
    const failed = responses.find(row => row.status === "rejected") as PromiseRejectedResult;
    assert(expectedError(409, "HOTEL_COMMERCIAL_VERSION_CONFLICT")(failed.reason));
    draft = (await getAdminHotelCommercial(db, actor, hotel.id, options)).draftOffer!;
    assert.equal(draft.version, 2);
    assert.equal((await db.hotelSetup.findUniqueOrThrow({ where: { id: hotel.id } })).version, originalHotel.version);
  });

  await t.test("publication freezes snapshot and idempotent retry does not publish twice", async () => {
    const command = { requestId: randomUUID(), version: draft.version };
    const first = await publishHotelCommercialOffer(db, actor, hotel.id, draft.id, command, options);
    const retry = await publishHotelCommercialOffer(db, actor, hotel.id, draft.id, command, options);
    assert.equal(first.replayed, false); assert.equal(retry.replayed, true);
    published = first.commercial.currentOffer!;
    assert.match(published.snapshotHash!, /^[a-f0-9]{64}$/);
    await assert.rejects(updateHotelCommercialOffer(db, actor, hotel.id, published.id, { requestId: randomUUID(), version: published.version, offer: input() }, options), expectedError(409, "HOTEL_COMMERCIAL_IMMUTABLE"));
    await assert.rejects(db.hotelCommercialOffer.update({ where: { id: published.id }, data: { termsText: "Undisclosed replacement terms" } }));
    assert.equal((await db.hotelCommercialOffer.findUniqueOrThrow({ where: { id: published.id } })).termsText, published.termsText);
    const ownerView = await getOwnerHotelCommercial(db, ownerActor, hotel.id, options);
    assert.equal(ownerView.capabilities.canAccept, true); assert.equal(ownerView.capabilities.canCheckout, false);
  });

  await t.test("acceptance binds exact published version/hash and creates one isolated contract on retry", async () => {
    const command = { requestId: randomUUID(), offerId: published.id, version: published.version, snapshotHash: published.snapshotHash!, accepted: true };
    await assert.rejects(acceptHotelCommercialOffer(db, ownerActor, hotel.id, { ...command, snapshotHash: "b".repeat(64) }, options), expectedError(409));
    await assert.rejects(acceptHotelCommercialOffer(db, ownerActor, hotel.id, { ...command, version: published.version - 1 }, options), expectedError(409));
    const responses = await Promise.all([acceptHotelCommercialOffer(db, ownerActor, hotel.id, command, options), acceptHotelCommercialOffer(db, ownerActor, hotel.id, command, options)]);
    assert.deepEqual(responses.map(row => row.replayed).sort(), [false, true]);
    accepted = responses[0]!.commercial.acceptedOffer!;
    assert.equal(accepted.version, published.version + 1); assert.equal(accepted.snapshotHash, published.snapshotHash);
    assert.equal(responses[0]!.commercial.currentOffer, null);
    assert.equal(responses[0]!.commercial.capabilities.canCheckout, true);
    assert.equal(await db.hotelBillingContract.count({ where: { hotelSetupId: hotel.id } }), 1);
    const contract = await db.hotelBillingContract.findUniqueOrThrow({ where: { hotelSetupId: hotel.id } });
    assert.equal(contract.stripeCustomerId, null); assert.equal(contract.stripeSubscriptionId, null); assert.equal(contract.status, "AWAITING_PAYMENT");
    await untouched();
  });

  let amendment!: HotelCommercialOfferDto;
  await t.test("accepted terms cannot be withdrawn, replaced or overwritten by a future commercial draft", async () => {
    amendment = (await createHotelCommercialOffer(db, actor, hotel.id, { requestId: randomUUID(), offer: { ...input(), roomAllowance: 20 } }, options)).commercial.draftOffer!;
    await assert.rejects(publishHotelCommercialOffer(db, actor, hotel.id, amendment.id, { requestId: randomUUID(), version: amendment.version }, options), expectedError(409, "HOTEL_COMMERCIAL_AMENDMENT_REQUIRED"));
    await assert.rejects(withdrawHotelCommercialOffer(db, actor, hotel.id, accepted.id, { requestId: randomUUID(), version: accepted.version }, options), expectedError(409, "HOTEL_COMMERCIAL_AMENDMENT_REQUIRED"));
    const contract = await db.hotelBillingContract.findUniqueOrThrow({ where: { hotelSetupId: hotel.id } });
    await assert.rejects(db.hotelBillingContract.update({ where: { id: contract.id }, data: { acceptedOfferId: amendment.id } }));
    await assert.rejects(db.hotelCommercialOffer.update({ where: { id: accepted.id }, data: { acceptedByUserId: admin.id } }));
    await db.hotelSetup.update({ where: { id: hotel.id }, data: { name: "Revised structural hotel name", version: { increment: 1 } } });
    const unchanged = (await getOwnerHotelCommercial(db, ownerActor, hotel.id, options)).acceptedOffer!;
    assert.equal(unchanged.snapshotHash, accepted.snapshotHash); assert.equal(unchanged.roomAllowance, 12);
    assert.equal((await getAdminHotelCommercial(db, actor, hotel.id, options)).capabilities.canPublish, false);
  });

  await t.test("database constraints enforce tenant, exact accepted offer, immutable contract identity and one unresolved Checkout", async () => {
    // futureHotel has no draft yet, so only the composite tenant FK is violated.
    await assert.rejects(db.hotelCommercialOffer.create({ data: { ...parseHotelCommercialOffer(input()), organizationId: other.id, hotelSetupId: futureHotel.id,
      revision: 99, createdByUserId: admin.id, updatedByUserId: admin.id } }), databaseError("P2003"));
    const contract = await db.hotelBillingContract.findUniqueOrThrow({ where: { hotelSetupId: hotel.id } });
    const attempt = () => ({ organizationId: customer.id, hotelSetupId: hotel.id, contractId: contract.id, offerId: accepted.id,
      requestId: randomUUID(), requestFingerprint: "d".repeat(64), idempotencyKey: randomUUID(), requestSnapshot: {}, createdByUserId: owner.id });
    await assert.rejects(db.hotelCheckoutAttempt.create({ data: { ...attempt(), offerId: amendment.id } }), databaseError("P2003"));
    const first = await db.hotelCheckoutAttempt.create({ data: attempt() });
    await assert.rejects(db.hotelCheckoutAttempt.create({ data: attempt() }), databaseError("P2002"));
    await db.hotelCheckoutAttempt.delete({ where: { id: first.id } });
    await db.hotelBillingContract.update({ where: { id: contract.id }, data: { stripeCustomerId: "cus_hotel_synthetic", stripeSubscriptionId: "sub_hotel_synthetic_" + randomUUID(), livemode: false } });
    await assert.rejects(db.hotelBillingContract.update({ where: { id: contract.id }, data: { stripeSubscriptionId: "sub_replacement" } }));
    await assert.rejects(db.hotelBillingContract.update({ where: { id: contract.id }, data: { livemode: true } }));
    const ownerView = await getOwnerHotelCommercial(db, ownerActor, hotel.id, options);
    assert.equal(ownerView.capabilities.canCheckout, false); assert.equal(ownerView.capabilities.blockReason, "SUBSCRIPTION_EXISTS");
  });

  await t.test("validFrom allows advance review and acceptance while blocking early Checkout; no recurring schedule is created", async () => {
    const future = (await createHotelCommercialOffer(db, actor, futureHotel.id, { requestId: randomUUID(), offer: { ...input(), validFrom: "2026-12-10T00:00:00Z", expiresAt: "2026-12-20T00:00:00Z" } }, options)).commercial.draftOffer!;
    const visible = (await publishHotelCommercialOffer(db, actor, futureHotel.id, future.id, { requestId: randomUUID(), version: future.version }, options)).commercial.currentOffer!;
    assert.equal((await getOwnerHotelCommercial(db, ownerActor, futureHotel.id, options)).capabilities.canAccept, true);
    const approved = await acceptHotelCommercialOffer(db, ownerActor, futureHotel.id, { requestId: randomUUID(), offerId: visible.id, version: visible.version, snapshotHash: visible.snapshotHash!, accepted: true }, options);
    assert.equal(approved.commercial.capabilities.canCheckout, false); assert.equal(approved.commercial.capabilities.blockReason, "NOT_YET_AVAILABLE");
    assert.equal(approved.commercial.contract?.status, "AWAITING_PAYMENT");
    const expired = await getOwnerHotelCommercial(db, ownerActor, futureHotel.id, { ...options, now: () => new Date("2026-12-21T00:00:00Z") });
    assert.equal(expired.capabilities.canCheckout, false); assert.equal(expired.capabilities.blockReason, "OFFER_EXPIRED");
    assert.equal(await db.hotelCheckoutAttempt.count({ where: { hotelSetupId: futureHotel.id } }), 0);
  });

  await t.test("publish replacement and owner acceptance race cannot leave two payable contracts", async () => {
    const original = (await createHotelCommercialOffer(db, actor, raceHotel.id, { requestId: randomUUID(), offer: input() }, options)).commercial.draftOffer!;
    const visible = (await publishHotelCommercialOffer(db, actor, raceHotel.id, original.id, { requestId: randomUUID(), version: original.version }, options)).commercial.currentOffer!;
    const replacement = (await createHotelCommercialOffer(db, actor, raceHotel.id, { requestId: randomUUID(), offer: { ...input(), baseAmountMinor: 6000 } }, options)).commercial.draftOffer!;
    const outcomes = await Promise.allSettled([
      publishHotelCommercialOffer(db, actor, raceHotel.id, replacement.id, { requestId: randomUUID(), version: replacement.version }, options),
      acceptHotelCommercialOffer(db, ownerActor, raceHotel.id, { requestId: randomUUID(), offerId: visible.id, version: visible.version, snapshotHash: visible.snapshotHash!, accepted: true }, options),
    ]);
    assert.equal(outcomes.filter(row => row.status === "fulfilled").length, 1);
    const contractCount = await db.hotelBillingContract.count({ where: { hotelSetupId: raceHotel.id } });
    const publishedCount = await db.hotelCommercialOffer.count({ where: { hotelSetupId: raceHotel.id, status: "PUBLISHED" } });
    assert.equal(contractCount + publishedCount, 1);
    assert.equal(await db.hotelCommercialOffer.count({ where: { hotelSetupId: raceHotel.id, status: "ACCEPTED" } }), contractCount);
  });

  await t.test("existing property plan, organization billing and operational structures remain untouched", untouched);
});
