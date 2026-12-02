import assert from "node:assert/strict";
import test from "node:test";
import { isParadorLab, paradorSelection } from "./direct-booking-parador-lab.js";
import { confirmedRoomStays } from "./direct-booking-room-stays.js";

test("only the configured lab checkout can produce room stays", () => {
  const previous = { ...process.env };
  try {
    process.env.NODE_ENV = "test";
    process.env.STRIPE_SECRET_KEY = "sk_test_synthetic";
    process.env.MULTIROOM_LAB_PROPERTY_ID = "parador";
    const inventory = {categoryId:"db-double",capacity:2};
    assert.ok(isParadorLab("parador"));
    const party = [{ adults: 1, children: 0 }, { adults: 1, children: 1 }];
    assert.deepEqual(paradorSelection(inventory, 2, 3, party, 2)?.map(line => line.occupants), [1, 2]);
    assert.equal(paradorSelection(inventory, 2, 3, party, 3), null);
    assert.equal(paradorSelection(inventory, 1, 3, party), null);
    assert.equal(paradorSelection(inventory, 2, 2, [{adults: 0, children: 0}, {adults: 2, children: 0}]), null);
    const lines = paradorSelection(inventory, 2, 3);
    assert.deepEqual(lines?.map(line => line.occupants), [2, 1]);
    assert.equal(confirmedRoomStays({ id: "quote", roomSelection: lines }, "paid", 3).length, 2);
    for (const guests of [1, 5]) assert.equal(paradorSelection(inventory, 2, guests), null);
    assert.equal(paradorSelection(null, 2, 3), null);
    assert.deepEqual(paradorSelection(null, undefined, undefined), []);
    process.env.NODE_ENV = "production";
    assert.equal(isParadorLab("parador"), false);
  } finally {
    for (const key of ["NODE_ENV", "STRIPE_SECRET_KEY", "MULTIROOM_LAB_PROPERTY_ID"]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});
