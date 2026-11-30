import assert from "node:assert/strict";
import test from "node:test";
import {
  HotelSetupError, hotelSetupValidationIssues, parseHotelSetupCreate, parseHotelSetupUpdate,
} from "./hotel-setup.policy.js";

const REQUEST = "11111111-1111-4111-8111-111111111111";
const CATEGORY = "22222222-2222-4222-8222-222222222222";
const ROOM = "33333333-3333-4333-8333-333333333333";
const OTHER = "44444444-4444-4444-8444-444444444444";
const valid = () => ({
  clientRequestId: REQUEST, organization: { name: "Hotel Example" },
  profile: { name: "Hotel Example", address1: "1 Main Street", city: "San Juan", country: "Puerto Rico",
    timezone: "America/Puerto_Rico", checkInTime: "15:00", checkOutTime: "11:00", ownerName: "Example Owner", ownerEmail: "owner@example.com" },
  categories: [{ key: CATEGORY, name: "Double", capacity: 2 }],
  rooms: [{ key: ROOM, label: "101", categoryKey: CATEGORY, floor: "1" }],
});
function rejected(work: () => unknown, code = "HOTEL_SETUP_INPUT_INVALID") {
  assert.throws(work, error => error instanceof HotelSetupError && error.code === code);
}

test("draft input normalizes room identity, contact and optional blanks without operational fields", () => {
  const input = valid();
  input.rooms[0]!.label = "  Ｓｕｉｔｅ   １０１  ";
  input.profile.ownerEmail = " OWNER@EXAMPLE.COM ";
  const parsed = parseHotelSetupCreate({ ...input, profile: { ...input.profile, postalCode: " ", region: "" } });
  assert.equal(parsed.rooms[0]!.label, "Suite 101");
  assert.equal(parsed.profile.ownerEmail, "owner@example.com");
  assert.equal(parsed.profile.region, null);
  assert.equal(parsed.profile.postalCode, null);
  assert.deepEqual(hotelSetupValidationIssues(parsed), []);
});

test("incomplete profiles persist as planning data but cannot qualify for connections", () => {
  const parsed = parseHotelSetupCreate({ ...valid(), profile: { name: "New hotel" }, categories: [], rooms: [] });
  const fields = new Set(hotelSetupValidationIssues(parsed).map(issue => issue.field));
  for (const field of ["profile.timezone", "profile.ownerEmail", "categories", "rooms"]) assert(fields.has(field));
});

test("every declared category needs a physical room for submission, while drafts allow it", () => {
  const input = valid();
  input.categories.push({ key: OTHER, name: "Family", capacity: 4 });
  const parsed = parseHotelSetupCreate(input);
  assert(hotelSetupValidationIssues(parsed).some(issue => issue.field === "categories[1]" && issue.code === "ROOMS_REQUIRED"));
});

test("room/category uniqueness ignores case, repeated spaces and compatibility characters", () => {
  const input = valid();
  input.rooms[0]!.label = "Suite 101";
  input.rooms.push({ ...input.rooms[0]!, key: OTHER, label: " ｓｕｉｔｅ   １０１ " });
  rejected(() => parseHotelSetupCreate(input));
  const categories = valid();
  categories.categories.push({ key: OTHER, name: " DOUBLE ", capacity: 2 });
  rejected(() => parseHotelSetupCreate(categories));
});

test("removing a referenced category cannot produce an orphan room or cross-draft reference", () => {
  const input = valid();
  input.rooms[0]!.categoryKey = OTHER;
  rejected(() => parseHotelSetupCreate(input));
  rejected(() => parseHotelSetupCreate({ ...valid(), categories: [] }));
});

test("new and existing organization are mutually exclusive, and association cannot change on update", () => {
  rejected(() => parseHotelSetupCreate({ ...valid(), organization: { id: "org", name: "Other" } }));
  const { profile, categories, rooms } = valid();
  for (const extra of [{ organization: { id: "other" } }, { organizationId: "other" }, { status: "ACTIVE" }, { version: 0 }]) {
    rejected(() => parseHotelSetupUpdate({ version: 1, profile, categories, rooms, ...extra }));
  }
});

test("strict contract excludes account credentials, provider IDs and live state", () => {
  for (const extra of [{ ownerPassword: "not-accepted" }, { active: true }, { propertyId: "property" }]) {
    rejected(() => parseHotelSetupCreate({ ...valid(), ...extra }));
  }
  rejected(() => parseHotelSetupCreate({ ...valid(), rooms: [{ ...valid().rooms[0], lockId: "lock" }] }));
});

test("timezone accepts IANA aliases and rejects numeric offsets on every Intl version", () => {
  for (const timezone of ["+04:00", "-0400", "+01", "Unknown/Place"]) {
    rejected(() => parseHotelSetupCreate({ ...valid(), profile: { ...valid().profile, timezone } }));
  }
  for (const timezone of ["UTC", "Etc/GMT+4", "America/Puerto_Rico", "Europe/Madrid"]) {
    assert.equal(parseHotelSetupCreate({ ...valid(), profile: { ...valid().profile, timezone } }).profile.timezone, timezone);
  }
});

test("bounded cardinality, capacities, schedule and UUIDs reject invalid operational structure", () => {
  for (const capacity of [0, 51, 1.5, "2"]) rejected(() => parseHotelSetupCreate({ ...valid(), categories: [{ ...valid().categories[0], capacity }] }));
  rejected(() => parseHotelSetupCreate({ ...valid(), rooms: Array.from({ length: 501 }, () => valid().rooms[0]) }));
  rejected(() => parseHotelSetupCreate({ ...valid(), categories: Array.from({ length: 101 }, () => valid().categories[0]) }));
  rejected(() => parseHotelSetupCreate({ ...valid(), clientRequestId: "not-a-request-id" }));
  rejected(() => parseHotelSetupCreate({ ...valid(), profile: { ...valid().profile, checkInTime: "24:00" } }));
});
