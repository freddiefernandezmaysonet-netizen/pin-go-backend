from pathlib import Path
import sys
p=Path(sys.argv[1]);s=p.read_text()
s='''import https from "node:https";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import {mountPilotWeb,pilotInviteUrl} from "./portal-web.mjs";
'''+s
s=s.replace('const server = app.listen(0, "127.0.0.1");',
'''const server = https.createServer({key:readFileSync(process.env.PILOT_KEY!),cert:readFileSync(process.env.PILOT_CERT!)},app).listen(0,"127.0.0.1");''')
s=s.replace('const base = `http://127.0.0.1:', 'const base = `https://127.0.0.1:')
s=s.replace('  const loginGate=createPilotLogin({','  const {requestCleanerAccount,issueCleanerActivation,loadCleanerActivation,activateCleanerAccount}=await import("../services/cleaner-account.service.js");\n  let scopeUser=id, scopePerson=id;\n  const loginGate=createPilotLogin({')
s=s.replace('account:{user:id,organization:id,person:id}', 'account:{get user(){return scopeUser;},organization:id,get person(){return scopePerson;}}')
pos='  app.use(express.json(),buildCleanerSurfaceGuard(db));' 
assert s.count(pos)==1
s=s.replace(pos,'''  const inviteFixture=id+"-invite";
  let inviteToken="";
  const inviteEmail=inviteFixture+"@example.invalid";
  mountPilotWeb({app,express,origin,activation:{
    preview:async(token:string)=>token===inviteToken&&Boolean(await loadCleanerActivation(db,token)),
    consume:async(token:string,submittedEmail:string,submittedPassword:string)=>{
      if(token!==inviteToken)return false;
      return (await activateCleanerAccount(db,token,submittedEmail,submittedPassword)).activated;
    },
  },
    js:readFileSync(new URL("./portal-client.js",import.meta.url),"utf8")});
  // Real session refresh through the native router, not a browser mock.
  app.get("/auth/me",authRouter);
  app.get("/api/cleaner/cleanings",async(req,res)=>{
    try{
    const response=await fetch(base+"/auth/me",{headers:{Cookie:req.get("cookie")??""}});
    if(!response.ok)return res.sendStatus(401);
    const {user}=await response.json();
    if(user.id!==scopeUser||user.orgId!==id||user.role!=="CLEANER")return res.sendStatus(404);
    const work=await db.$transaction(async tx=>{
      const person=await tx.staffMember.findFirst({where:{id:inviteFixture,dashboardUserId:user.id,organizationId:id,isActive:true},select:{id:true}});
      const property=await tx.property.findFirst({where:{id:inviteFixture,organizationId:id},select:{id:true}});
      if(!person||!property)return null;
      return tx.cleaningWork.findFirst({where:{confirmationId:inviteFixture,staffMemberId:person.id,
        propertyId:property.id,cancelledAt:null,supersededAt:null},select:{id:true}});
    },{isolationLevel:"RepeatableRead"});
    if(!work)return res.sendStatus(404);
    return res.json({jobs:[{label:"Villa Collores · 101 · Limpieza de prueba"}]});
    }catch{return res.sendStatus(503);}
  });
'''+pos)
pos='  await t.test("Staff disabled between password and MFA cannot verify, resend or use a prior session", async () => {'
assert s.count(pos)==1
s=s.replace(pos,'''  await t.test("mobile browser consumes the native invitation once, verifies MFA, and reloads only the assigned cleaning",async()=>{
    await db.property.create({data:{id:inviteFixture,name:"Synthetic Villa Collores",organizationId:id}});
    await db.staffMember.create({data:{id:inviteFixture,organizationId:id,fullName:"Synthetic pilot cleaner",preferredLanguage:"es"}});
    const now=new Date();
    await db.reservation.create({data:{id:inviteFixture,propertyId:inviteFixture,guestName:"Synthetic guest",status:"ACTIVE",checkIn:now,checkOut:new Date(now.getTime()+86400000)}});
    await db.cleaningConfirmation.create({data:{id:inviteFixture,propertyId:inviteFixture,reservationId:inviteFixture,staffMemberId:inviteFixture,token:randomUUID(),status:"PENDING"}});
    await db.cleaningWork.create({data:{propertyId:inviteFixture,reservationId:inviteFixture,staffMemberId:inviteFixture,confirmationId:inviteFixture,scheduledStartAt:now,durationCommitmentMinutes:90,startConfirmationGraceMinutes:30,followupGraceMinutes:15}});
    await requestCleanerAccount(db,id,inviteFixture,inviteEmail);
    inviteToken=await issueCleanerActivation(db,inviteFixture)??"";
    const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH!);
    const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,args:["--no-sandbox","--disable-background-networking"]});
    try {
      const page=await browser.newPage({ignoreHTTPSErrors:true,isMobile:true,viewport:{width:390,height:844}});
      page.setDefaultTimeout(5500);
      const external:string[]=[];
      await page.route("**/*",route=>{if(new URL(route.request().url()).origin!==origin){external.push(route.request().url());return route.abort();}return route.continue();});
      const link=pilotInviteUrl(origin,inviteToken);
      await page.goto(link);
      await page.reload();
      assert.equal(await db.dashboardUser.count({where:{email:inviteEmail}}),0);
      await page.getByLabel("Correo").fill(inviteEmail);
      await page.getByLabel("Contraseña nueva").fill(password);
      await page.getByRole("button",{name:"Activar cuenta"}).click();
      await page.getByRole("heading",{name:"Cuenta activada"}).waitFor();
      const u=await db.dashboardUser.findUniqueOrThrow({where:{email:inviteEmail}});
      assert.equal(u.role,"CLEANER");
      scopeUser=u.id;scopePerson=inviteFixture;
      const replay=await page.request.post(link,{headers:{Origin:origin},form:{email:inviteEmail,password}});
      assert.equal(replay.status(),410);
      await page.getByRole("link",{name:"Entrar a Mis limpiezas"}).click();
      await page.getByLabel("Correo").fill(inviteEmail);
      await page.getByLabel("Contraseña").fill(password);
      await page.getByRole("button",{name:"Continuar"}).click();
      const field=page.getByLabel("Código de verificación");
      await field.waitFor({state:"visible"});
      assert.match(otp,/^\\d{6}$/);
      await field.fill(otp);
      await page.getByRole("button",{name:"Verificar"}).click();
      await page.getByText("Villa Collores · 101 · Limpieza de prueba").waitFor();
      await page.reload();
      await page.getByText("Villa Collores · 101 · Limpieza de prueba").waitFor();
      assert.equal(page.url(),origin+"/mis-limpiezas");
      assert.equal(await page.locator("#jobs li").count(),1);
      assert.deepEqual(external,[]);
    } finally {
      scopeUser=id;scopePerson=id;
      await browser.close();
      const u=await db.dashboardUser.findUnique({where:{email:inviteEmail}});
      if(u){
        for(const model of [db.mfaChallenge,db.authFactor,db.authSession,db.trustedDevice,db.securityEvent])await (model as any).deleteMany({where:{userId:u.id}});
      }
      await db.cleaningWork.deleteMany({where:{propertyId:inviteFixture}});
      await db.cleaningConfirmation.deleteMany({where:{propertyId:inviteFixture}});
      await db.reservation.deleteMany({where:{propertyId:inviteFixture}});
      await db.property.deleteMany({where:{id:inviteFixture}});
      await db.staffMember.deleteMany({where:{id:inviteFixture}});
      if(u)await db.dashboardUser.delete({where:{id:u.id}});
    }
  });

'''+pos)
p.write_text(s)
