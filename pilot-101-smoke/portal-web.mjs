const shell=(body,script=false)=>`<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Pin&Go · Mis limpiezas</title><main>${body}</main>${script?'<script src="/portal.js" defer></script>':''}</html>`;
export function pilotInviteUrl(origin,token){
 const u=new URL(origin);
 if(u.protocol!=="https:"||u.origin!==origin||!/^([a-f0-9]{48})$/.test(token))throw Error("PILOT_INVITE_CONFIGURATION");
 return new URL("/activar/"+token,origin).href;
}
export function mountPilotWeb({app,express,origin,activation,js}){
 pilotInviteUrl(origin,"0".repeat(48));
 const host=new URL(origin).host;
 const guard=(req,res,next)=>{
   res.set({"Cache-Control":"private, no-store","Referrer-Policy":req.path.startsWith("/activar/")?"same-origin":"no-referrer","X-Content-Type-Options":"nosniff","Content-Security-Policy":"default-src 'none'; script-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"});
   if(req.get("host")!==host||(req.method==="POST"&&req.get("origin")!==origin))return res.sendStatus(404);
   next();
 };
 const tokenOf=req=>/^[a-f0-9]{48}$/.test(req.params.token)?req.params.token:null;
 app.get("/activar/:token",guard,async(req,res)=>{
   try{const token=tokenOf(req);if(!token||!await activation.preview(token))return res.sendStatus(410);
   res.send(shell('<h1>Activar cuenta de prueba</h1><form method="post"><label>Correo <input type="email" name="email" autocomplete="username" required></label><label>Contraseña nueva <input type="password" name="password" autocomplete="new-password" minlength="12" maxlength="128" required></label><button>Activar cuenta</button></form>'));
   }catch{return res.sendStatus(410);}
 });
 app.post("/activar/:token",guard,express.urlencoded({extended:false,limit:"3kb"}),async(req,res)=>{
   try{const token=tokenOf(req);
   if(!token||typeof req.body.email!=="string"||typeof req.body.password!=="string"||!await activation.consume(token,req.body.email,req.body.password))return res.sendStatus(410);
   res.send(shell('<h1>Cuenta activada</h1><a href="/login">Entrar a Mis limpiezas</a>'));
   }catch{return res.sendStatus(410);}
 });
 app.get("/login",guard,(_req,res)=>res.send(shell('<h1>Iniciar sesión</h1><form id="login"><label>Correo <input type="email" name="email" autocomplete="username" required></label><label>Contraseña <input type="password" name="password" autocomplete="current-password" maxlength="128" required></label><button>Continuar</button></form><form id="mfa" hidden><label>Código de verificación <input name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required></label><button>Verificar</button></form><p role="status" id="notice"></p>',true)));
 app.get("/mis-limpiezas",guard,(_req,res)=>res.send(shell('<h1>Mis limpiezas</h1><p role="status" id="notice">Cargando…</p><ul id="jobs"></ul>',true)));
 app.get("/portal.js",guard,(_req,res)=>res.type("text/javascript").send(js));
}
