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
  const rooms = await db.propertyRoom.findMany({include:{category:true},orderBy:{label:"asc"}});
  const first = rooms[0];
  const second = rooms.find(r => r.categoryId === first.categoryId && r.id !== first.id);
  const foreign = rooms.find(r => r.category.propertyId !== first.category.propertyId);
  const lock = await db.lock.create({data:{propertyId:first.category.propertyId,ttlockLockId:101}});
  const assign = (room, lockId, previousLockId = null) => fetch(
    endpoint + "/" + room.category.propertyId + "/rooms/" + room.id + "/lock", {
      method:"PUT", headers:{"Content-Type":"application/json"}, body:JSON.stringify({lockId, previousLockId})
    }).then(r => r.status);
  assert.equal(await assign(first, lock.id), 204);
  assert.equal(await assign(first, lock.id), 204);
  assert.equal(await assign(second, lock.id), 409);
  assert.equal(await assign(foreign, lock.id), 422);
  assert.equal(await assign(first, null, "stale"), 409);
  assert.equal(await assign(first, null, lock.id), 204);
  assert.equal(await assign(second, lock.id), 204);
  await db.lock.update({where:{id:lock.id},data:{isActive:false}});
  assert.equal(await assign(first, lock.id), 422);
  console.log("PASS per-room lock assignment, retries, exclusivity, property isolation, stale edit and inactive lock");
  console.log("PASS whole property, multiple categories, distinct physical rooms, atomic invalid input");
} finally { server.close(); await db.$disconnect(); }
