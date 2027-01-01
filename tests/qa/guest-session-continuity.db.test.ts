import assert from "node:assert/strict";
import test from "node:test";
import {createHash} from "node:crypto";
import {PrismaClient} from "@prisma/client";
import {reconcileGuestDeviceSessionCheckout,resolveGuestMobileSession,exchangeGuestStayToken} from "../../src/guest-mobile/guest-mobile-session.service";
import {requestOtaGuestAppActivation,verifyOtaGuestAppActivation} from "../../src/guest-mobile/ota-guest-app-activation.service";

const u=new URL(process.env.DATABASE_URL??"");assert.equal(u.hostname,"127.0.0.1");assert.equal(u.pathname,"/pingo_ota_revision");assert.equal(process.env.NODE_ENV,"test");
const db=new PrismaClient(),now=new Date(),old=new Date(+now+3600000),extended=new Date(+old+86400000),shorter=new Date(+now+1800000),longer=new Date(+now+40*86400000);
const hash=(v:string)=>createHash("sha256").update(v).digest("hex");
test("verified session continuity: renewal only for still-active exact proof",{timeout:30000},async t=>{
 t.after(()=>db.$disconnect());assert.equal(await db.organization.count(),0);
 const o=await db.organization.create({data:{name:"Synthetic only"}});let n=0;
 async function seed(opts:{checkout?:Date,expiresAt?:Date,createdAt?:Date,revoked?:boolean,wrongHash?:boolean,proofRevoked?:boolean,linkRevoked?:boolean,status?:"ACTIVE"|"CANCELLED",otherPerson?:boolean}={}){
  const i=++n,token="synthetic_reservation_token_"+String(i).padStart(3,"0"),bearer="synthetic_device_session_"+String(i).padStart(3,"0");
  const property=await db.property.create({data:{organizationId:o.id,name:"QA "+i,status:"ACTIVE"}});
  const r=await db.reservation.create({data:{propertyId:property.id,reservationNumber:"PG-QA-SESSION-"+i,guestName:"Synthetic",guestEmail:"synthetic@example.invalid",status:opts.status??"ACTIVE",checkIn:new Date(+now-3600000),checkOut:opts.checkout??extended,lastReconciledCheckOut:old,guestToken:token,guestTokenExpiresAt:new Date(+(opts.checkout??extended)+172800000)}});
  const person=await db.guestPerson.create({data:{displayName:"Synthetic"}});
  await db.guestStayLink.create({data:{guestPersonId:person.id,reservationId:r.id,revokedAt:opts.linkRevoked?now:null}});
  const sessionPerson=opts.otherPerson?await db.guestPerson.create({data:{displayName:"Other synthetic"}}):person;
  const activation=await db.guestAppActivationChallenge.create({data:{id:"qa_activation_"+String(i).padStart(4,"0"),reservationId:r.id,guestTokenHash:opts.wrongHash?hash("different_synthetic_token"):hash(token),browserHash:"fake",codeHash:"fake",createdAt:new Date(+now-120000),expiresAt:old,verifiedAt:new Date(+now-120000),deliveredAt:new Date(+now-120000),consumedAt:new Date(+now-120000),revokedAt:opts.proofRevoked?now:null}});
  const s=await db.guestDeviceSession.create({data:{guestPersonId:sessionPerson.id,guestAppActivationId:activation.id,tokenHash:hash(bearer),createdAt:opts.createdAt??new Date(+now-120000),expiresAt:opts.expiresAt??old,revokedAt:opts.revoked?now:null}});
  return {r,s,bearer,token,activation,person,read:()=>db.guestDeviceSession.findUniqueOrThrow({where:{id:s.id}}),renew:(n:Date=now,next:Date=opts.checkout??extended,prev:Date=old)=>reconcileGuestDeviceSessionCheckout(db,{reservationId:r.id,previousCheckout:prev,nextCheckout:next,now:n})};
 }
 await t.test("valid approved extension preserves bearer and binds new effective checkout",async()=>{
  const f=await seed();assert.equal(await f.renew(),1);assert.equal(+(await f.read()).expiresAt,+extended);assert.equal((await f.read()).tokenHash,f.s.tokenHash);
  assert.equal((await resolveGuestMobileSession(db,f.bearer,new Date(+old+1))).id,f.s.id);
  await assert.rejects(resolveGuestMobileSession(db,f.bearer,extended),/UNAUTHENTICATED/);
  assert.equal(await f.renew(),0);
 });
 await t.test("shortening reduces effective expiry and cannot revive after that limit",async()=>{
  const f=await seed({checkout:shorter});assert.equal(await f.renew(),1);assert.equal(+(await f.read()).expiresAt,+shorter);
  await assert.rejects(resolveGuestMobileSession(db,f.bearer,shorter),/UNAUTHENTICATED/);
  await db.reservation.update({where:{id:f.r.id},data:{checkOut:extended,lastReconciledCheckOut:shorter}});
  assert.equal(await f.renew(new Date(+shorter+1),extended,shorter),0);assert.equal(+(await f.read()).expiresAt,+shorter);
 });
 for(const [name,opts] of [["revoked session",{revoked:true}],["expired session",{expiresAt:new Date(+now-1)}],["shorter independent expiry",{expiresAt:new Date(+now+60000)}],["revoked activation",{proofRevoked:true}],["changed stay token",{wrongHash:true}],["revoked stay link",{linkRevoked:true}],["cancelled reservation",{status:"CANCELLED" as const}],["other person",{otherPerson:true}]] as const){
  await t.test(name+" remains untouched",async()=>{const f=await seed(opts);assert.equal(await f.renew(),0);assert.deepEqual(await f.read(),f.s);});
 }
 await t.test("30 day absolute cap cannot be exceeded",async()=>{
  const createdAt=new Date(+now-120000),f=await seed({checkout:longer,createdAt});
  assert.equal(await f.renew(),1);assert.equal(+(await f.read()).expiresAt,+createdAt+30*86400000);
  await assert.rejects(resolveGuestMobileSession(db,f.bearer,new Date(+createdAt+30*86400000)),/UNAUTHENTICATED/);
 });
 await t.test("superseded or late revision cannot renew",async()=>{
  const f=await seed();await db.reservation.update({where:{id:f.r.id},data:{checkOut:longer}});
  assert.equal(await f.renew(),0);assert.deepEqual(await f.read(),f.s);
  await db.reservation.update({where:{id:f.r.id},data:{checkOut:extended}});
  assert.equal(await f.renew(new Date(+old+1)),0);assert.deepEqual(await f.read(),f.s);
 });
 await t.test("old writer winning before new writer fails closed; coordinated new writer first retains its renewal",async()=>{
  const f=await seed();
  // Unchanged writer can advance the snapshot without renewing. Do not
  // infer previous authorization from a newer value or revive a dead session.
  await db.reservation.update({where:{id:f.r.id},data:{lastReconciledCheckOut:extended}});
  assert.equal(await f.renew(),0);assert.deepEqual(await f.read(),f.s);
  await assert.rejects(resolveGuestMobileSession(db,f.bearer,old),/UNAUTHENTICATED/);
  const valid=await seed();
  assert.equal(await valid.renew(),1);
  await db.reservation.update({where:{id:valid.r.id},data:{lastReconciledCheckOut:extended}});
  assert.equal(await valid.renew(),0);
  assert.equal(+(await valid.read()).expiresAt,+extended);
  assert.equal((await resolveGuestMobileSession(db,valid.bearer,new Date(+old+1))).id,valid.s.id);
 });
 await t.test("eight concurrent workers extend once without a new activation",async()=>{
  const f=await seed();const counts=await Promise.all(Array.from({length:8},()=>f.renew()));
  assert.equal(counts.reduce((a,b)=>a+b,0),1);assert.equal(+(await f.read()).expiresAt,+extended);
  assert.equal(await db.guestDeviceSession.count({where:{guestAppActivationId:f.activation.id}}),1);
 });
 await t.test("new activation exposes fixed client max while server expires at checkout",async()=>{
  const property=await db.property.create({data:{organizationId:o.id,name:"QA new activation",status:"ACTIVE"}});
  const token="synthetic_new_activation_token_0000",browser="synthetic_browser_secret_0000";
  const r=await db.reservation.create({data:{propertyId:property.id,reservationNumber:"PG-QA-NEW-SESSION",guestName:"Synthetic",guestEmail:"synthetic@example.invalid",status:"ACTIVE",checkIn:new Date(+now-3600000),checkOut:old,guestToken:token,guestTokenExpiresAt:new Date(+old+172800000)}});
  let code="";
  const c=await requestOtaGuestAppActivation(db,{guestToken:token,browserSecret:browser,now},async p=>{code=p.code;return true});
  const pass=await verifyOtaGuestAppActivation(db,{challengeId:c.id,guestToken:token,browserSecret:browser,code,now});
  process.env.GUEST_DEVICE_SESSION_CONTINUITY_CLIENT_ENABLED="true";
  const session=await exchangeGuestStayToken(db,{guestToken:pass,platform:"ios",now});
  assert.equal(+session.expiresAt,+now+30*86400000);assert.equal(+session.authorizationExpiresAt,+old);
  const row=await db.guestDeviceSession.findUniqueOrThrow({where:{id:session.sessionId}});assert.equal(+row.expiresAt,+old);
  await assert.rejects(resolveGuestMobileSession(db,session.bearer,old),/UNAUTHENTICATED/);
  // A separate new activation with rollout disabled still returns the old contract.
  delete process.env.GUEST_DEVICE_SESSION_CONTINUITY_CLIENT_ENABLED;
  const token2=token+"2";
  await db.reservation.create({data:{propertyId:property.id,reservationNumber:"PG-QA-LEGACY-ISSUANCE",guestName:"Synthetic",guestEmail:"synthetic2@example.invalid",status:"ACTIVE",checkIn:new Date(+now-3600000),checkOut:old,guestToken:token2,guestTokenExpiresAt:new Date(+old+172800000)}});
  const c2=await requestOtaGuestAppActivation(db,{guestToken:token2,browserSecret:browser+"2",now},async p=>{code=p.code;return true});
  const pass2=await verifyOtaGuestAppActivation(db,{challengeId:c2.id,guestToken:token2,browserSecret:browser+"2",code,now});
  const session2=await exchangeGuestStayToken(db,{guestToken:pass2,platform:"android",now});
  assert.equal(+session2.expiresAt,+old);assert.equal(+session2.authorizationExpiresAt,+old);
 });
 assert.equal(await db.messageLog.count(),0);
});
