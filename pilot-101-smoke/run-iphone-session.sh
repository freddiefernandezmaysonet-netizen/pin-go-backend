#!/usr/bin/env bash
set -euo pipefail
if [[ "${RAILWAY_PROJECT_ID:-}" != 0aabf62e-9ec6-49ae-9eaa-72e865a11987 || "${RAILWAY_ENVIRONMENT_ID:-}" != bbc2c009-b4a8-4f8e-bf8c-3798396399b4 || "${RAILWAY_SERVICE_NAME:-}" != pingo-101-iphone-login ]]; then
 echo 'PILOT_101_SCOPE_DENIED'
 exit 2
fi
root="$PWD"
dbdir="$(mktemp -d /tmp/pingo-101-railway.XXXXXX)"
pid=""
web_pid=""
cleanup() {
 if [[ -n "$web_pid" ]]; then kill -TERM "$web_pid" 2>/dev/null || true; wait "$web_pid" 2>/dev/null || true; fi
 if [[ -n "$pid" ]]; then kill -TERM "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
 rm -rf "$dbdir"
}
trap cleanup EXIT
trap 'exit 143' TERM INT
# The platform's service variables cannot point the fixture at another DB or a mail provider.
unset DATABASE_URL RESEND_API_KEY TWILIO_ACCOUNT_SID TWILIO_AUTH_TOKEN TTLOCK_CLIENT_ID TTLOCK_CLIENT_SECRET SENDGRID_API_KEY LOCAL_PILOT_TLS_CERT LOCAL_PILOT_TLS_KEY
bin="$(dirname "$(find /usr/lib/postgresql -path '*/bin/initdb' -type f -print -quit)")"
test -x "$bin/initdb"
port="$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')"
"$bin/initdb" -D "$dbdir/data" -U pingo_lab --auth-local=trust --auth-host=trust --no-locale --encoding=UTF8 >"$dbdir/init.log" 2>&1
"$bin/postgres" -D "$dbdir/data" -p "$port" -h 127.0.0.1 -c 'unix_socket_directories=' >"$dbdir/server.log" 2>&1 &
pid=$!
for i in $(seq 1 40); do "$bin/pg_isready" -h 127.0.0.1 -p "$port" -q && break; sleep 0.2; done
"$bin/createdb" -h 127.0.0.1 -p "$port" -U pingo_lab cleaner_account_test
export DATABASE_URL="postgresql://pingo_lab@127.0.0.1:$port/cleaner_account_test"
export CLEANER_ACCOUNT_TEST_DATABASE_URL="$DATABASE_URL"
cp prisma/schema.prisma "$dbdir/schema.prisma"
prisma="$root/node_modules/.bin/prisma"
"$prisma" db push --skip-generate
for m in 20260907141000_add_enterprise_auth_e2_email_sms_otp 20260916133000_add_enterprise_auth_e4_trusted_session 20261020210000_host_session_policy; do
 "$prisma" db execute --file "prisma/migrations/$m/migration.sql" --url "$DATABASE_URL"
done
"$prisma" db pull --schema "$dbdir/schema.prisma"
python3 pilot-101-smoke/restore-client-defaults.py "$dbdir/schema.prisma"
cp "$dbdir/schema.prisma" prisma/schema.prisma
"$prisma" generate
cat > src/auth/iphone.ts <<'PILOT_FILE_END'
import express from "express";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { assertDisposable101Database,prepareEphemeral101 } from "./prepare-ephemeral-101.js";
import { createHostedPortal,resolveHostedScope } from "./hosted-portal.mjs";
import { bindHostedNative } from "./hosted-native.mjs";
import { Resend } from "resend";

const e=process.env;
const scope=resolveHostedScope(e);
const cap=e.PINGO_101_LINK??"";
const email="limpieza101@example.invalid";
const app=express();
app.disable("x-powered-by");
app.use((_q,r,n)=>{r.set({"Cache-Control":"private, no-store","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff","X-Robots-Tag":"noindex, nofollow","Content-Security-Policy":"default-src 'none'; script-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"});n();});
app.get("/health",(_q,r)=>r.json({mode:scope&&Date.now()<scope.expiry?"session-check":"off",deviceTransport:false,realMail:false}));
if(scope){
  assertDisposable101Database(e);
  if(!/^[a-f0-9]{64}$/.test(cap)||e.RESEND_API_KEY||e.TWILIO_AUTH_TOKEN||e.SENDGRID_API_KEY||e.TTLOCK_CLIENT_SECRET)throw Error("PILOT_CONFIG_DENIED");
  Object.assign(e,{JWT_SECRET:randomBytes(48).toString("hex"),PINGO_MFA_OTP_PEPPER:randomBytes(48).toString("hex"),
    PINGO_MFA_MODE:"ENFORCE",PINGO_SESSION_MODE:"ENFORCE",ENABLE_DEV_AUTH:"false",CI:"false",
    PINGO_MFA_EMAIL_DELIVERY:"RESEND",RESEND_API_KEY:"re_synthetic_no_network"});
  let mailbox:{code:string;until:number}|undefined;
  // Replace the SDK transport in this process before importing any auth routes.
  // All methods backed by this POST transport fail except the one fake inbox.
  Resend.prototype.post=async function(path:string,data:any):Promise<any>{
    const code=String(data?.html??"").match(/>\s*(\d{6})\s*<\//)?.[1];
    if(path!=="/emails"||[].concat(data?.to??[]).join(",")!==email||!code||Date.now()>=scope.expiry)throw Error("PILOT_DELIVERY_DENIED");
    mailbox={code,until:Date.now()+5*60_000}; 
    return {data:{id:"isolated-lab"},error:null};
  };
  const { PrismaClient }=await import("@prisma/client");
  const {authRouter}=await import("../routes/auth.routes.js");
  const {requireAuth}=await import("../middleware/requireAuth.js");
  const {hashOpaqueToken}=await import("./mfa-core.js");
  const service=await import("../services/cleaner-account.service.js");
  const db=new PrismaClient();
  const {activation}=await prepareEphemeral101(db,{organization:scope.organization,person:scope.person,property:scope.property,confirmation:scope.confirmation},email,service,e);

  const browser=randomBytes(32).toString("hex");
  let redeemed=false;
  const matches=(value:string,expected:string)=>/^[a-f0-9]{64}$/.test(value)&&timingSafeEqual(Buffer.from(value),Buffer.from(expected));
  const isInvited=(req:express.Request)=>matches(req.get("cookie")?.match(/(?:^|;\s*)__Host-pgo101=([a-f0-9]{64})(?=;|$)/)?.[1]??"",browser);
  app.use((q,r,n)=>{if(Date.now()>=scope.expiry||q.get("host")!==scope.host)return r.sendStatus(404);n();});
  app.get("/",(q,r)=>{if(isInvited(q))return r.redirect("/activar");r.type("html").send('<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Pin&Go · prueba privada</title><h1>Prueba de inicio de sesión</h1><button type="button" id="open" disabled>Abrir la prueba</button><p id="notice"></p><script src="/entrada.js" defer></script></html>');});
  app.get("/entrada.js",(_q,r)=>r.type("js").send(`(()=>{const key=location.hash.slice(1);history.replaceState(null,"",location.pathname);const btn=document.querySelector("#open"), notice=document.querySelector("#notice");if(!/^[a-f0-9]{64}$/.test(key)){notice.textContent="Abre el enlace privado de la prueba.";return}btn.disabled=false;btn.addEventListener("click",async()=>{btn.disabled=true;try{const r=await fetch("/entrada",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({key})});if(!r.ok)throw Error();location.replace("/activar");}catch{notice.textContent="Enlace no disponible o ya utilizado."}})})();`));
  app.post("/entrada",express.json({limit:"1kb"}),(q,r)=>{
    if(q.get("origin")!==scope.origin||redeemed||typeof q.body?.key!=="string"||!matches(q.body.key,cap))return r.sendStatus(404);
    redeemed=true;
    r.cookie("__Host-pgo101",browser,{httpOnly:true,secure:true,path:"/",sameSite:"strict",maxAge:scope.expiry-Date.now()}).sendStatus(204);
  });
  app.use((q,r,n)=>{if(!isInvited(q))return r.sendStatus(404);n();});
  app.get("/buzon",(_q,r)=>{
    const code=mailbox&&mailbox.until>Date.now()?mailbox.code:null;
    r.type("html").send('<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Buzón ficticio</title><h1>Buzón de prueba</h1><p>'+(code?`<strong>${code}</strong>. Regresa a la pestaña de inicio de sesión e introduce este código.`:"No hay un código vigente. Vuelve a iniciar sesión.")+'</p><p>No es un PIN de puerta y no se envió por correo.</p></html>');
  });
  const native=bindHostedNative({db,authRouter,requireAuth,hashOpaqueToken,email,...service});
  app.use(createHostedPortal({express,env:e,js:readFileSync(new URL("./portal-client.js",import.meta.url),"utf8"),
    loadNative:s=>({...native(s),privateToken:activation})}));
  setTimeout(()=>{mailbox=undefined;server.close();server.closeAllConnections();},scope.expiry-Date.now()).unref();
}
app.use((_q,r)=>r.sendStatus(404));
const server=e.LOCAL_PILOT_TLS_CERT&&e.LOCAL_PILOT_TLS_KEY
  ?createServer({cert:readFileSync(e.LOCAL_PILOT_TLS_CERT),key:readFileSync(e.LOCAL_PILOT_TLS_KEY)},app).listen(Number(e.PORT), "127.0.0.1")
  :app.listen(Number(e.PORT??"8080"),"0.0.0.0");
server.on("listening",()=>console.log(scope?"PILOT_IPHONE_SESSION_READY":"PILOT_IPHONE_SESSION_OFF"));
PILOT_FILE_END
cat > src/auth/prepare-ephemeral-101.ts <<'PILOT_FILE_END'
import type { PrismaClient } from "@prisma/client";

type Scope={organization:string;person:string;property:string;confirmation:string};
type Services={
  requestCleanerAccount(db:PrismaClient,organizationId:string,staffId:string,email:string):Promise<unknown>;
  issueCleanerActivation(db:PrismaClient,confirmationId:string):Promise<string|null|undefined>;
};

export function assertDisposable101Database(env:Readonly<Record<string,string|undefined>>){
  if(env.PINGO_101_EPHEMERAL_DATABASE!=="YES") throw Error("PILOT_DISPOSABLE_DATABASE_REQUIRED");
  const url=new URL(env.DATABASE_URL??"");
  if(!/^postgres(?:ql)?:$/.test(url.protocol) || url.hostname!=="127.0.0.1" || url.username!=="pingo_lab" ||
    url.pathname!=="/cleaner_account_test" || !/^[1-9]\d{0,4}$/.test(url.port) || url.search || url.hash || url.password) {
    throw Error("PILOT_DISPOSABLE_DATABASE_REQUIRED");
  }
}

/** Seeder for a new container-local database only. No mail, guest data, lock or PIN. */
export async function prepareEphemeral101(db:PrismaClient,scope:Scope,email:string, services:Services,
  env:Readonly<Record<string,string|undefined>>,at=new Date()){
  assertDisposable101Database(env);
  if(!Number.isFinite(+at)||!/^[a-z0-9_.-]+@example\.invalid$/.test(email)||
    Object.values(scope).some(id=>!/^lab101-[a-z0-9-]{3,60}$/.test(id))) throw Error("PILOT_SYNTHETIC_SCOPE_REQUIRED");
  // A brand-new isolated database is part of the safety boundary. In
  // particular, never rebind an existing user, property, assignment or door.
  await db.$transaction(async tx=>{
    const occupied=await Promise.all([tx.organization.count(),tx.dashboardUser.count(),tx.reservation.count(),tx.lock.count()]);
    if(occupied.some(n=>n!==0))throw Error("PILOT_DATABASE_IS_NOT_EMPTY");
    await tx.organization.create({data:{id:scope.organization,name:"Laboratorio privado 101"}});
    await tx.property.create({data:{id:scope.property,organizationId:scope.organization,name:"Villa Collores · prueba 101",timezone:"America/Puerto_Rico"}});
    await tx.staffMember.create({data:{id:scope.person,organizationId:scope.organization,fullName:"Cuenta de prueba 101",preferredLanguage:"es"}});
    const r=await tx.reservation.create({data:{id:scope.confirmation,propertyId:scope.property,guestName:"Reserva ficticia",status:"ACTIVE",
      checkIn:new Date(+at-60*60_000),checkOut:new Date(+at+60*60_000)}});
    await tx.cleaningConfirmation.create({data:{id:scope.confirmation,propertyId:scope.property,reservationId:r.id,
      staffMemberId:scope.person,status:"PENDING",token:"fixture-"+scope.confirmation}});
    await tx.cleaningWork.create({data:{confirmationId:scope.confirmation,reservationId:r.id,staffMemberId:scope.person,
      propertyId:scope.property,scheduledStartAt:new Date(+at+90*60_000),durationCommitmentMinutes:60,
      startConfirmationGraceMinutes:30,followupGraceMinutes:15}});
  },{isolationLevel:"Serializable"});
  await services.requestCleanerAccount(db,scope.organization,scope.person,email);
  const activation=await services.issueCleanerActivation(db,scope.confirmation);
  if(!activation || !/^[a-f0-9]{48}$/.test(activation))throw Error("PILOT_INVITATION_NOT_PREPARED");
  // Caller may send only through an approved private handoff; never log this.
  return {activation};
}
PILOT_FILE_END
cat > src/auth/portal-web.mjs <<'PILOT_FILE_END'
const shell=(body,script=false)=>`<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Pin&Go · Mis limpiezas</title><main>${body}</main>${script?'<script src="/portal.js" defer></script>':''}</html>`;
export function pilotInviteUrl(origin,token){
 const u=new URL(origin);
 if(u.protocol!=="https:"||u.origin!==origin||!/^([a-f0-9]{48})$/.test(token))throw Error("PILOT_INVITE_CONFIGURATION");
 return new URL("/activar/"+token,origin).href;
}
export function mountPilotWeb({app,express,origin,activation,js,privateToken}){
 pilotInviteUrl(origin,"0".repeat(48));
 const host=new URL(origin).host;
 const guard=(req,res,next)=>{
   res.set({"Cache-Control":"private, no-store","Referrer-Policy":(req.path==="/activar"||req.path.startsWith("/activar/"))?"same-origin":"no-referrer","X-Content-Type-Options":"nosniff","Content-Security-Policy":"default-src 'none'; script-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"});
   if(req.get("host")!==host||(req.method==="POST"&&req.get("origin")!==origin))return res.sendStatus(404);
   next();
 };
 const tokenOf=req=>privateToken??(/^[a-f0-9]{48}$/.test(req.params.token)?req.params.token:null);
 app.get(privateToken?"/activar":"/activar/:token",guard,async(req,res)=>{
   try{const token=tokenOf(req);if(!token||!await activation.preview(token))return privateToken?res.redirect("/login"):res.sendStatus(410);
   if(privateToken)return res.send(shell('<h1>Activar cuenta de prueba</h1><form id="activation" method="post" action="/activar"><fieldset disabled><label>Correo <input type="email" name="email" value="limpieza101@example.invalid" readonly autocomplete="username" required></label><label>Contraseña nueva <input type="password" name="password" autocomplete="new-password" minlength="12" maxlength="128" required></label><button>Activar cuenta</button></fieldset></form><p role="status" id="notice">Cargando acceso seguro…</p><noscript>Activa JavaScript para continuar.</noscript>',true));
   res.send(shell('<h1>Activar cuenta de prueba</h1><form method="post"><label>Correo <input type="email" name="email" autocomplete="username" required></label><label>Contraseña nueva <input type="password" name="password" autocomplete="new-password" minlength="12" maxlength="128" required></label><button>Activar cuenta</button></form>'));
   }catch{return res.sendStatus(410);}
 });
 app.post(privateToken?"/activar":"/activar/:token",guard,express.urlencoded({extended:false,limit:"3kb"}),async(req,res)=>{
   try{const token=tokenOf(req);
   if(!token||typeof req.body.email!=="string"||typeof req.body.password!=="string"||!await activation.consume(token,req.body.email,req.body.password))return res.sendStatus(410);
   res.send(shell('<h1>Cuenta activada</h1><a href="/login">Entrar a Mis limpiezas</a>'));
   }catch{return res.sendStatus(410);}
 });
 app.get("/login",guard,(_req,res)=>res.send(shell('<h1>Iniciar sesión</h1><form id="login" method="post" action="/auth/login"><fieldset disabled><label>Correo <input type="email" name="email" autocomplete="username" required></label><label>Contraseña <input type="password" name="password" autocomplete="current-password" maxlength="128" required></label><button>Continuar</button></fieldset></form><form id="mfa" method="post" action="/auth/mfa/verify" hidden><fieldset disabled><label>Código de verificación <input name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required></label><button>Verificar</button></fieldset></form><p id="lab-mail" hidden><a href="/buzon" target="_blank" rel="noopener">Ver código de prueba en otra pestaña</a></p><p><button type="button" id="resend" hidden disabled>Reenviar código</button> <button type="button" id="restart" hidden disabled>Volver a iniciar sesión</button></p><p role="status" id="notice">Cargando acceso seguro…</p><noscript>Activa JavaScript para iniciar sesión de forma segura.</noscript>',true)));
 app.get("/mis-limpiezas",guard,(_req,res)=>res.send(shell('<h1>Mis limpiezas</h1><p role="status" id="notice">Cargando…</p><ul id="jobs"></ul>',true)));
 app.get("/portal.js",guard,(_req,res)=>res.type("text/javascript").send(js));
}
PILOT_FILE_END
cat > src/auth/portal-client.js <<'PILOT_FILE_END'
"use strict";
(async()=>{
 const activation=document.querySelector("#activation");
 if(activation){
   const group=activation.querySelector("fieldset"), notice=document.querySelector("#notice");
   let busy=false;
   activation.addEventListener("submit",async event=>{
     event.preventDefault();
     if(busy)return;
     const data=new URLSearchParams(new FormData(activation));
     busy=true;group.disabled=true;notice.textContent="Activando cuenta…";
     try{
       const response=await fetch("/activar",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded;charset=UTF-8"},body:data,credentials:"same-origin",redirect:"error",referrerPolicy:"same-origin"});
       if(!response.ok)throw Error("ACTIVATION_FAILED");
       activation.reset();location.replace("/login");
     }catch{
       notice.textContent="No se pudo activar la cuenta. Revisa la contraseña y vuelve a intentarlo.";
       group.disabled=false;busy=false;
     }
   });
   group.disabled=false;notice.textContent="Crea una contraseña de al menos 12 caracteres solo para esta prueba.";
   return;
 }
 const login=document.querySelector("#login"), mfa=document.querySelector("#mfa"), notice=document.querySelector("#notice");
 const post=async(path,body)=>{
   const r=await fetch(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body),credentials:"same-origin",redirect:"error"});
   const result=await r.json().catch(()=>({}));
   if(!r.ok)throw Object.assign(Error("REQUEST_FAILED"),{status:r.status,retryAfter:result.retryAfterSeconds});
   return result;
 };
 const load=async path=>{
   const r=await fetch(path,{credentials:"same-origin",cache:"no-store",redirect:"error"});
   if(!r.ok)throw Error("REQUEST_FAILED");
   return r.json();
 };
 if(!login){
   try{
     const status=await load("/auth/me");
     if(status.user?.role!=="CLEANER")throw Error("SESSION_REQUIRED");
     const {jobs}=await load("/api/cleaner/cleanings");
     if(!Array.isArray(jobs)||jobs.length!==1)throw Error("ONE_JOB_REQUIRED");
     const li=document.createElement("li");li.textContent=jobs[0].label;document.querySelector("#jobs").append(li);
     notice.textContent="";
   }catch{notice.textContent="No fue posible cargar tu limpieza.";}
   return;
 }

 const resend=document.querySelector("#resend"), restart=document.querySelector("#restart");
 const pending="pingo-101-verification-pending";
 // Only a yes/no navigation hint; credentials and challenge stay in memory.
 function hint(write){
   try {
     if(write===true)sessionStorage.setItem(pending,"yes");
     else if(write===false)sessionStorage.removeItem(pending);
     else return sessionStorage.getItem(pending)==="yes";
   } catch { /* Privacy mode may disable storage */ }
   return false;
 }
 let token=null,expires=0,resendAt=0,busy=false;
 const controls=()=>{
   const current=Boolean(token), expired=current && Date.now()>=expires;
   login.hidden=current; mfa.hidden=!current||expired; resend.hidden=!current||expired; restart.hidden=!current;
   document.querySelector("#lab-mail").hidden=!current||expired;
   login.querySelector("fieldset").disabled=current||busy;
   mfa.querySelector("fieldset").disabled=!current||expired||busy;
   const seconds=Math.max(0,Math.ceil((resendAt-Date.now())/1000));
   resend.disabled=!current||expired||busy||seconds>0;
   resend.textContent=seconds && current ? `Reenviar código (${seconds} s)` : "Reenviar código";
   restart.disabled=busy;
   if(expired&&!busy){
     mfa.reset();
     notice.textContent="El código venció. Vuelve a iniciar sesión para recibir uno nuevo.";
   }
 };
 const displayChallenge=state=>{
   const limit=Date.parse(state.expiresAt);
   if(!state.mfaRequired||typeof state.challengeToken!=="string"||!state.challengeToken||!Number.isFinite(limit)||limit<=Date.now())
     throw Error("MFA_REQUIRED");
   token=state.challengeToken;expires=limit;
   const delay=Number(state.resendAfterSeconds);
   resendAt=Date.now()+(Number.isFinite(delay)&&delay>=0&&delay<=600 ? delay:60)*1000;
   hint(true); login.reset();mfa.reset();
 };
 const submit=(form,fn)=>{
   form.addEventListener("submit",async event=>{
     event.preventDefault();
     if(busy)return;
     const data=new FormData(form);
     busy=true;controls();notice.textContent="";
     try{await fn(data);}catch(e){
       if(e.status===410 && token)expires=0;
       else notice.textContent="No se pudo verificar. Revisa los datos e inténtalo de nuevo.";
     }finally{busy=false;controls();}
   });
 };
 submit(login,async data=>{
   if(token)return;
   displayChallenge(await post("/auth/login",{email:data.get("email"),password:data.get("password")}));
   notice.textContent="Escribe el código de verificación del correo.";
 });
 submit(mfa,async data=>{
   if(!token||Date.now()>=expires)return;
   const state=await post("/auth/mfa/verify",{challengeToken:token,code:data.get("code")});
   if(state.user?.role!=="CLEANER")throw Error("CLEANER_REQUIRED");
   mfa.reset();token=null;hint(false);location.replace("/mis-limpiezas");
 });
 resend.addEventListener("click",async()=>{
   if(busy||!token||Date.now()>=expires||Date.now()<resendAt)return;
   busy=true;controls();notice.textContent="";
   try{
     displayChallenge(await post("/auth/mfa/resend",{challengeToken:token}));
     notice.textContent="Usa el código más reciente de tu correo.";
   }catch(e){
     if(e.status===410)expires=0;
     else if(e.status===429){
       const n=Number(e.retryAfter);
       resendAt=Date.now()+(Number.isFinite(n)&&n>0&&n<=600 ? n:60)*1000;
       notice.textContent="Espera antes de pedir otro código.";
     }else notice.textContent="No se pudo reenviar el código.";
   }finally{busy=false;controls();}
 });
 restart.addEventListener("click",()=>{
   if(busy)return;
   mfa.reset();login.reset();token=null;expires=0;resendAt=0;hint(false);
   notice.textContent="Inicia sesión para recibir un código nuevo.";
   controls();
 });
 notice.textContent=hint() ? "La verificación anterior se interrumpió. Inicia sesión de nuevo para recibir otro código." : "";
 controls();
 setInterval(()=>{if(token)controls();},500);
})();
PILOT_FILE_END
cat > src/auth/hosted-portal.mjs <<'PILOT_FILE_END'
import { mountPilotWeb } from "./portal-web.mjs";
import { createPilotLogin } from "./login.mjs";

const lab={
 project:"0aabf62e-9ec6-49ae-9eaa-72e865a11987",
 environment:"bbc2c009-b4a8-4f8e-bf8c-3798396399b4",
 service:"pingo-101-iphone-login",
};
const paths=new Set(["/auth/login","/auth/mfa/verify","/auth/mfa/resend"]);
export function resolveHostedScope(env,now=Date.now()){
 if((env.PINGO_PORTAL_MODE??"OFF")==="OFF")return null;
 if(env.PINGO_PORTAL_MODE!=="SESSION_CHECK"||env.RAILWAY_PROJECT_ID!==lab.project||
    env.RAILWAY_ENVIRONMENT_ID!==lab.environment||env.RAILWAY_SERVICE_NAME!==lab.service||
    env.PINGO_PORTAL_DELIVERY!=="SIMULATED")throw Error("PILOT_SCOPE_DENIED");
 const host=env.RAILWAY_PUBLIC_DOMAIN??"";
 const origin=env.PINGO_PORTAL_ORIGIN;
 if(!/^[a-z0-9-]+\.up\.railway\.app$/.test(host)||origin!=="https://"+host||
    host==="dashboard-multiroom-laboratorio.up.railway.app")throw Error("PILOT_ORIGIN_DENIED");
 const expiry=Date.parse(env.PINGO_PORTAL_EXPIRES_AT??"");
 if(!Number.isFinite(expiry)||expiry<=now||expiry-now>120*60_000)throw Error("PILOT_WINDOW_DENIED");
 const ids=["ORGANIZATION","STAFF","PROPERTY","CONFIRMATION"].map(key=>env["PINGO_PORTAL_"+key]);
 if(ids.some(id=>!/^[A-Za-z0-9_-]{8,100}$/.test(id??"")))throw Error("PILOT_SUBJECT_DENIED");
 const [organization,person,property,confirmation]=ids;
 return {origin,host,expiry,organization,person,property,confirmation};
}
export function createHostedPortal({express,env,js,clock=Date.now,loadNative}){
 const app=express();app.disable("x-powered-by");
 const scope=resolveHostedScope(env,clock());
 app.use((_req,res,next)=>{res.set("Cache-Control","private, no-store");next();});
 app.get("/health",(_req,res)=>res.json({status:scope&&clock()<scope.expiry?"session-check":"disabled",deviceTransport:false}));
 if(!scope){
   app.use((_req,res)=>res.sendStatus(404));
   return app;
 }
 const native=loadNative(scope);
 app.use((req,res,next)=>{
   if(clock()>=scope.expiry||req.get("host")!==scope.host)return res.sendStatus(404);
   next();
 });
 mountPilotWeb({app,express,origin:scope.origin,js,activation:native.activation,privateToken:native.privateToken});
 app.post([...paths],async(req,res,next)=>{
   if(!paths.has(req.path))return res.sendStatus(404);
   try{
     const subject=await native.loadBoundCleaner(scope);
     if(!subject)return res.sendStatus(401);
     return createPilotLogin({express,mode:"SESSION_CHECK",origin:scope.origin,
       account:{user:subject.id,organization:scope.organization,person:scope.person},
       loadCleaner:()=>native.loadBoundCleaner(scope),loadMfaChallenge:native.loadMfaChallenge,
       hashChallenge:native.hashChallenge,authRouter:native.authRouter})(req,res,next);
   }catch{return res.sendStatus(503);}
 });
 function withinScope(req,res,next){
   native.requireAuth(req,res,async()=>{
     try{
       const u=req.user;
       const current=await native.loadBoundCleaner(scope);
       if(!u||!current||u.id!==current.id||u.orgId!==scope.organization||u.role!=="CLEANER")return res.sendStatus(404);
       next();
     }catch{return res.sendStatus(503);}
   });
 }
 app.get("/auth/me",withinScope,(_req,res)=>res.json({user:{role:"CLEANER"}}));
 app.get("/api/cleaner/cleanings",withinScope,async(req,res)=>{
   try{
     const row=await native.loadBoundWork(scope,req.user.id);
     if(!row||row.propertyId!==scope.property||row.confirmationId!==scope.confirmation||row.staffMemberId!==scope.person)
       return res.sendStatus(404);
     return res.json({jobs:[{label:"Villa Collores · 101 · Limpieza de prueba"}]});
   }catch{return res.sendStatus(503);}
 });
 app.use((_req,res)=>res.sendStatus(404));
 return app;
}
PILOT_FILE_END
cat > src/auth/hosted-native.mjs <<'PILOT_FILE_END'
export function bindHostedNative({db,authRouter,requireAuth,hashOpaqueToken,loadCleanerActivation,activateCleanerAccount,email,clock=()=>new Date()}){
 if(typeof email!=="string"||!/^[-a-z0-9_.]+@example\.invalid$/.test(email))throw Error("PILOT_SYNTHETIC_ACCOUNT_REQUIRED");
 return scope=>{
   async function loadBoundCleaner(){
     const staff=await db.staffMember.findFirst({where:{id:scope.person,organizationId:scope.organization,isActive:true},
       select:{dashboardUserId:true}});
     if(!staff?.dashboardUserId)return null;
     const user=await db.dashboardUser.findFirst({where:{id:staff.dashboardUserId,email,organizationId:scope.organization,role:"CLEANER",isActive:true},
       select:{id:true,email:true,role:true,organizationId:true,isActive:true}});
     return user?{...user,activePerson:scope.person}:null;
   }
   async function preview(token){
     const a=await loadCleanerActivation(db,token,clock());
     if(!a||a.staffMemberId!==scope.person||a.confirmationId!==scope.confirmation||a.email!==email||
       a.staffMember.organizationId!==scope.organization)return false;
     return Boolean(await db.cleaningConfirmation.findFirst({where:{id:scope.confirmation,staffMemberId:scope.person,propertyId:scope.property},select:{id:true}}));
   }
   return {
     authRouter,requireAuth,hashChallenge:hashOpaqueToken,loadBoundCleaner,
     async loadMfaChallenge(hash){
       const who=await loadBoundCleaner();
       if(!who)return null;
       const c=await db.mfaChallenge.findFirst({where:{challengeTokenHash:hash,userId:who.id},select:{userId:true}});
       return c?{...c,organizationId:scope.organization}:null;
     },
     activation:{
       preview,
       async consume(token,submittedEmail,password){
         if(submittedEmail.trim().toLowerCase()!==email||!await preview(token))return false;
         return (await activateCleanerAccount(db,token,email,password,clock())).activated===true;
       }
     },
     async loadBoundWork(_scope,userId){
       return db.$transaction(async tx=>{
         const person=await tx.staffMember.findFirst({where:{id:scope.person,dashboardUserId:userId,organizationId:scope.organization,isActive:true},select:{id:true}});
         const property=await tx.property.findFirst({where:{id:scope.property,organizationId:scope.organization},select:{id:true}});
         if(!person||!property)return null;
         return tx.cleaningWork.findFirst({where:{confirmationId:scope.confirmation,staffMemberId:person.id,propertyId:property.id,cancelledAt:null,supersededAt:null},
           select:{confirmationId:true,staffMemberId:true,propertyId:true}});
       },{isolationLevel:"RepeatableRead"});
     },
   };
 };
}
PILOT_FILE_END
cat > src/auth/login.mjs <<'PILOT_FILE_END'
// Adapter to the first-party Pin&Go auth router. It does not check passwords
// itself, mint sessions, send mail itself, or change the normal MFA policy.
export function createPilotLogin({express,mode,origin,account,loadCleaner,loadMfaChallenge,hashChallenge,authRouter}){
 if(mode!=="SESSION_CHECK")throw Error("PILOT_AUTH_DISABLED");
 const u=new URL(origin);
 if(u.protocol!=="https:"||u.origin!==origin)throw Error("PILOT_AUTH_ORIGIN_INVALID");
 if(!account?.user||!account?.organization||!account?.person)throw Error("PILOT_AUTH_SUBJECT_REQUIRED");
 const router=express.Router();
 const allowed=new Set(["/auth/login","/auth/mfa/verify","/auth/mfa/resend"]);
 const norm=v=>typeof v==="string"?v.trim().toLowerCase():"";
 router.use((req,res,next)=>{
   res.setHeader("Cache-Control","private, no-store");
   res.setHeader("Referrer-Policy","no-referrer");
   if(req.method!=="POST"||!allowed.has(req.path)||req.get("host")!==u.host||
      req.get("origin")!==origin||!req.is("json"))return res.status(404).json({error:"PILOT_SIGN_IN_NOT_AVAILABLE"});
   return next();
 });
 router.use(express.json({limit:"3kb",strict:true}));
 router.use(async (req,res,next)=>{
   try{
     const subject=await loadCleaner(account.user);
     if(!subject||subject.id!==account.user||subject.organizationId!==account.organization||
       subject.role!=="CLEANER"||!subject.isActive||subject.activePerson!==account.person)
        return res.status(401).json({error:"PILOT_SIGN_IN_NOT_AVAILABLE"});
     // A dedicated Web-only test cannot bypass MFA by bringing trust from an
     // unrelated browser, or route normal Pin&Go users into this test.
     for(const k of ["cookie","authorization","x-pin-go-client","x-pin-go-trusted-device",
       "x-pin-go-session-renewal","x-pin-go-brand-hostname","x-forwarded-host"]) delete req.headers[k];
     const body=req.body;
     if(req.path==="/auth/login"){
       if(norm(body?.email)!==norm(subject.email)||typeof body?.password!=="string"||
          body.password.length===0||body.password.length>128)
          return res.status(401).json({error:"PILOT_SIGN_IN_NOT_AVAILABLE"});
       req.body={email:norm(subject.email),password:body.password};
     } else {
       const token=typeof body?.challengeToken==="string"?body.challengeToken.trim():"";
       if(!token||token.length>200)return res.status(401).json({error:"PILOT_SIGN_IN_NOT_AVAILABLE"});
       const c=await loadMfaChallenge(hashChallenge(token));
       if(!c||c.userId!==account.user||c.organizationId!==account.organization)
          return res.status(401).json({error:"PILOT_SIGN_IN_NOT_AVAILABLE"});
       if(req.path==="/auth/mfa/verify"&&(typeof body?.code!=="string"||!/^\d{6}$/.test(body.code.trim())))
          return res.status(401).json({error:"PILOT_SIGN_IN_NOT_AVAILABLE"});
       req.body=req.path.endsWith("/verify")?{challengeToken:token,code:body.code.trim(),trustDevice:false}:{challengeToken:token};
     }
     // Keep the native HttpOnly cookie on this exact site, never on a parent
     // domain and never available to cross-site JS or in a response body.
     const set=res.setHeader.bind(res);
     res.setHeader=(name,value)=>{
       if(name.toLowerCase()!=="set-cookie")return set(name,value);
       const cookies=(Array.isArray(value)?value:[String(value)]).map(v=>String(v))
         .filter(v=>/;\s*HttpOnly(?:;|$)/i.test(v))
         .map(v=>v.replace(/;\s*Domain=[^;]+/gi,"").replace(/;\s*SameSite=[^;]+/gi,"")
             .replace(/;\s*Secure(?:;|$)/gi,m=>m.endsWith(";")?";":"")+"; Secure; SameSite=Strict");
       if(cookies.length)return set(name,cookies);
       return res;
     };
     return next();
   }catch{
     return res.status(503).json({error:"PILOT_SIGN_IN_UNAVAILABLE"});
   }
 });
 router.use(authRouter);
 return router;
}
PILOT_FILE_END
export NODE_ENV=production PINGO_101_EPHEMERAL_DATABASE=YES
export PINGO_PORTAL_ORGANIZATION=lab101-org PINGO_PORTAL_STAFF=lab101-cleaner PINGO_PORTAL_PROPERTY=lab101-property PINGO_PORTAL_CONFIRMATION=lab101-work
node --import tsx src/auth/iphone.ts &
web_pid=$!
wait "$web_pid"
