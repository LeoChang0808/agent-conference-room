// Synthetic proof only: intentionally stubborn child, no provider command, no token, no network.
// The container's own PID1 must bound child lifetime independently of a host Docker API.
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {performance} from "node:perf_hooks";

const RESERVE_MS=750;
if(process.env.AI_OFFICE_SYNTHETIC_LIFETIME!=="true"){
  console.log("in-container lifetime fixture disabled");process.exit(0);
}
assert.equal(process.pid,1,"fixture must be container PID1");
const duration=Number(process.env.SYNTHETIC_LIFETIME_MS),expires=Number(process.env.SYNTHETIC_EXPIRES_AT);
const wall=Date.now(),started=performance.now();
assert.ok(Number.isSafeInteger(duration)&&duration>=1500&&duration<=300000);
assert.ok(Number.isSafeInteger(expires)&&wall+duration<=expires);
const deadline=started+duration-RESERVE_MS;
// No argument from caller becomes a command; fixed synthetic child, intentionally ignores TERM.
const child=spawn(process.execPath,["-e","process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"],{stdio:"ignore"});
let reason="monotonic_deadline",stopping=false,forced=false,timer;
const stop=why=>{
  if(stopping)return;stopping=true;reason=why;child.kill("SIGTERM");
  timer=setTimeout(()=>{forced=true;child.kill("SIGKILL")},400);
};
const watch=setInterval(()=>{
 const now=Date.now();
 if(now<wall||now>=expires-RESERVE_MS)stop("expiry_or_rollback");
 else if(performance.now()>=deadline)stop("monotonic_deadline");
},20);
process.once("SIGTERM",()=>stop("parent_signal"));process.once("SIGINT",()=>stop("parent_signal"));
const result=await new Promise((ok,fail)=>{child.once("error",fail);child.once("close",(code,signal)=>ok({code,signal}));});
clearInterval(watch);clearTimeout(timer);
const elapsed=Math.round(performance.now()-started);
assert.ok(stopping&&forced&&result.signal==="SIGKILL");
assert.ok(elapsed<=duration,"child exceeded monotonic lifetime budget");
console.log(JSON.stringify({reason,forced,signal:result.signal,elapsedMs:elapsed,budgetMs:duration}));
