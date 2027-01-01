// Explicitly gated host fixture, never launches cloudflared. All resources new and internal-only.
import assert from "node:assert/strict";
import {execFileSync,spawn} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {performance} from "node:perf_hooks";
const base="node:22.24.0-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298";
const here=path.dirname(fileURLToPath(import.meta.url));
const run=args=>execFileSync("docker",args,{encoding:"utf8",timeout:8000,stdio:["ignore","pipe","pipe"]}).trim();
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function wait(pathname,ms=10000){const end=performance.now()+ms;while(!fs.existsSync(pathname)){if(performance.now()>end)throw Error("fixture timeout");await delay(50);}}
if(process.env.AI_OFFICE_RUN_SYNTHETIC_WATCHDOG!=="true"){console.log("watchdog fixture disabled");process.exit(78);}
if(process.argv[2]==="child"){
 const cfg=JSON.parse(fs.readFileSync(process.argv[3],"utf8"));
 const plan={...cfg.plan,parentPid:process.pid,expiresAt:Date.now()+cfg.plan.durationMs+5000};
 const planPath=path.join(cfg.dir,"plan.json");fs.writeFileSync(planPath,JSON.stringify(plan),{mode:0o600});
 const fd=fs.openSync(path.join(cfg.dir,"watchdog.log"),"w",0o600);const watchdog=spawn(process.execPath,[path.join(here,"watchdog.mjs"),planPath],{detached:true,stdio:["ignore",fd,fd],env:{...process.env,AI_OFFICE_SYNTHETIC_WATCHDOG:"true"}});fs.closeSync(fd);watchdog.unref();
 await wait(plan.readyPath);
 run(["start",plan.memberId]);fs.writeFileSync(plan.startedPath,"started",{mode:0o600,flag:"wx"});
 if(cfg.mode==="caller-death")process.kill(process.pid,"SIGKILL");
 await wait(plan.resultPath);process.exit(0);
}
assert.equal(process.argv.length,2);
const labelBase="ai-office-registration-watchdog-"+Date.now()+"-"+process.pid;
async function round(mode){
 const label=labelBase+"-"+mode,dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"registration-watchdog-")));let n,h,m;
 const remove=(kind,x)=>{if(!x)return;try{const info=JSON.parse(run([kind,"inspect",x]))[0];if((kind==="network"?info.Labels:info.Config.Labels)?.["ai-office.synthetic"]!==label)return;if(kind==="container")run(["rm","-f",x]);else run(["network","rm",x]);}catch{}};
 try{
  n=run(["network","create","--internal","--driver","bridge","--label","ai-office.synthetic="+label,label]);
  const common=["--pull","never","--read-only","--cap-drop","ALL","--security-opt","no-new-privileges","--user","65532:65532","--restart","no","--label","ai-office.synthetic="+label];
  h=run(["run","-d",...common,"--network",n,"--name",label+"-holder","--entrypoint","node",base,"-e","setInterval(()=>{},1000)"]);
  const token=path.join(dir,"synthetic-token");fs.writeFileSync(token,"fictional-fixture-not-a-credential",{mode:0o444});
  // No token value in argv/env, no origin/listener, no Docker socket mount.
  const code=mode==="failure"?"process.exit(17)":"setInterval(()=>{},1000)";
  m=run(["create",...common,"--network","container:"+h,"--name",label+"-member","--mount","type=bind,source="+token+",target=/run/synthetic-token,readonly","--entrypoint","node",base,"-e",code]);
  const plan={label,networkId:n,memberId:m,holderId:h,durationMs:mode==="deadline"?6500:11000,readyPath:path.join(dir,"ready"),startedPath:path.join(dir,"started"),resultPath:path.join(dir,"result")};
  const cfgPath=path.join(dir,"fixture.json");fs.writeFileSync(cfgPath,JSON.stringify({plan,mode,dir}),{mode:0o600});
  const child=spawn(process.execPath,[fileURLToPath(import.meta.url),"child",cfgPath],{stdio:"inherit",env:process.env});
  const ended=new Promise((r,j)=>{child.once("exit",(code,signal)=>r({code,signal}));child.once("error",j);});
  await wait(plan.resultPath,15000);
  const result=JSON.parse(fs.readFileSync(plan.resultPath,"utf8"));assert.equal(result.cleaned,true);
  assert.equal(result.reason,mode==="failure"?"member_exit":mode==="caller-death"?"caller_death":"deadline");
  assert.ok(result.elapsedMs<=plan.durationMs,"cleanup exceeded total monotonic budget");
  const exit=await ended;if(mode==="caller-death")assert.equal(exit.signal,"SIGKILL");else assert.equal(exit.code,0);
  assert.equal(run(["ps","-a","-q","--filter","label=ai-office.synthetic="+label]),"");
  assert.equal(run(["network","ls","-q","--filter","label=ai-office.synthetic="+label]),"");
  console.log(mode,"cleanup independently verified",result.reason,"stop requested",result.stopRequestedMs+"ms","total",result.elapsedMs+"ms");
 }catch(e){try{console.error("watchdog fixture log",fs.readFileSync(path.join(dir,"watchdog.log"),"utf8"))}catch{}throw e;}finally{remove("container",m);remove("container",h);remove("network",n);fs.rmSync(dir,{recursive:true,force:true});}
}
for(const mode of ["deadline","failure","caller-death"])await round(mode);
