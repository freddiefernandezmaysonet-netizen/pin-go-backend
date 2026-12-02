import test from "node:test";
import assert from "node:assert/strict";
import { confirmedRoomStays } from "./direct-booking-room-stays.js";

const lines = ["first", "second"].map(lineId => ({ lineId, categoryId: "double", occupants: 2 }));
const snapshot = { id: "pricing", roomSelection: lines };

test("keeps two distinct stays for one category in a paid checkout", () => {
  assert.deepEqual(confirmedRoomStays(snapshot, "paid", 4), lines.map(line => ({ ...line, snapshotId: "pricing" })));
});
test("legacy sessions and whole-property snapshots keep the original flow", () => {
  for (const value of [null, { id: "old", roomSelection: null }]) {
    assert.deepEqual(confirmedRoomStays(value, "paid", 2), []);
  }
});
test("rejects unpaid, duplicate or inconsistent room selections", () => {
  assert.throws(() => confirmedRoomStays(snapshot, "unpaid", 4));
  assert.throws(() => confirmedRoomStays(snapshot, "paid", 3));
  assert.throws(() => confirmedRoomStays({ ...snapshot, roomSelection: [lines[0], lines[0]] }, "paid", 4));
});
