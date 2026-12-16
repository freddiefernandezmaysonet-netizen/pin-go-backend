"use strict";
(async()=>{
 const login=document.querySelector("#login");
 const mfa=document.querySelector("#mfa");
 const notice=document.querySelector("#notice");
 const post=async(path,body)=>{
   const r=await fetch(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body),credentials:"same-origin",redirect:"error"});
   if(!r.ok)throw Error("REQUEST_FAILED");
   return r.json();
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
     const li=document.createElement("li"); li.textContent=jobs[0].label; document.querySelector("#jobs").append(li);
     notice.textContent="";
   }catch{notice.textContent="No fue posible cargar tu limpieza.";}
   return;
 }
 let challengeToken=null;
 const submit=(form,fn)=>{
   form.addEventListener("submit",async event=>{
     event.preventDefault();
     const button=form.querySelector("button");button.disabled=true;
     notice.textContent="";
     try{await fn(new FormData(form));}catch{notice.textContent="No se pudo verificar. Revisa los datos e inténtalo de nuevo.";}
     finally{button.disabled=false;}
   });
 };
 submit(login,async data=>{
   const state=await post("/auth/login",{email:data.get("email"),password:data.get("password")});
   if(!state.mfaRequired||typeof state.challengeToken!=="string")throw Error("MFA_REQUIRED");
   login.reset();challengeToken=state.challengeToken;login.hidden=true;mfa.hidden=false;mfa.elements.code.focus();
 });
 submit(mfa,async data=>{
   const state=await post("/auth/mfa/verify",{challengeToken,code:data.get("code")});
   if(state.user?.role!=="CLEANER")throw Error("CLEANER_REQUIRED");
   mfa.reset();challengeToken=null;location.assign("/mis-limpiezas");
 });
})();
