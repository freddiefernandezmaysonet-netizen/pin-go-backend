import assert from "node:assert/strict";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import { assertConfirmedPasscodeChange, persistConfirmedGuestPasscodeWindow } from "../../src/services/reservation-guest-access-window";
import { encryptAccessCode, hashAccessCode } from "../../src/services/access-code-crypto.service";
import { readGuestMobileAccessCodes } from "../../src/guest-mobile/guest-mobile-access-code.service";

const u=new URL(process.env.DATABASE_URL ?? "");
assert.equal(u.hostname,"127.0.0.1"); assert.equal(u.pathname,"/pingo_ota_revision"); assert.equal(process.env.NODE_ENV,"test");
process.env.ACCESS_CODE_ENC_KEY_BASE64=Buffer.alloc(32,9).toString("base64");
const db=new PrismaClient();
const now=new Date(), start=new Date(+now-60_000), end=new Date(+now+3600_000), extension=new Date(+end+86400_000), shortened=new Date(+now+1800_000);
const code="2468135";

test("native passcode window acknowledgement", {timeout:30_000}, async t=>{
  t.after(()=>db.$disconnect()); assert.equal(await db.organization.count(),0,"disposable empty DB required");
  const org=await db.organization.create({data:{name:"Synthetic passcode acknowledgement"}});
  let seq=0;
  async function seed(opts:{nextEnd?:Date;status?:"ACTIVE"|"CANCELLED";grantStatus?:"ACTIVE"|"REVOKED";wrongCodeLock?:boolean;wrongRef?:boolean;expiredCode?:boolean;erased?:boolean;missing?:boolean;otherCodeWindow?:boolean}={}){
    const id=++seq, nextEnd=opts.nextEnd??extension;
    const property=await db.property.create({data:{organizationId:org.id,name:`Synthetic ${id}`,timezone:"America/Puerto_Rico",status:"ACTIVE"}});
    const lock=await db.lock.create({data:{propertyId:property.id,ttlockLockId:900000+id,isActive:true}});
    const r=await db.reservation.create({data:{propertyId:property.id,reservationNumber:`QA-WINDOW-${id}`,guestName:"Synthetic guest",checkIn:start,checkOut:nextEnd,status:opts.status??"ACTIVE",guestAccessReleaseStatus:"RELEASED"}});
    const grant=await db.accessGrant.create({data:{lockId:lock.id,reservationId:r.id,type:"GUEST",method:"PASSCODE_TIMEBOUND",status:opts.grantStatus??"ACTIVE",startsAt:start,endsAt:end,desiredStartsAt:start,desiredEndsAt:end,ttlockKeyboardPwdId:500000+id,lastError:"PASSCODE_RESYNC_FAILED: PENDING"}});
    const person=await db.guestPerson.create({data:{displayName:"Synthetic guest"}}); await db.guestStayLink.create({data:{guestPersonId:person.id,reservationId:r.id}});
    let row=opts.missing?null:await db.accessCode.create({data:{accessGrantId:grant.id,lockId:opts.wrongCodeLock?999999:lock.ttlockLockId!,method:"period",keyboardPwdId:String(opts.wrongRef?999999:grant.ttlockKeyboardPwdId),startDate:BigInt(+start),endDate:BigInt(opts.otherCodeWindow?+end+1000:+end),expiresAt:opts.expiredCode?new Date(+now-1):end,accessCodeEnc:opts.erased?null:encryptAccessCode(code),accessCodeHash:hashAccessCode(code),accessCodeMasked:"***8135"}});
    const input={reservationId:r.id,accessGrantId:grant.id,lockId:lock.id,ttlockLockId:lock.ttlockLockId!,keyboardPwdId:grant.ttlockKeyboardPwdId!,grantStatus:"ACTIVE" as const,previous:{startsAt:start,endsAt:end},previousCode:row?{id:row.id,accessCodeHash:row.accessCodeHash}:null,next:{startsAt:start,endsAt:nextEnd},now};
    return {r,grant,row,input,person,readCode:()=>db.accessCode.findUnique({where:{accessGrantId:grant.id}}),readGrant:()=>db.accessGrant.findUniqueOrThrow({where:{id:grant.id}}),mobile:(date:Date)=>readGuestMobileAccessCodes(db,{guestPersonId:person.id,reservationNumber:r.reservationNumber!,now:date})};
  }
  await t.test("only explicit numeric zero is provider acceptance",()=>{
    assert.doesNotThrow(()=>assertConfirmedPasscodeChange({errcode:0}));for(const response of [undefined,null,{}, {errcode:"0"},{errcode:-2012},{errcode:1}]) assert.throws(()=>assertConfirmedPasscodeChange(response),/ACK_UNCONFIRMED/);
  });
  await t.test("extension persists both windows and preserves encrypted credential; guest sees new expiry",async()=>{
    const f=await seed();const res=await persistConfirmedGuestPasscodeWindow(db,f.input);assert.deepEqual(res,{outcome:"ACKNOWLEDGED",codeUpdated:true});
    const g=await f.readGrant(),c=(await f.readCode())!;
    assert.equal(+g.endsAt,+extension);assert.equal(+g.desiredEndsAt!,+extension);assert.equal(c.endDate,BigInt(+extension));assert.equal(+c.expiresAt,+extension);
    assert.equal(c.accessCodeEnc,f.row?.accessCodeEnc);assert.equal(c.accessCodeHash,f.row?.accessCodeHash);assert.equal(c.keyboardPwdId,f.row?.keyboardPwdId);
    const mobile=await f.mobile(new Date(+end+60_000));assert.equal(mobile.status,"AVAILABLE");assert.equal(mobile.codes[0].code,code);assert.equal(mobile.codes[0].endsAt,extension.toISOString());
  });
  await t.test("shortening also shortens metadata, no disclosure at new end",async()=>{
    const f=await seed({nextEnd:shortened});await persistConfirmedGuestPasscodeWindow(db,f.input);
    assert.equal((await f.readCode())!.endDate,BigInt(+shortened));assert.equal(+(await f.readCode())!.expiresAt,+shortened);
    assert.equal((await f.mobile(now)).status,"AVAILABLE");assert.equal((await f.mobile(shortened)).status,"UNAVAILABLE");
  });
  for(const [name,options] of [["wrong lock",{wrongCodeLock:true}],["different provider ref",{wrongRef:true}],["historical mismatched window",{otherCodeWindow:true}],["expired",{expiredCode:true}],["erased ciphertext",{erased:true}],["missing row",{missing:true}]] as const){
    await t.test(`${name}: no rewriting or reviving unverified code`,async()=>{
      const f=await seed(options);const result=await persistConfirmedGuestPasscodeWindow(db,f.input);
      assert.equal(result.codeUpdated,false);assert.deepEqual(await f.readCode(),f.row);assert.equal((await f.mobile(now)).status,"UNAVAILABLE");
      assert.equal(+(await f.readGrant()).endsAt,+extension); // preserve existing physically-acknowledged grant behavior
    });
  }
  for(const [name,options] of [["cancelled stay",{status:"CANCELLED"}],["revoked grant",{grantStatus:"REVOKED"}]] as const){
    await t.test(`${name}: stale provider response cannot acknowledge access`,async()=>{
      const f=await seed(options);await assert.rejects(persistConfirmedGuestPasscodeWindow(db,f.input),/ACK_STALE/);assert.deepEqual(await f.readCode(),f.row);assert.deepEqual(await f.readGrant(),f.grant);
    });
  }
  await t.test("newer reservation date rejects an earlier acknowledgement",async()=>{
    const f=await seed();await db.reservation.update({where:{id:f.r.id},data:{checkOut:new Date(+extension+86400_000)}});
    await assert.rejects(persistConfirmedGuestPasscodeWindow(db,f.input),/ACK_STALE_RESERVATION/);assert.deepEqual(await f.readCode(),f.row);assert.deepEqual(await f.readGrant(),f.grant);
  });
  await t.test("eight concurrent acknowledgements: one update, seven noops",async()=>{
    const f=await seed();const results=await Promise.all(Array.from({length:8},()=>persistConfirmedGuestPasscodeWindow(db,f.input)));
    assert.equal(results.filter(x=>x.outcome==="ACKNOWLEDGED"&&x.codeUpdated).length,1);assert.equal(results.filter(x=>x.outcome==="ALREADY_ACKNOWLEDGED").length,7);
    assert.equal((await f.readCode())!.endDate,BigInt(+extension));
  });
  await t.test("another keyboard ID cannot acknowledge stale binding",async()=>{
    const f=await seed();await db.accessGrant.update({where:{id:f.grant.id},data:{ttlockKeyboardPwdId:999999}});
    await assert.rejects(persistConfirmedGuestPasscodeWindow(db,f.input),/ACK_STALE_GRANT/);assert.deepEqual(await f.readCode(),f.row);
  });
  await t.test("changed ciphertext/hash on same reference is not the snapshotted code",async()=>{
    const f=await seed();const updated=await db.accessCode.update({where:{accessGrantId:f.grant.id},data:{accessCodeHash:hashAccessCode("1112223"),accessCodeEnc:encryptAccessCode("1112223")}});
    const result=await persistConfirmedGuestPasscodeWindow(db,f.input);assert.equal(result.codeUpdated,false);assert.deepEqual(await f.readCode(),updated);assert.equal((await f.mobile(now)).status,"UNAVAILABLE");
  });
  await t.test("code inserted after the request cannot be extended by its response",async()=>{
    const f=await seed({missing:true});const created=await db.accessCode.create({data:{accessGrantId:f.grant.id,lockId:f.input.ttlockLockId,method:"period",keyboardPwdId:String(f.input.keyboardPwdId),startDate:BigInt(+start),endDate:BigInt(+end),expiresAt:end,accessCodeHash:hashAccessCode(code),accessCodeEnc:encryptAccessCode(code),accessCodeMasked:"***8135"}});
    const result=await persistConfirmedGuestPasscodeWindow(db,f.input);assert.equal(result.codeUpdated,false);assert.deepEqual(await f.readCode(),created);assert.equal((await f.mobile(now)).status,"UNAVAILABLE");
  });
  await t.test("PostgreSQL rejects code update: grant acknowledgement rolls back",async()=>{
    const f=await seed();
    await db.$executeRawUnsafe(`CREATE FUNCTION qa_fail_code_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'qa_code_update_rejected'; END; $$`);
    await db.$executeRawUnsafe(`CREATE TRIGGER qa_fail_code_update BEFORE UPDATE ON "AccessCode" FOR EACH ROW EXECUTE FUNCTION qa_fail_code_update()`);
    try { await assert.rejects(persistConfirmedGuestPasscodeWindow(db,f.input),/qa_code_update_rejected/);assert.deepEqual(await f.readGrant(),f.grant);assert.deepEqual(await f.readCode(),f.row); }
    finally { await db.$executeRawUnsafe(`DROP TRIGGER qa_fail_code_update ON "AccessCode"`);await db.$executeRawUnsafe(`DROP FUNCTION qa_fail_code_update()`); }
  });
  assert.equal(await db.messageLog.count(),0);
});
