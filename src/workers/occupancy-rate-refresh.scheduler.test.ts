import test from "node:test";
import assert from "node:assert/strict";
import {createOccupancyRefreshScheduler,OCCUPANCY_REFRESH_INTERVAL_MS,occupancyRefreshWorkerEnabled} from "./occupancy-rate-refresh.scheduler";
import {readFileSync} from "node:fs";
import {spawn} from "node:child_process";

test("scheduler starts immediately, retains sixty-second cadence and avoids overlapping refreshes", async () => {
 let tick:()=>void=()=>{};
 let timers=0,cleared=0,discoveries=0,calls=0,released!:()=>void;
 const wait=new Promise<void>(r=>{released=r});
 const s=createOccupancyRefreshScheduler({
  discover:async()=>{discoveries++;return ["a"]},
  refresh:async()=>{calls++;await wait;return "queued"},
  log:()=>{},error:()=>{},
  setIntervalFn:((cb:()=>void,ms:number)=>{assert.equal(ms,60000);timers++;tick=cb;return 1}) as any,
  clearIntervalFn:(()=>{cleared++}) as any,
 });
 s.start();s.start();tick();tick();
 await Promise.resolve();await Promise.resolve();
 assert.equal(discoveries,1);assert.equal(calls,1);assert.equal(timers,1);
 assert.equal(OCCUPANCY_REFRESH_INTERVAL_MS,60000);
 released();await s.runOnce();
 await s.runOnce();assert.equal(calls,2);
 await s.stop();tick();await s.runOnce();assert.equal(calls,2);assert.equal(cleared,1);
});
test("per-property failure does not interrupt other properties or future cycles; stop waits for active work",async()=>{
 let calls:string[]=[];let errors:string[]=[];let release!:()=>void;let stopped=false;
 const gate=new Promise<void>(r=>{release=r});
 const s=createOccupancyRefreshScheduler({
  discover:async()=>["bad","slow","later"],
  refresh:async id=>{calls.push(id);if(id==="bad")throw Error("fixture");if(id==="slow")await gate;return "unchanged"},
  log:()=>{},error:m=>errors.push(m),
 });
 const run=s.runOnce();for(let i=0;i<5;i++)await Promise.resolve();
 assert.deepEqual(calls,["bad","slow"]);assert.equal(errors.length,1);
 const stopping=s.stop().then(()=>{stopped=true});await Promise.resolve();assert.equal(stopped,false);
 release();await run;await stopping;assert.ok(stopped);assert.deepEqual(calls,["bad","slow"]);
});
test("pricing entry calls only existing occupancy producer, never Tuya or certified dispatcher",()=>{
 const pricing=readFileSync("src/workers/occupancy-rate-refresh.worker.ts","utf8");
 assert.match(pricing,/occupancyRefreshIds/);assert.match(pricing,/refreshOccupancyRates/);
 assert.doesNotMatch(pricing,/runAutomation|tuya|channex-ari-dispatch/);
 // The companion Tuya entry must never schedule or invoke the price producer.
 const tuya=readFileSync("src/workers/automation.worker.ts","utf8");
 assert.doesNotMatch(tuya,/occupancy-rate-refresh|refreshOccupancyRates|occupancyRefreshIds|refreshRates\s*\(/);
});

test("worker gate is explicit, disabled by default, does not import the DB when off",async()=>{
  for(const value of [undefined,"","false","True","1"," true ","TRUE"]){
    assert.equal(occupancyRefreshWorkerEnabled({OCCUPANCY_RATE_WORKER_ENABLED:value}),false);
  }
  assert.equal(occupancyRefreshWorkerEnabled({OCCUPANCY_RATE_WORKER_ENABLED:"true"}),true);
  const child=spawn(process.execPath,["--import","tsx","src/workers/occupancy-rate-refresh.worker.ts"],{
    env:{PATH:process.env.PATH,HOME:process.env.HOME,OCCUPANCY_RATE_WORKER_ENABLED:"false",DATABASE_URL:"postgresql://invalid:invalid@127.0.0.1:1/no_database"},
    stdio:["ignore","pipe","pipe"]
  });
  try {
    const seen=await new Promise<string>((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error("disabled worker startup not observed")),5000);
      child.stdout.on("data",x=>{if(String(x).includes("disabled; no database or rate work")){clearTimeout(timer);resolve(String(x));}});
      child.once("error",e=>{clearTimeout(timer);reject(e)});
      child.once("exit",code=>{clearTimeout(timer);reject(Error("early exit "+code))});
    });
    assert.match(seen,/disabled; no database or rate work/);
    assert.equal(child.exitCode,null);
  }finally{child.kill("SIGTERM");await new Promise<void>(r=>child.once("close",()=>r()));}
});

test("first two complete cycles have anonymous counts even with no rate changes or a failure",async()=>{
 const summaries:any[]=[];
 const s=createOccupancyRefreshScheduler({
   discover:async()=>["private-property-a","private-property-b","private-property-c","private-property-d"],
   refresh:async id=>{if(id.endsWith("-a"))return "unchanged";if(id.endsWith("-b"))return "busy";if(id.endsWith("-d"))return "no_channel";throw Error("fixture")},
   log:message=>{if(message.startsWith("occupancy cycle completed ")){assert.doesNotMatch(message,/private-property/);summaries.push(JSON.parse(message.slice("occupancy cycle completed ".length)))}},
   error:()=>{},
 });
 await s.runOnce();await s.runOnce();await s.runOnce();
 assert.equal(summaries.length,2);
 assert.deepEqual(summaries[0],{cycle:1,discovered:4,checked:4,queued:0,unchanged:1,disabled:0,no_channel:1,busy:1,failed:1,other:0});
 assert.equal(summaries[1].cycle,2);
 await s.stop();
});
