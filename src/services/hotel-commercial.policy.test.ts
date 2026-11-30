import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import {
  HotelCommercialError, calculateHotelCommercialTotals, hotelCommercialFingerprint,
  hotelCommercialOfferSnapshot, hotelCommercialPublicationIssues, parseHotelCommercialAcceptance,
  parseHotelCommercialCreate, parseHotelCommercialOffer, parseHotelCommercialUpdate,
  type HotelCommercialOfferInput,
} from "./hotel-commercial.policy.js";

const base = (): HotelCommercialOfferInput => ({
  currency: "USD", interval: "MONTH", pricingModel: "FIXED", fixedAmountMinor: 12000,
  baseAmountMinor: 0, roomUnitAmountMinor: 0, roomAllowance: 10, recurringDiscountMinor: 1000,
  services: ["Hotel dashboard", "NFC card integration"], oneTimeCharges: [{ label: "Configuration", amountMinor: 25000 }],
  termsText: "Monthly fee. Service starts after payment and a separate operational review.",
  validFrom: null, expiresAt: null, taxMode: "NONE", taxBehavior: "EXCLUSIVE",
});
const invalid = (fn: () => unknown) => assert.throws(fn, (error: unknown) => error instanceof HotelCommercialError && error.status === 400);

test("commercial totals use exact minor units and the selected period without multiplying yearly prices", () => {
  const fixed = parseHotelCommercialOffer(base());
  assert.deepEqual(calculateHotelCommercialTotals(fixed), { recurringSubtotalMinor: 12000, recurringAmountMinor: 11000, oneTimeTotalMinor: 25000, initialSubtotalMinor: 36000 });
  const rooms = parseHotelCommercialOffer({ ...base(), pricingModel: "BASE_PLUS_ROOMS", fixedAmountMinor: 0, baseAmountMinor: 5000, roomUnitAmountMinor: 900, roomAllowance: 17, interval: "YEAR" });
  assert.equal(rooms.recurringSubtotalMinor, 20300);
  assert.equal(rooms.recurringAmountMinor, 19300);
  assert.equal(rooms.initialSubtotalMinor, 44300);
});

test("money validation rejects floats, negatives, coercion, discounts beyond price and arithmetic overflow", () => {
  for (const amount of [-1, 12.5, NaN, Infinity, "12000", null, 100000000]) invalid(() => parseHotelCommercialOffer({ ...base(), fixedAmountMinor: amount }));
  invalid(() => parseHotelCommercialOffer({ ...base(), recurringDiscountMinor: 12001 }));
  invalid(() => parseHotelCommercialOffer({ ...base(), pricingModel: "BASE_PLUS_ROOMS", fixedAmountMinor: 0, roomUnitAmountMinor: 99999999, roomAllowance: 500 }));
  invalid(() => parseHotelCommercialOffer({ ...base(), fixedAmountMinor: 99999999, recurringDiscountMinor: 0 }));
  invalid(() => parseHotelCommercialOffer({ ...base(), baseAmountMinor: 1000 }));
  invalid(() => parseHotelCommercialOffer({ ...base(), pricingModel: "BASE_PLUS_ROOMS" }));
});

test("draft permits incomplete preparation; publication requires explicit tax, terms, rooms and services", () => {
  const draft = parseHotelCommercialOffer({ ...base(), fixedAmountMinor: 0, recurringDiscountMinor: 0, roomAllowance: 0, services: [], termsText: "", oneTimeCharges: [], taxMode: "UNCONFIRMED" });
  const issues = hotelCommercialPublicationIssues(draft, new Date("2026-11-30T12:00:00Z"), false);
  assert.deepEqual(issues.map(issue => issue.field).sort(), ["offer.recurringAmountMinor", "offer.roomAllowance", "offer.services", "offer.taxMode", "offer.termsText"]);
  for (const taxBehavior of ["INCLUSIVE", "EXCLUSIVE"] as const) {
    assert.equal(hotelCommercialPublicationIssues(parseHotelCommercialOffer({ ...base(), taxBehavior }), new Date(), false).length, 0);
  }
  const automatic = parseHotelCommercialOffer({ ...base(), taxMode: "AUTOMATIC" });
  assert.equal(hotelCommercialPublicationIssues(automatic, new Date(), false)[0]?.code, "TAX_NOT_CONFIGURED");
  assert.equal(hotelCommercialPublicationIssues(automatic, new Date(), true).length, 0);
});

test("dates are timezone aware real calendar dates and validFrom is only earliest availability", () => {
  for (const date of ["2026-12-01", "2026-02-31T00:00:00Z", "2026-13-01T00:00:00Z", "2026-11-30T24:00:00Z", "not-a-date"]) invalid(() => parseHotelCommercialOffer({ ...base(), validFrom: date }));
  const future = parseHotelCommercialOffer({ ...base(), validFrom: "2026-12-01T09:00:00-04:00", expiresAt: "2026-12-10T13:00:00Z" });
  assert.equal(future.validFrom, "2026-12-01T13:00:00.000Z");
  assert.equal(hotelCommercialPublicationIssues(future, new Date("2026-11-30T00:00:00Z"), false).length, 0);
  assert.equal(hotelCommercialPublicationIssues(future, new Date("2026-12-10T13:00:00Z"), false)[0]?.code, "EXPIRED");
  invalid(() => parseHotelCommercialOffer({ ...base(), validFrom: "2026-12-10T13:00:00Z", expiresAt: "2026-12-01T13:00:00Z" }));
});

test("strict commands reject tenant, totals, Stripe identifiers and unbounded data from the browser", () => {
  for (const patch of [{ organizationId: "other" }, { recurringAmountMinor: 1 }, { stripePriceId: "price_attacker" }, { snapshotHash: "a".repeat(64) }]) invalid(() => parseHotelCommercialOffer({ ...base(), ...patch }));
  invalid(() => parseHotelCommercialCreate({ requestId: randomUUID(), offer: base(), organizationId: "other" }));
  invalid(() => parseHotelCommercialUpdate({ requestId: randomUUID(), version: "1", offer: base() }));
  invalid(() => parseHotelCommercialOffer({ ...base(), services: Array.from({ length: 31 }, (_, i) => `service ${i}`) }));
  invalid(() => parseHotelCommercialOffer({ ...base(), services: ["support", "SUPPORT"] }));
  invalid(() => parseHotelCommercialOffer({ ...base(), termsText: "x".repeat(12001) }));
});

test("published fingerprint binds tenant, revision, terms, tax and all negotiated amounts", () => {
  const input = parseHotelCommercialOffer(base());
  const identity = { organizationId: "org", hotelSetupId: "hotel", offerId: "offer", revision: 1 };
  const hash = hotelCommercialFingerprint(hotelCommercialOfferSnapshot(input, identity));
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(hash, hotelCommercialFingerprint(hotelCommercialOfferSnapshot(parseHotelCommercialOffer({ ...base() }), identity)));
  for (const changed of [
    hotelCommercialOfferSnapshot(input, { ...identity, organizationId: "other" }),
    hotelCommercialOfferSnapshot(input, { ...identity, revision: 2 }),
    hotelCommercialOfferSnapshot({ ...input, taxBehavior: "INCLUSIVE" }, identity),
    hotelCommercialOfferSnapshot({ ...input, termsText: "Different terms" }, identity),
  ]) assert.notEqual(hash, hotelCommercialFingerprint(changed));
});

test("owner acceptance binds an exact offer/version/hash and cannot carry a new price", () => {
  const input = { requestId: randomUUID(), offerId: "offer-1", version: 2, snapshotHash: "a".repeat(64), accepted: true };
  assert.deepEqual(parseHotelCommercialAcceptance(input), input);
  for (const patch of [{ accepted: false }, { version: 0 }, { snapshotHash: "bad" }, { amountMinor: 1 }, { stripeCustomerId: "cus_attacker" }]) invalid(() => parseHotelCommercialAcceptance({ ...input, ...patch }));
});
