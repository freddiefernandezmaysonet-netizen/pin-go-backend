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
