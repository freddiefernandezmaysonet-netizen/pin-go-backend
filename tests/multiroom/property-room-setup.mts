import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";
import { PrismaClient } from "@prisma/client";
import { buildPropertiesRouter } from "../../src/routes/properties.route.ts";

const url = new URL(process.env.DATABASE_URL ?? "");
assert.equal(process.env.NODE_ENV, "test");
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/pingo_hotel_room_access_lab_test");
const db = new PrismaClient();
const org = await db.organization.create({ data: { name: "Synthetic host" } });
process.env.CI = "true";
const app = express();
app.use(express.json(), (req, res, next) => {
  Object.assign(req, { user: { id: "fixture", orgId: org.id, role: "ORG_ADMIN" } });
  next();
}, buildPropertiesRouter(db));
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
try {
  const endpoint = `http://127.0.0.1:${server.address().port}/api/properties`;
  const create = roomCategories => fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Synthetic", timezone: "America/Puerto_Rico", checkInTime: "16:00", roomCategories }) });
  const doubles = { name: "Doble", maxOccupants: 2, rooms: ["101","102"] };
  const suite = { baseType: "DOUBLE", name: "Doble superior", maxOccupants: 2, rooms: ["201"] };
  assert.equal((await create([doubles, { ...suite, rooms: ["101"] }])).status, 400);
  assert.equal((await create([])).status, 400);
  assert.equal(await db.property.count({ where: { organizationId: org.id } }), 0);
  for (const selection of [undefined, [doubles], [{...doubles, baseType:"DOUBLE"}, suite]]) {
    const response = await create(selection);
    assert.equal(response.status, 201);
    const { property, item } = await response.json();
    assert.ok(property.id);
    assert.equal(item.id, property.id);
    const categories = await db.propertyRoomCategory.findMany({ where: { propertyId: property.id },
      orderBy: { name: "asc" }, include: { rooms: { orderBy: { label: "asc" } } } });
    assert.deepEqual(categories.map(c => ({...c.baseType && {baseType:c.baseType}, name:c.name, maxOccupants:c.maxOccupants, rooms:c.rooms.map(r=>r.label)})), selection ?? []);
  }
  console.log("PASS whole property, multiple categories, distinct physical rooms, atomic invalid input");
} finally { server.close(); await db.$disconnect(); }
