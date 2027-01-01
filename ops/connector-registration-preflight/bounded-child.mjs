// PID1 child lifetime helper. No token, command loader, restart, network or launch entrypoint.
// Callers must explicitly hardcode a separately reviewed child binary/argv and enforce the isolation boundary.
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {performance} from "node:perf_hooks";

export async function runBoundedChild({file,args,durationMs,expiresAt,stdio="inherit"}){
  assert.equal(process.pid,1,"must be container PID1");
  assert.ok(typeof file==="string"&&file.startsWith("/")&&Array.isArray(args)&&args.every(x=>typeof x==="string"));
  const RESERVE_MS=750, wall=Date.now(), started=performance.now();
  assert.ok(Number.isSafeInteger(durationMs)&&durationMs>=1500&&durationMs<=300000);
  assert.ok(Number.isSafeInteger(expiresAt)&&wall+durationMs<=expiresAt);
  const deadline=started+durationMs-RESERVE_MS;
  // Fixed minimal child environment: never inherit caller environment or secrets.
  const child=spawn(file,args,{stdio,shell:false,env:{PATH:"/usr/local/bin:/usr/bin:/bin",HOME:"/tmp"}});
  let reason="child_exit",stopping=false,forced=false,timer;
  const stop=why=>{
    if(stopping)return;stopping=true;reason=why;child.kill("SIGTERM");
    timer=setTimeout(()=>{forced=true;child.kill("SIGKILL")},400);
  };
  const watch=setInterval(()=>{
    const now=Date.now();
    if(now<wall||now>=expiresAt-RESERVE_MS)stop("expiry_or_rollback");
    else if(performance.now()>=deadline)stop("monotonic_deadline");
  },20);
  const term=()=>stop("parent_signal");
  process.once("SIGTERM",term);process.once("SIGINT",term);
  let result;
  try{
    result=await new Promise((ok,fail)=>{child.once("error",fail);child.once("close",(code,signal)=>ok({code,signal}));});
  }finally{clearInterval(watch);clearTimeout(timer);process.removeListener("SIGTERM",term);process.removeListener("SIGINT",term);}
  const elapsedMs=Math.round(performance.now()-started);
  assert.ok(elapsedMs<=durationMs,"child exceeded monotonic lifetime budget");
  return Object.freeze({reason,forced,...result,elapsedMs,budgetMs:durationMs});
}
