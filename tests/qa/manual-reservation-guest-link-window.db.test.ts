import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import https from "node:https";

const u=new URL(process.env.DATABASE_URL??"");
assert.equal(u.hostname,"127.0.0.1");
assert.equal(u.pathname,"/pingo_ota_revision");
assert.equal(process.env.NODE_ENV,"test");

test("manual reservation link follows approved date changes only for the original live checkout policy",{timeout:30000},async t=>{
 const now=new Date(),day=new Date(now);day.setUTCHours(0,0,0,0);
 const start=new Date(+day+2*86400000+20*3600000),old=new Date(+day+4*86400000+15*3600000);
 const extended=new Date(+old+3*86400000),shorter=new Date(+old-86400000);
 const date=(d:Date)=>d.toISOString().slice(0,10);
 // No actual provider requests, external guests, or locks; synthetic activation
 // delivery callback only. Prisma uses the guarded disposable local database.
 const saved={fetch:globalThis.fetch,hreq:http.request,hget:http.get,sreq:https.request,sget:https.get};
 let outbound=0;
 const blocked=()=>{outbound++;throw Error("NETWORK_FORBIDDEN_MANUAL_LINK_QA")};
 globalThis.fetch=blocked as any;http.request=blocked as any;http.get=blocked as any;https.request=blocked as any;https.get=blocked as any;
 Object.assign(process.env,{STRIPE_SECRET_KEY:"sk_test_synthetic",RESEND_API_KEY:"re_synthetic",TWILIO_ACCOUNT_SID:"AC"+"2".repeat(32),TWILIO_API_KEY:"SK"+"3".repeat(32),TWILIO_API_SECRET:"synthetic",TWILIO_AUTH_TOKEN:"synthetic",TWILIO_FROM_NUMBER:"+15005550009",ACCESS_CODE_ENC_KEY_BASE64:Buffer.alloc(32,8).toString("base64"),TTLOCK_API_BASE:"https://ttlock.invalid",TTLOCK_CLIENT_ID:"synthetic",API_BASE_URL:"https://example.invalid",PUBLIC_API_BASE_URL:"https://example.invalid",APP_URL:"https://example.invalid",GUEST_JOURNEY_APMS_ACTIVATION_PROFILE:"off",GUEST_JOURNEY_CANARY_EXECUTE:"0",GUEST_JOURNEY_DIRECT_PRECHECKIN_EXECUTE:"0",GUEST_SMS_ENABLED:"0",GUEST_DEVICE_SESSION_CONTINUITY_CLIENT_ENABLED:"true"});
 t.after(()=>{globalThis.fetch=saved.fetch;http.request=saved.hreq;http.get=saved.hget;https.request=saved.sreq;https.get=saved.sget;assert.equal(outbound,0)});
 const {PrismaClient}=await import("@prisma/client"), db=new PrismaClient();t.after(()=>db.$disconnect());
 assert.equal(await db.organization.count(),0,"disposable database must be empty");
 const {previewManualReservationDateChangeByHost,changeManualReservationDatesByHost}=await import("../../src/services/manual-reservation-date-change.service");
 const {reconcileReservation}=await import("../../src/services/reservation.reconcile.service");
 const {checkPropertyAvailability}=await import("../../src/services/availability.service");
 const {calculateDirectBookingPricing}=await import("../../src/services/direct-booking-pricing.service");
 const {requestOtaGuestAppActivation,verifyOtaGuestAppActivation}=await import("../../src/guest-mobile/ota-guest-app-activation.service");
 const {exchangeGuestStayToken,resolveGuestMobileSession}=await import("../../src/guest-mobile/guest-mobile-session.service");
 async function seed(expiry:Date|null){
  const org=await db.organization.create({data:{name:"Synthetic manual link QA"}});
  const admin=await db.dashboardUser.create({data:{organizationId:org.id,email:org.id+"@example.invalid",passwordHash:"synthetic",fullName:"Synthetic",role:"ORG_ADMIN"}});
  const property=await db.property.create({data:{organizationId:org.id,name:"Synthetic manual link QA",status:"ACTIVE",timezone:"America/Puerto_Rico",checkInTime:"16:00",checkOutTime:"11:00",baseNightlyRate:100,minimumNightlyRate:100,maximumNightlyRate:100,dynamicPricingEnabled:false,minimumNights:1,isPublicBookable:false,cleaningNfcEnabled:false,distributionEnabled:false}});
  const r=await db.reservation.create({data:{propertyId:property.id,reservationNumber:"PG-QA-"+org.id,guestName:"Synthetic",guestEmail:"synthetic@example.invalid",guestToken:expiry?"synthetic_token_"+org.id:null,guestTokenExpiresAt:expiry,source:"MANUAL",status:"ACTIVE",paymentState:"NONE",currency:"usd",adults:2,children:0,selectedAmenityIds:[],totalAmount:200,amountCollected:0,checkIn:start,checkOut:old,lastReconciledCheckIn:start,lastReconciledCheckOut:old}});
  const deps={prisma:db,calculatePricing:calculateDirectBookingPricing,reconcile:reconcileReservation,persistChannexIntent:async()=>{throw Error("UNEXPECTED_CHANNEX_INTENT")},now:()=>now,checkAvailability:checkPropertyAvailability} as any;
  const read=()=>db.reservation.findUniqueOrThrow({where:{id:r.id}});
  async function change(target:Date){
   const input={organizationId:org.id,requestedByRole:"ORG_ADMIN",reservationId:r.id,checkInDate:date(start),checkOutDate:date(target)};
   const quote=await previewManualReservationDateChangeByHost(input,deps);
   assert.equal(quote.preview.proposed.checkOut,target.toISOString());
   assert.equal(+(await read()).checkOut,+old);
   await changeManualReservationDatesByHost({...input,requestedByUserId:admin.id,expectedReservationUpdatedAt:quote.preview.reservationUpdatedAt,expectedProposedTotalAmount:quote.preview.proposed.totalAmount},deps);
   const updated=await read();assert.equal(+updated.checkOut,+target);assert.equal(updated.guestToken,r.guestToken);
   assert.equal(Number(updated.amountCollected),0);assert.equal(updated.paymentState,"NONE");
   return updated;
  }
  return {r,read,change};
 }
 await t.test("three-night manual extension retains verified live session until actual checkout",async()=>{
  const f=await seed(new Date(+old+48*3600000));
  let code="",deliveries=0;const browserSecret="synthetic_browser_secret_manual",token=f.r.guestToken!;
  const c=await requestOtaGuestAppActivation(db,{guestToken:token,browserSecret,now},async p=>{code=p.code;deliveries++;return true});
  const pass=await verifyOtaGuestAppActivation(db,{challengeId:c.id,guestToken:token,browserSecret,code,now});
  const session=await exchangeGuestStayToken(db,{guestToken:pass,platform:"ios",now});
  assert.equal(+session.authorizationExpiresAt,+old);
  const updated=await f.change(extended);
  assert.equal(+updated.guestTokenExpiresAt!,+extended+48*3600000);
  const stored=await db.guestDeviceSession.findUniqueOrThrow({where:{id:session.sessionId}});
  assert.equal(+stored.expiresAt,+extended);
  assert.equal((await resolveGuestMobileSession(db,session.bearer,new Date(+old+48*3600000))).id,session.sessionId);
  await assert.rejects(resolveGuestMobileSession(db,session.bearer,extended),/UNAUTHENTICATED/);
  assert.equal(deliveries,1);assert.equal(await db.guestAppActivationChallenge.count({where:{reservationId:f.r.id}}),1);
  assert.equal(await db.guestDeviceSession.count({where:{guestAppActivationId:c.id}}),1);
  assert.equal(await db.reservation.count({where:{propertyId:f.r.propertyId}}),1);
 });
 for(const [label,expiry,target,expected] of [
   ["normal shortened deadline",new Date(+old+48*3600000),shorter,new Date(+shorter+48*3600000)],
   ["expired deadline",new Date(+now-60000),extended,new Date(+now-60000)],
   ["independent shorter deadline",new Date(+old+3600000),extended,new Date(+old+3600000)],
   ["independent longer deadline",new Date(+old+5*86400000),extended,new Date(+old+5*86400000)],
   ["absent deadline",null,extended,null],
 ] as const) await t.test(label,async()=>{
  const f=await seed(expiry),updated=await f.change(target);
  assert.equal(updated.guestTokenExpiresAt?.toISOString()??null,expected?.toISOString()??null);
  assert.equal(await db.guestDeviceSession.count({where:{guestAppActivation:{reservationId:f.r.id}}}),0);
 });
 assert.equal(await db.messageLog.count(),0);
});
