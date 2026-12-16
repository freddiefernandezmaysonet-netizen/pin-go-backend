from pathlib import Path
import sys
f=Path(sys.argv[1]);s=f.read_text()
s='import { createPilotLogin } from "./fixture-pilot-login.mjs";\nimport { hashOpaqueToken } from "./mfa-core.js";\n'+s
old='  app.use(express.json(), buildCleanerSurfaceGuard(db), authRouter, buildCleanerAccountRouter(db));\n  app.get("/legacy-host-data", (_req, res) => res.json({ hostData: true }));'
assert s.count(old)==1
# Start the loopback server before composing origin-bound middleware.
s=s.replace(old,'')
old='  const base = `http://127.0.0.1:${address.port}`;'
assert s.count(old)==1
s=s.replace(old,old+'''
  const origin=`https://127.0.0.1:${address.port}`;
  const loginGate=createPilotLogin({
    express,mode:"SESSION_CHECK",origin,account:{user:id,organization:id,person:id},
    loadCleaner:async (userId:string)=>{
      const u=await db.dashboardUser.findUnique({where:{id:userId},select:{id:true,email:true,role:true,organizationId:true,isActive:true}});
      const p=u&&await db.staffMember.findFirst({where:{dashboardUserId:u.id,organizationId:u.organizationId,isActive:true},select:{id:true}});
      return u?{...u,activePerson:p?.id??null}:null;
    },
    loadMfaChallenge:async (hash:string)=>{
      const c=await db.mfaChallenge.findUnique({where:{challengeTokenHash:hash},select:{userId:true}});
      const u=c&&await db.dashboardUser.findUnique({where:{id:c.userId},select:{organizationId:true}});
      return c&&u?{...c,organizationId:u.organizationId}:null;
    },
    hashChallenge:hashOpaqueToken,authRouter,
  });
  const authGateRoutes=new Set(["/auth/login","/auth/mfa/verify","/auth/mfa/resend"]);
  app.use((req,res,next)=>authGateRoutes.has(req.path)?loginGate(req,res,next):next());
  app.use(express.json(),buildCleanerSurfaceGuard(db));
  app.get("/api/cleaner/me",(req,res,next)=>buildCleanerAccountRouter(db)(req,res,next));
  app.get("/legacy-host-data", (_req, res) => res.json({ hostData: true }));
  // Session-check build has no door endpoint, worker or device transport.
  await t.test("the pilot rejects unassigned login and never exposes a door route",async()=>{
    const h={"Content-Type":"application/json","Origin":origin};
    const wrong=await fetch(base+"/auth/login",{method:"POST",headers:h,body:JSON.stringify({email:"not-allowed@example.invalid",password:"ignored-test-value"})});
    assert.equal(wrong.status,401);
    assert.equal(deliveries,0);
    const door=await fetch(base+"/api/cleaner/cleanings/attempt/network-door-pin",{method:"POST",headers:h,body:"{}"});
    assert.equal(door.status,404);
  });''')
old='headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)'
assert s.count(old)==1
s=s.replace(old,'headers: { "Content-Type": "application/json", "Origin": origin }, body: JSON.stringify(body)')
old='    cookie = verified.headers.get("set-cookie")!.split(";")[0]!;'
assert s.count(old)==1
s=s.replace(old,'''    const pilotCookie=verified.headers.get("set-cookie")!;
    assert.match(pilotCookie,/HttpOnly.*Secure.*SameSite=Strict/i);
    assert.doesNotMatch(pilotCookie,/Domain=/i);
    cookie = pilotCookie.split(";")[0]!;''')
# The pilot outer boundary denies an inactive or unlinked subject before
# the native MFA routes; the database assertions stay unchanged.
for route in [
 'await post("/auth/mfa/verify", { challengeToken: challenge.challengeToken, code, trustDevice: true })',
 'await post("/auth/mfa/resend", { challengeToken: challenge.challengeToken })',
 'await post("/auth/mfa/verify", { challengeToken: challenge.challengeToken, code })',
]:
 old='assert.equal(('+route+').status, 404);'
 assert s.count(old)==1
 s=s.replace(old,'assert.equal(('+route+').status, 401);')
s=s.replace('assert.equal((await login()).status, 403);','assert.equal((await login()).status, 401);')
f.write_text(s)
