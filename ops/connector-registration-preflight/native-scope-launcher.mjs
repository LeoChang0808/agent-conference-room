// Integration seam for the already reviewed outer launcher. The caller owns
// authoritative DNS, exact guard install/readback, fresh approval and VPC/Worker
// state. This module starts no network or Docker resource unless enable is
// explicit. A CLI invocation is deliberately inert; no standalone live entry.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync,spawn} from 'node:child_process';
import {constants,openSync,fstatSync,closeSync,readFileSync,writeFileSync,fsyncSync,lstatSync,realpathSync,existsSync} from 'node:fs';
import {join,resolve,dirname} from 'node:path';
import {performance} from 'node:perf_hooks';
import {fileURLToPath} from 'node:url';
import {nativeLeaseVolumePlan} from './lease-volume-launch.mjs';
import {openNativeLiveGate} from './native-live-gate.mjs';
import {createRenewableLease} from './renewable-lease.mjs';
import {createNativeLiveCheck,validateRenewableWatchdogPlan} from './renewable-watchdog.mjs';

import {DUET_TEST} from './duet-test-profile.mjs';
const ID=/^[a-f0-9]{64}$/,SHA=/^[a-f0-9]{64}$/,IMAGE=/^sha256:[a-f0-9]{64}$/;
export const NATIVE_WRITER_IMAGE='sha256:85a9293a069756b5f8345349f8445e07c3e369c77fef3bcc302d67a86aef600c';
// Exact locally reviewed image set for this Test integration only. Updating
// a pin is a separate source review, never caller-controlled image selection.
export const NATIVE_SCOPE_IMAGES=Object.freeze({
 holder:'sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298',
 connector:'sha256:43cd1829dc5741e21a0deae1a7fa4492ddcb635c5465b7f4e0cd9890398a07aa',
 relay:'sha256:d758e082147070149f2e1071f2adf57bb62c0500e929d37d7b87605c2b5087c5',
 writer:NATIVE_WRITER_IMAGE
});
export const DUET_SCOPE_IMAGES=Object.freeze({...NATIVE_SCOPE_IMAGES,relay:DUET_TEST.relay});
const key='ai-office.synthetic',sha=x=>createHash('sha256').update(x).digest('hex');
const exact=(o,k)=>assert.deepEqual(Object.keys(o).sort(),[...k].sort());
const canonicalPath=p=>assert.ok(typeof p==='string'&&p.startsWith('/')&&resolve(p)===p&&p!=='/'&&!p.endsWith('/docker.sock'));
const ownerDir=p=>{canonicalPath(p);const s=lstatSync(p);assert.ok(realpathSync(p)===p&&s.isDirectory()&&!s.isSymbolicLink()&&s.uid===process.getuid()&&(s.mode&0o777)===0o700);};
const ownerFile=p=>{canonicalPath(p);ownerDir(dirname(p));const fd=openSync(p,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);try{const s=fstatSync(fd);assert.ok(s.isFile()&&s.uid===process.getuid()&&s.nlink===1&&(s.mode&0o777)===0o600&&s.size<=196608);const raw=readFileSync(fd,'utf8');assert.equal(Buffer.byteLength(raw),s.size);return raw;}finally{closeSync(fd);}};
const writeExclusive=(p,raw)=>{const fd=openSync(p,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{writeFileSync(fd,raw);fsyncSync(fd);}finally{closeSync(fd);}};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const alive=p=>p&&p.exitCode===null&&p.signalCode===null;
const imageEntry=['node','/registration/ops/connector-registration-preflight/renewable-registration.mjs'];

// Pure assembly: no reads of credentials/paths, Docker, DNS or provider calls.
export function prepareNativeScope(input,{now=Date.now(),mono=()=>performance.now()}={}){
 exact(input,['label','user','networkId','holderId','relayId','inventory','images','mounts','relayEntrypoint','relayCmd','sessionRaw','firstRaw','guardReadback','inventorySha','approvedUntilMs','runDir','leaseDir','evidenceDir','watchDir','sourceRoot','sourceRevision',...(Object.hasOwn(input,'profile')?['profile']:[])]);
 const p=input;assert.match(p.label,/^ai-office-renewable-[a-z0-9-]+$/);assert.match(p.user,/^[1-9][0-9]*:[0-9]+$/);
 for(const id of [p.networkId,p.holderId,p.relayId])assert.match(id,ID);
 assert.equal(new Set([p.networkId,p.holderId,p.relayId]).size,3);
 exact(p.inventory,['gateway','ip','subnet']);exact(p.images,['holder','connector','relay','writer']);
 for(const v of Object.values(p.images))assert.match(v,IMAGE);if(Object.hasOwn(p,'profile')){
  assert.equal(p.profile,DUET_TEST.name);assert.equal(p.sourceRevision,DUET_TEST.sourceRevision);
  assert.deepEqual(p.images,DUET_SCOPE_IMAGES);
 }else assert.deepEqual(p.images,NATIVE_SCOPE_IMAGES);
 exact(p.mounts,['resolv','token','relay']);for(const path of [p.mounts.resolv,p.mounts.token,p.runDir,p.leaseDir,p.evidenceDir,p.watchDir,p.sourceRoot])canonicalPath(path);
 assert.equal(dirname(p.leaseDir),p.runDir);assert.equal(dirname(p.evidenceDir),p.runDir);assert.equal(dirname(p.watchDir),p.runDir);
 assert.equal(new Set([p.runDir,p.leaseDir,p.evidenceDir,p.watchDir,p.mounts.resolv,p.mounts.token]).size,6);
 assert.equal(p.mounts.resolv,join(p.runDir,'resolv.conf'));
 assert.ok(Array.isArray(p.mounts.relay)&&p.mounts.relay.length===3);
 for(const m of p.mounts.relay)exact(m,['type','source','destination']);
 const relayPaths=Object.fromEntries(p.mounts.relay.map(m=>[m.destination,m]));
 assert.deepEqual(Object.keys(relayPaths).sort(),['/run/connector-edge','/run/connector-edge-control','/run/connector-relay-tls']);
 assert.equal(relayPaths['/run/connector-edge'].type,'volume');assert.match(relayPaths['/run/connector-edge'].source,/^ai-office-[a-z0-9_-]+$/);
 assert.ok(!relayPaths['/run/connector-edge'].source.includes('direct')&&!relayPaths['/run/connector-edge'].source.endsWith('-lease'));
 for(const k of ['/run/connector-edge-control','/run/connector-relay-tls']){assert.equal(relayPaths[k].type,'bind');canonicalPath(relayPaths[k].source);}
 assert.deepEqual(p.relayEntrypoint,['node']);assert.deepEqual(p.relayCmd,['ops/connector-edge/https-relay.mjs']);
 assert.match(p.inventorySha,SHA);assert.match(p.sourceRevision,/^[a-f0-9]{40}$/);
 assert.ok(typeof p.sessionRaw==='string'&&Buffer.byteLength(p.sessionRaw)<=8192&&typeof p.firstRaw==='string'&&Buffer.byteLength(p.firstRaw)<=196608);
 const session=JSON.parse(p.sessionRaw),sessionSha=sha(p.sessionRaw),controller=createRenewableLease(session,p.firstRaw,{wall:()=>now,mono});
 try{controller.status(15000);}finally{controller.stop();}
 const e=JSON.parse(p.firstRaw),deadline=session.deadlineAt;
 assert.equal(p.guardReadback,'internal_guard_exact_validated '+e.pins.kernel);
 assert.ok(Number.isSafeInteger(p.approvedUntilMs)&&deadline<=p.approvedUntilMs&&deadline-now>=15000);
 const native=nativeLeaseVolumePlan({label:p.label,user:p.user,writerImage:p.images.writer,sessionSha});
 const common=['--pull','never','--label',key+'='+p.label,'--read-only','--cap-drop','ALL','--security-opt','no-new-privileges:true','--restart','no','--user',p.user];
 const connectorArgs=['create',...common,'--network','container:'+p.holderId,...native.connectorMountArgs,
  '--mount','type=bind,src='+p.mounts.resolv+',dst=/etc/resolv.conf,readonly',
  '--mount','type=bind,src='+p.mounts.token+',dst=/run/cloudflared-token,readonly',
  '-e','AI_OFFICE_RENEWABLE_TEST=true','-e','APPROVED_SESSION_SHA='+sessionSha,p.images.connector];
 const makeWatchdog=({writerId,connectorId,producerPid,parentPid,producerStart,parentStart,mode='test'})=>{
  assert.match(connectorId,ID);assert.match(writerId,ID);
  return {label:p.label,networkId:p.networkId,holderId:p.holderId,relayId:p.relayId,connectorId,producerPid,parentPid,producerStart,parentStart,sessionSha,leaseDir:p.leaseDir,inventory:p.inventory,user:p.user,images:{holder:p.images.holder,connector:p.images.connector,relay:p.images.relay},mounts:p.mounts,relayEntrypoint:p.relayEntrypoint,relayCmd:p.relayCmd,
   readyPath:join(p.watchDir,'ready'),startedPath:join(p.watchDir,'started'),resultPath:join(p.watchDir,'result'),mode,volume:native.watchdogFields(writerId)};
 };
 return Object.freeze({native,connectorArgs:Object.freeze(connectorArgs),deadline,sessionSha,makeWatchdog});
}

// Explicitly pinned trusted Mac host adapter. No shell; bounded calls; stderr
// never surfaced. The upstream launcher has already reviewed its PATH.
function defaultAdapter(){
 const env={PATH:'/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',HOME:process.env.HOME,LC_ALL:'C'};
 const run=(file,args)=>execFileSync(file,args,{encoding:'utf8',timeout:12000,maxBuffer:1048576,env,stdio:['ignore','pipe','pipe']}).trim();
 const docker=args=>run('/Applications/Docker.app/Contents/Resources/bin/docker',args);
 return {docker,inspect:(kind,id)=>JSON.parse(docker([kind,'inspect',id]))[0],lstart:pid=>run('/bin/ps',['-p',String(pid),'-o','lstart=']),
  revision:root=>run('/usr/bin/git',['-C',root,'rev-parse','HEAD']),clean:root=>run('/usr/bin/git',['-C',root,'status','--porcelain'])==='',
  spawn:(file,args,flag,log,{detached=false}={})=>{const fd=openSync(log,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{return spawn(process.execPath,[file,...args],{env:{...env,[flag]:'true'},detached,stdio:['ignore',fd,fd]});}finally{closeSync(fd);}}};
}
function owned(adapter,kind,id,label){const x=adapter.inspect(kind,id);assert.equal(kind==='volume'?x.Name:x.Id,id);assert.equal((kind==='container'?x.Config.Labels:x.Labels)?.[key],label);return x;}
function scopeAbsent(adapter,ids,network,volume){
 const containers=adapter.docker(['ps','-a','-q','--no-trunc']).split('\n'),networks=adapter.docker(['network','ls','-q','--no-trunc']).split('\n'),volumes=adapter.docker(['volume','ls','-q']).split('\n');
 return ids.every(id=>!containers.includes(id))&&!networks.includes(network)&&!volumes.includes(volume);
}
function cleanupExact(adapter,ids,network,volume,label,volumeCreated){
 // Stop exact owned app components first. Never remove unverified resources.
 let good=true;const present=kind=>adapter.docker(kind==='container'?['ps','-a','-q','--no-trunc']:kind==='network'?['network','ls','-q','--no-trunc']:['volume','ls','-q']).split('\n');
 for(const id of [...ids].reverse())try{owned(adapter,'container',id,label);adapter.docker(['rm','-f',id]);}catch{if(present('container').includes(id))good=false;}
 if(good)try{const n=owned(adapter,'network',network,label);assert.deepEqual(Object.keys(n.Containers??{}),[]);adapter.docker(['network','rm',network]);}catch{if(present('network').includes(network))good=false;}
 if(good&&volumeCreated)try{owned(adapter,'volume',volume,label);assert.equal(adapter.docker(['ps','-a','-q','--filter','volume='+volume]),'');adapter.docker(['volume','rm',volume]);}catch{if(present('volume').includes(volume))good=false;}
 return good&&scopeAbsent(adapter,ids,network,volume);
}

// Called only after exact guard/outer scope verification. No standalone live
// CLI; explicit enable is required by the trusted outer launcher, which owns
// the user's current approval and must keep the public Worker disabled until
// real authenticated readback. No automatic retry or cloud mutation.
export async function runNativeScope(input,{enable=false,adapter,stopRequested=()=>false,onStarted=()=>{},liveGate,wait=sleep}={}){
 const prepared=prepareNativeScope(input);
 if(enable!==true)return {state:'dry_run',writerNetwork:'none',connectorLease:'readonly_volume',deadline:prepared.deadline};
 // Only outer approved caller enters here.
 const p=input,a=adapter??defaultAdapter(),user=process.getuid()+':'+process.getgid();
 assert.equal(p.user,user);assert.equal(a.revision(p.sourceRoot),p.sourceRevision);assert.equal(a.clean(p.sourceRoot),true);
 for(const dir of [p.runDir,p.leaseDir,p.evidenceDir,p.watchDir])ownerDir(dir);
 assert.equal(ownerFile(join(p.leaseDir,'session.json')),p.sessionRaw);assert.equal(ownerFile(join(p.leaseDir,'lease.json')),p.firstRaw);
 assert.equal(ownerFile(p.mounts.resolv),'nameserver 127.0.0.1\n');
 for(const v of Object.values(p.images))assert.equal(a.inspect('image',v).Id,v);
 owned(a,'network',p.networkId,p.label);owned(a,'container',p.holderId,p.label);owned(a,'container',p.relayId,p.label);
 const ids=[p.holderId,p.relayId],volume=prepared.native.name;
 const started=Date.now(),monotonic=performance.now(),remaining=()=>Math.min(prepared.deadline-Date.now(),prepared.deadline-started-(performance.now()-monotonic));
 const marker=async(path,text,...children)=>{
  for(let i=0;i<100&&!existsSync(path);i++){assert.ok(children.every(alive)&&!stopRequested()&&remaining()>10000);await wait(100);}
  assert.equal(ownerFile(path),text);
 };
 let producer,watchdog,volumeCreated=false,stage='precreate',reason='launch_refused',cleaned=false,live,closeGate;
 try{
  assert.ok(!stopRequested()&&remaining()>15000);
  assert.equal(a.docker(['volume','ls','-q','--filter','name=^'+volume+'$']),'');
  assert.equal(a.docker(prepared.native.createVolumeArgs),volume);volumeCreated=true;owned(a,'volume',volume,p.label);
  const writerId=a.docker(prepared.native.createWriterArgs);assert.match(writerId,ID);ids.push(writerId);
  const connectorId=a.docker(prepared.connectorArgs);assert.match(connectorId,ID);ids.push(connectorId);
  assert.equal(owned(a,'container',writerId,p.label).State.Running,false);
  const c=owned(a,'container',connectorId,p.label);assert.equal(c.State.Running,false);assert.deepEqual(c.Config.Entrypoint,imageEntry);
  stage='producer_boot';const planPath=join(p.watchDir,'watchdog-plan.json');
  producer=a.spawn(join(p.sourceRoot,'ops/connector-registration-preflight/lease-volume-host.mjs'),[planPath,p.evidenceDir,p.inventorySha],'AI_OFFICE_VOLUME_PRODUCER',join(p.runDir,'producer.log'));
  assert.ok(producer.pid);
  const plan=validateRenewableWatchdogPlan(prepared.makeWatchdog({writerId,connectorId,producerPid:producer.pid,parentPid:process.pid,producerStart:a.lstart(producer.pid),parentStart:a.lstart(process.pid)}));
  writeExclusive(planPath,JSON.stringify(plan));
  await marker(join(p.watchDir,'writer-ready'),'writer-ready\n',producer);
  stage='watchdog_boot';
  watchdog=a.spawn(join(p.sourceRoot,'ops/connector-registration-preflight/renewable-watchdog.mjs'),[planPath],'AI_OFFICE_RENEWABLE_WATCHDOG',join(p.runDir,'watchdog.log'),{detached:Boolean(liveGate)});assert.ok(watchdog.pid);
  await marker(plan.readyPath,'renewable-watchdog-ready\n',producer,watchdog);
  writeExclusive(plan.startedPath,'start\n');await marker(join(p.watchDir,'armed'),'renewable-watchdog-armed\n',producer,watchdog);
  stage='connector_start';assert.ok(remaining()>10000&&!stopRequested());
  a.docker(['start',connectorId]);assert.equal(owned(a,'container',connectorId,p.label).State.Running,true);
  if(liveGate){
   live=createNativeLiveCheck(plan,{sessionRaw:p.sessionRaw,firstRaw:p.firstRaw});
   closeGate=await openNativeLiveGate(liveGate.path,liveGate.configSha,()=>{
    const check=()=>{assert.ok(alive(producer)&&alive(watchdog)&&!stopRequested()&&remaining()>15000);return live.refresh(15000);};
    const envelope=check();
    liveGate.probe(plan,envelope);
    const after=check();
    assert.deepEqual(after.pins,envelope.pins);
    return true;
   });
  }
  const evidence={label:p.label,networkId:p.networkId,holderId:p.holderId,relayId:p.relayId,writerId,connectorId,deadline:prepared.deadline};
  writeExclusive(join(p.runDir,'started.json'),JSON.stringify(evidence));onStarted(evidence);
  stage='supervised';
  while(!stopRequested()&&remaining()>5000&&alive(producer)&&alive(watchdog)){
   live?.refresh();
   await wait(live?1000:250);
  }
  reason=stopRequested()?'owner_stop':remaining()<=5000?'absolute_deadline':'scope_or_producer_stop';
 }catch{reason='launch_refused';}
 finally{
  closeGate?.();live?.close();
  producer?.kill('SIGTERM');const result=join(p.watchDir,'result');
  if(watchdog){
   for(let i=0;i<100&&!existsSync(result)&&alive(watchdog);i++)await wait(100);
   if(existsSync(result))try{cleaned=JSON.parse(ownerFile(result)).cleaned===true&&scopeAbsent(a,ids,p.networkId,volume);}catch{}
  }
  if(!cleaned){watchdog?.kill('SIGTERM');try{cleaned=cleanupExact(a,ids,p.networkId,volume,p.label,volumeCreated);}catch{}}
 }
 return {state:'stopped',reason,stage,cleaned,deadline:prepared.deadline};
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1]))console.log('native_scope_launcher_default_off');
