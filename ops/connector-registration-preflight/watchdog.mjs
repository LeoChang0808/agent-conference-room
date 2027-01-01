// Host-side synthetic cleanup proof only. Does not contain launch commands or credentials.
// Separate process with exact owned resource IDs. Never mounted into any container.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {readFileSync,writeFileSync,existsSync,lstatSync,realpathSync} from "node:fs";
import {performance} from "node:perf_hooks";
import {fileURLToPath} from "node:url";
import {resolve,dirname,basename} from "node:path";

const id=/^[a-f0-9]{64}$/;
const scope=/^ai-office-registration-watchdog-[a-z0-9-]+$/;
const run=args=>execFileSync("docker",args,{encoding:"utf8",timeout:3000,stdio:["ignore","pipe","pipe"]}).trim();
const inspect=(kind,x)=>JSON.parse(run([kind,"inspect",x]))[0];
const owned=(info,label)=>assert.equal(info.Config?.Labels?.["ai-office.synthetic"],label);
const exists=(kind,x)=>{try{inspect(kind,x);return true;}catch{return false;}};
const STOP_LEAD_MS=5000;
const planFields=["label","networkId","memberId","holderId","parentPid","durationMs","expiresAt","readyPath","startedPath","resultPath"];
export function validateWatchdogPlan(p){
 assert.deepEqual(Object.keys(p).sort(),[...planFields].sort());
 assert.match(p.label,scope);for(const k of ["networkId","memberId","holderId"])assert.match(p[k],id);
 assert.equal(new Set([p.networkId,p.memberId,p.holderId]).size,3);
 assert.ok(Number.isSafeInteger(p.parentPid)&&p.parentPid>1);
 assert.ok(Number.isSafeInteger(p.durationMs)&&p.durationMs>=STOP_LEAD_MS+1000&&p.durationMs<=300000);
 assert.ok(Number.isSafeInteger(p.expiresAt)&&p.expiresAt>Date.now()&&Date.now()+p.durationMs<=p.expiresAt);
 const dir=dirname(p.readyPath),st=lstatSync(dir);
 assert.ok(st.isDirectory()&&st.uid===process.getuid()&&(st.mode&0o777)===0o700);
 assert.equal(realpathSync(dir),dir);
 for(const [k,name] of [["readyPath","ready"],["startedPath","started"],["resultPath","result"]]){
  assert.equal(dirname(p[k]),dir);assert.equal(basename(p[k]),name);assert.equal(resolve(p[k]),p[k]);
 }
 return Object.freeze({...p});
}
function verifyOwned(p){
 const n=inspect("network",p.networkId);
 assert.equal(n.Internal,true);assert.equal(n.Labels?.["ai-office.synthetic"],p.label);
 const h=inspect("container",p.holderId),m=inspect("container",p.memberId);
 for(const c of [h,m]){
  owned(c,p.label);assert.equal(c.HostConfig.RestartPolicy.Name,"no");
  assert.deepEqual(c.HostConfig.PortBindings??{},{});assert.equal(c.HostConfig.Privileged,false);
  assert.deepEqual(c.HostConfig.CapAdd??[],[]);assert.ok(c.HostConfig.CapDrop.includes("ALL"));
  assert.equal(c.Config.User,"65532:65532");
  assert.equal(c.HostConfig.ReadonlyRootfs,true);
 }
 assert.ok([n.Name,p.networkId].includes(h.HostConfig.NetworkMode));assert.equal(Object.values(h.NetworkSettings.Networks)[0]?.NetworkID,p.networkId);assert.equal(m.HostConfig.NetworkMode,"container:"+p.holderId);
 assert.equal(h.State.Running,true);assert.equal(m.State.Running,false);
 // This evidence harness is intentionally incapable of launching cloudflared or any app other than the synthetic idle/failure fixture.
 assert.deepEqual(h.Config.Entrypoint,["node"]);assert.deepEqual(h.Config.Cmd,["-e","setInterval(()=>{},1000)"]);
 assert.deepEqual(m.Config.Entrypoint,["node"]);assert.ok([JSON.stringify(["-e","setInterval(()=>{},1000)"]),JSON.stringify(["-e","process.exit(17)"])].includes(JSON.stringify(m.Config.Cmd)));
 assert.equal(h.Mounts.length,0);
 // One synthetic token-file bind only, read-only; no Docker socket or other app mount.
 assert.equal(m.Mounts.length,1);const mount=m.Mounts[0];assert.equal(mount.Type,"bind");assert.equal(mount.Destination,"/run/synthetic-token");assert.equal(mount.RW,false);
}
function cleanup(p){
 const failures=[];
 for(const x of [p.memberId,p.holderId]){
  try{const c=inspect("container",x);owned(c,p.label);}catch(e){if(exists("container",x))failures.push("ownership");continue;}
  try{run(["rm","-f",x]);}catch{failures.push("container");}
 }
 try{const n=inspect("network",p.networkId);assert.equal(n.Labels?.["ai-office.synthetic"],p.label);run(["network","rm",p.networkId]);}catch{if(exists("network",p.networkId))failures.push("network");}
 // A daemon failure must not be mistaken for verified absence. Inspect via successful list.
 const containers=run(["ps","-a","-q","--no-trunc","--filter","label=ai-office.synthetic="+p.label]).split("\n");
 const networks=run(["network","ls","-q","--no-trunc","--filter","label=ai-office.synthetic="+p.label]).split("\n");
 assert.equal(failures.length,0);
 assert.ok(!containers.includes(p.memberId)&&!containers.includes(p.holderId)&&!networks.includes(p.networkId));
}
const alive=pid=>{try{process.kill(pid,0);return true;}catch{return false;}};
export async function superviseSynthetic(plan){
 const p=validateWatchdogPlan(plan);verifyOwned(p);
 const started=performance.now(),startWall=Date.now(),deadline=started+p.durationMs-STOP_LEAD_MS;
 assert.ok(startWall+p.durationMs<=p.expiresAt);
 // Parent must wait for this durable ready marker before starting its already-created member.
 writeFileSync(p.readyPath,"watchdog-ready\n",{mode:0o600,flag:"wx"});
 let reason="deadline";
 try{
  for(;;){
   const wall=Date.now(),mono=performance.now();
   if(wall<startWall||wall>=p.expiresAt-STOP_LEAD_MS){reason="expiry_or_rollback";break;}
   if(mono>=deadline){reason="deadline";break;}
   if(!alive(p.parentPid)){reason="caller_death";break;}
   if(existsSync(p.startedPath)){
    const member=inspect("container",p.memberId);owned(member,p.label);
    if(!member.State.Running){reason="member_exit";break;}
   }
   await new Promise(r=>setTimeout(r,Math.min(100,Math.max(1,deadline-performance.now()))));
  }
 }catch{reason="watchdog_error";}
 finally{
  const stopRequestedMs=Math.round(performance.now()-started);
  try{
   cleanup(p);writeFileSync(p.resultPath,JSON.stringify({reason,cleaned:true,stopRequestedMs,elapsedMs:Math.round(performance.now()-started)})+"\n",{mode:0o600,flag:"wx"});
  }catch{
   writeFileSync(p.resultPath,JSON.stringify({reason,cleaned:false})+"\n",{mode:0o600,flag:"wx"});throw Error("cleanup not verified");
  }
 }
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1])){
 if(process.env.AI_OFFICE_SYNTHETIC_WATCHDOG!=="true"){process.stdout.write("watchdog_disabled\n");process.exit(0);}
 try{assert.equal(process.argv.length,3);await superviseSynthetic(JSON.parse(readFileSync(process.argv[2],"utf8")));}
 catch{process.stderr.write("synthetic_watchdog_refused_or_cleanup_failed\n");process.exit(1);}
}
