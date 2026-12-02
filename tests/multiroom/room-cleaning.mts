import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";
import { PrismaClient } from "@prisma/client";
import { buildCleanerAccountRouter } from "../../src/routes/cleaner-account.routes.ts";

const url = new URL(process.env.DATABASE_URL ?? "");
assert.equal(process.env.NODE_ENV, "test");
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/pingo_hotel_room_access_lab_test");
const db = new PrismaClient();
const org = await db.organization.create({data:{name:"Synthetic"}});
const property = await db.property.create({data:{name:"Villa de prueba",organizationId:org.id,cleaningStartOffsetMinutes:30}});
const cat = await db.propertyRoomCategory.create({data:{name:"Double",propertyId:property.id,maxOccupants:2}});
const rooms = await Promise.all(["101","102"].map(label => db.propertyRoom.create({data:{label, categoryId:cat.id}})));
const time = (offset: number) => new Date(Date.now()+offset*60000);
const departure = time(-60);
async function reserve(name: string, checkIn: Date, checkOut: Date, labels: typeof rooms) {
  const res = await db.reservation.create({data:{guestName:name,propertyId:property.id,checkIn,checkOut}});
  const snap = await db.directBookingPricingSnapshot.create({data:{propertyId:property.id,checkIn,checkOut,pricing:{}}});
  for (const room of labels) await db.reservationRoomStay.create({data:{roomId:room.id,categoryId:cat.id,snapshotId:snap.id,lineId:room.label,reservationId:res.id,occupants:2}});
  return res;
}
await reserve("Salida",time(-1500),departure,rooms);
const users = await Promise.all(["PRIMARY","BACKUP"].map(async role => {
  const user = await db.dashboardUser.create({data:{organizationId:org.id,role:"CLEANER",email:role+"@example.invalid",passwordHash:"synthetic"}});
  const staff = await db.staffMember.create({data:{organizationId:org.id, dashboardUserId:user.id,fullName:role}});
  await db.propertyStaff.create({data:{propertyId:property.id,staffMemberId:staff.id,role:role as "PRIMARY"|"BACKUP"}});
  return user;
}));
let user = users[0];
const app = express();
app.use(express.json(),buildCleanerAccountRouter(db,(req,res,next) => {
  Object.assign(req,{user:{id:user.id,orgId:org.id,role:user.role}});
  next();
}));
const server = app.listen(0,"127.0.0.1");
await once(server,"listening");
try {
  const api = 'http://127.0.0.1:'+server.address().port+'/api/cleaner/room-cleanings';
  const list = async () => (await (await fetch(api)).json()).items;
  const finish = (task, context = task) => fetch(api+'/'+task.id+'/complete',{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(context)});
  const [first,second] = await list();
  assert.deepEqual([first.label,second.label],["101","102"]);
  user = users[1];
  assert.deepEqual(await list(),[]);
  assert.equal((await finish(first)).status,409);
  user = users[0];
  assert.equal((await finish(first,{...first,roomId:second.roomId})).status,409);
  const completed = await (await finish(first)).json();
  assert.ok(completed.cleanedAt);
  assert.deepEqual(await (await finish(first)).json(),completed);
  assert.deepEqual((await list()).map(t=>[t.label,!!t.cleanedAt]),[["101",true],["102",false]]);
  const incoming = await reserve("Nueva llegada",time(-5),time(1500),[rooms[0]]);
  assert.deepEqual((await list()).map(t=>t.label),["102"]);
  assert.equal((await finish(first)).status,409);
  assert.equal((await finish(second)).status,200);
  await db.reservation.update({where:{id:incoming.id},data:{status:"CANCELLED"}});
  const outgoing = await db.reservation.findFirstOrThrow({where:{guestName:"Salida"}});
  await db.reservation.update({where:{id:outgoing.id},data:{checkOut:time(-40)}});
  assert.ok((await list()).every(t=>!t.cleanedAt));
  assert.equal((await finish(first)).status,409);
  await db.reservation.update({where:{id:outgoing.id},data:{checkOut:time(-10)}});
  assert.deepEqual(await list(),[]);
  assert.equal(await db.accessGrant.count(),0);
  console.log("PASS cleaner HTTP: 101 clean / 102 pending, room-specific arrival, authorized staff, offset, stale checkout, retry and no access grants");
} finally { server.close(); await db.$disconnect(); }
