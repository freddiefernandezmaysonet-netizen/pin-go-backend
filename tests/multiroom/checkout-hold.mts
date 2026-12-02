import { recoverPendingCheckouts, submitHeldCheckout } from "../../src/services/parador-checkout-recovery.ts";
import {holdParadorRooms,expireParadorHold,consumeParadorHold} from '../../src/services/parador-checkout-hold.service.ts';
import {checkPropertyAvailability,getPropertyBlockedDateKeys} from '../../src/services/availability.service.ts';
import assert from 'node:assert/strict';
import {PrismaClient} from '@prisma/client';
import {paradorSelection} from '../../src/services/direct-booking-parador-lab.ts';
import {confirmedRoomStays} from '../../src/services/direct-booking-room-stays.ts';
const url = new URL(process.env.DATABASE_URL ?? "");
if (process.env.NODE_ENV !== "test" || url.hostname !== "127.0.0.1" || url.search ||
    url.pathname !== "/pingo_hotel_room_access_lab_test") {
  throw new Error("Disposable local room-access database required");
}
const db=new PrismaClient();
try{
const org=await db.organization.create({data:{name:'lab'}});
const prop=await db.property.create({data:{organizationId:org.id,name:'Parador',baseNightlyRate:100,cleaningFee:30,timezone:'America/Puerto_Rico'}});
const dates={checkIn:new Date('2030-06-01T20:00Z'),checkOut:new Date('2030-06-03T16:00Z')};
const category = await db.propertyRoomCategory.create({data:{propertyId:prop.id,name:'Double',maxOccupants:2,rooms:{create:[{label:'101'},{label:'102'}]}}});
process.env.MULTIROOM_LAB_PROPERTY_ID=prop.id;
process.env.STRIPE_SECRET_KEY='sk_test_synthetic';
const check = (count=1, range=dates) => checkPropertyAvailability({propertyId:prop.id,...range,requestedDoubleRooms:count});
const calendar=async()=> (await getPropertyBlockedDateKeys({propertyId:prop.id,from:dates.checkIn,to:dates.checkOut,doubleRoomCalendar:true})).blockedDates;
async function book(name){
 const lines=paradorSelection({categoryId:category.id,capacity:2},1,2);
 const snap=await db.directBookingPricingSnapshot.create({data:{propertyId:prop.id,...dates,pricing:{},roomSelection:lines}});
 return db.reservation.create({data:{propertyId:prop.id,...dates,guestName:name,source:'DIRECT_BOOKING',paymentState:'PAID',roomStays:{createMany:{data:confirmedRoomStays(snap,'paid',2)}}}});
}
assert.ok((await check(2)).available);
await book('A'); assert.ok((await check()).available);assert.equal((await check(2)).available,false);assert.deepEqual(await calendar(),[]);
const payload={propertyId:prop.id,...dates,pricing:{},roomSelection:paradorSelection({categoryId:category.id,capacity:2},1,2)};
const compete=()=>holdParadorRooms(db,payload,1,'acct_parador');
for(let round=0;round<5;round++){
 const results=await Promise.all([compete(),compete()]);
 const winners=results.filter(Boolean);assert.equal(winners.length,1);
 const winner=winners[0];
 assert.equal((await check()).available,false);
 assert.deepEqual(await calendar(),['2030-06-01','2030-06-02']);
 await db.directBookingPricingSnapshot.update({where:{id:winner.id},data:{holdSessionId:'cs_'+round}});
 await expireParadorHold(db,winner.id,'cs_other',prop.id,'acct_parador');
 await expireParadorHold(db,winner.id,'cs_'+round,prop.id,'acct_other');
 assert.equal((await check()).available,false);
 await expireParadorHold(db,winner.id,'cs_'+round,prop.id,'acct_parador');
 await expireParadorHold(db,winner.id,'cs_'+round,prop.id,'acct_parador');
 assert.ok((await check()).available);
 assert.equal((await check(2)).available,false);
}
// Stripe accepts the first request but its response never reaches the API.
const requestId = "lost-checkout";
const params = { mode: "payment", metadata: { pricingSnapshotId: requestId, stripeConnectedAccountId: "acct_parador" } };
const uncertain = await holdParadorRooms(db, { ...payload, id: requestId,
  createdAt: new Date(Date.now() - 120000), pendingCheckout: params }, 1, "acct_parador");
assert.ok(uncertain);
let attempts = 0;
const providerSessions = new Map();
const simulatedStripe = { checkout: { sessions: { create: async (request, options) => {
  attempts++;
  assert.deepEqual(request, params);
  assert.equal(options.stripeAccount, "acct_parador");
  const key = options.idempotencyKey;
  if (!providerSessions.has(key)) providerSessions.set(key, { id: "cs_recovered" });
  if (attempts === 1) throw Error("simulated lost response");
  return providerSessions.get(key);
} } } };
await assert.rejects(submitHeldCheckout(db, uncertain, simulatedStripe, true), /simulated lost response/);
assert.equal((await check()).available, false);
await assert.rejects(expireParadorHold(db, requestId, "cs_recovered", prop.id, "acct_parador"), /BIND_PENDING/);
await recoverPendingCheckouts(db, simulatedStripe, prop.id);
await recoverPendingCheckouts(db, simulatedStripe, prop.id);
assert.equal(attempts, 2);
assert.equal(providerSessions.size, 1);
const recovered = await db.directBookingPricingSnapshot.findUniqueOrThrow({ where: { id: requestId } });
assert.equal(recovered.holdSessionId, "cs_recovered");
assert.equal(recovered.pendingCheckout, null);
await expireParadorHold(db, requestId, "cs_recovered", prop.id, "acct_parador");
assert.ok((await check()).available);
console.log("PASS lost response, automatic same-session recovery and expiry");
const paid=await compete();
await db.directBookingPricingSnapshot.update({where:{id:paid.id},data:{holdSessionId:'cs_paid'}});
const stayData=confirmedRoomStays(paid,'paid',2);
const missing=db.reservation.update({where:{id:'missing'},data:{roomStays:{createMany:{data:stayData}}}});
await assert.rejects(consumeParadorHold(db,paid.id,'cs_paid',prop.id,1,missing));
assert.equal((await db.directBookingPricingSnapshot.findUnique({where:{id:paid.id}})).heldRooms,1);
const write=db.reservation.create({data:{propertyId:prop.id,...dates,guestName:'Paid',source:'DIRECT_BOOKING',paymentState:'PAID',roomStays:{createMany:{data:stayData}}}});
const saved=await consumeParadorHold(db,paid.id,'cs_paid',prop.id,1,write);
assert.ok(saved.id);
await expireParadorHold(db,paid.id,'cs_paid',prop.id,'acct_parador');
assert.equal((await check()).available,false);
assert.equal((await db.directBookingPricingSnapshot.findUnique({where:{id:paid.id}})).heldRooms,0);
console.log('PASS failed write preserves hold; payment consumes hold atomically; late expiry preserves sold capacity');
console.log('PASS five simultaneous checkout pairs; one winner each; held dates; scope; idempotent release');
await db.propertyRoom.createMany({data:Array.from({length:38},(_,i)=>({categoryId:category.id,label:String(103+i)}))});
assert.equal((await check(38)).available,true);
assert.equal((await check(39)).available,false);
const held = await holdParadorRooms(db,{...payload,roomSelection:paradorSelection({categoryId:category.id,capacity:40},38,38)},38,'acct_parador');
assert.ok(held);
assert.equal((await check()).available,false);
assert.deepEqual(await calendar(),['2030-06-01','2030-06-02']);
console.log('PASS persisted 40 rooms: two sold, 38 held, additional sale blocked');
const suite=await db.propertyRoomCategory.create({data:{propertyId:prop.id,name:"Suite",maxOccupants:4,rooms:{create:{label:"201"}}}});
const suiteRequest={propertyId:prop.id,...dates,requestedDoubleRooms:1,categoryIds:[suite.id]};
assert.ok((await checkPropertyAvailability(suiteRequest)).available);
assert.deepEqual(await calendar(),[]);
const suitePayload={...payload,roomSelection:[{categoryId:suite.id,lineId:"suite-1",occupants:3}]};
const attemptsForSuite=await Promise.all([1,2].map(()=>holdParadorRooms(db,suitePayload,1,"acct_parador")));
assert.equal(attemptsForSuite.filter(Boolean).length,1);
assert.equal((await checkPropertyAvailability(suiteRequest)).available,false);
assert.deepEqual(await calendar(),["2030-06-01","2030-06-02"]);
console.log("PASS category isolation and simultaneous checkout for the last suite");
}finally{await db.$disconnect()}
