// Independent host cleanup monitor. No launch, provider calls, DNS queries,
// control-plane actions or tokens. Only an exact uniquely labelled lease volume may be deleted. Default OFF.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {writeFileSync,existsSync,lstatSync,realpathSync,readFileSync,openSync,fstatSync,closeSync,constants} from 'node:fs';
import {resolve,dirname,basename,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {performance} from 'node:perf_hooks';
import {createRenewableLease} from './renewable-lease.mjs';
import {readTrustedLease} from './renewable-registration.mjs';
const ID=/^[a-f0-9]{64}$/,IMAGE=/^sha256:[a-f0-9]{64}$/,SHA=/^[a-f0-9]{64}$/;
const labelKey='ai-office.synthetic';
const sha=x=>createHash('sha256').update(x).digest('hex');
const exact=(o,k)=>assert.deepEqual(Object.keys(o).sort(),[...k].sort());
const run=args=>execFileSync('docker',args,{encoding:'utf8',timeout:3000,stdio:['ignore','pipe','pipe']}).trim();
const docker={
 inspect:(kind,id)=>JSON.parse(run([kind,'inspect',id]))[0],
 removeContainer:id=>run(['rm','-f',id]),removeNetwork:id=>run(['network','rm',id]),
 listContainers:()=>run(['ps','-a','-q','--no-trunc']).split('\n'),
 listNetworks:()=>run(['network','ls','-q','--no-trunc']).split('\n'),
 listVolumeContainers:name=>run(['ps','-a','-q','--no-trunc','--filter','volume='+name]).split('\n').filter(Boolean),
 removeVolume:name=>run(['volume','rm',name]),listVolumes:()=>run(['volume','ls','-q']).split('\n'),
 readVolume:(p,name)=>run(['exec',p.volume.writerId,'node','/registration/ops/connector-registration-preflight/lease-volume-writer.mjs','read',p.sessionSha,name])
};
const processAlive=(pid,start)=>{try{process.kill(pid,0);return execFileSync('/bin/ps',['-p',String(pid),'-o','lstart='],{encoding:'utf8',timeout:1000,env:{PATH:'/usr/bin:/bin',LC_ALL:'C'},stdio:['ignore','pipe','pipe']}).trim()===start;}catch{return false;}};
const ownerDir=dir=>{const s=lstatSync(dir);assert.equal(realpathSync(dir),dir);assert.ok(s.isDirectory()&&s.uid===process.getuid()&&(s.mode&0o777)===0o700);};
const path=x=>assert.ok(typeof x==='string'&&x.startsWith('/')&&resolve(x)===x&&x!=='/'&&!x.endsWith('/docker.sock'));
const labels=(kind,info,label)=>assert.equal(kind==='network'?info.Labels?.[labelKey]:info.Config?.Labels?.[labelKey],label);
const scopedIds=p=>[p.connectorId,p.relayId,...(p.volume?[p.volume.writerId]:[]),p.holderId];
const envOf=c=>Object.fromEntries(c.Config.Env.map(v=>{const i=v.indexOf('=');return[v.slice(0,i),v.slice(i+1)];}));
export function validateRenewableWatchdogPlan(p){
 exact(p,['label','networkId','holderId','connectorId','relayId','producerPid','parentPid','producerStart','parentStart','sessionSha','leaseDir','inventory','user','images','mounts','relayEntrypoint','relayCmd','readyPath','startedPath','resultPath','mode',...(p.volume?['volume']:[])]);
 assert.match(p.label,/^ai-office-renewable-[a-z0-9-]+$/);
 for(const id of [p.networkId,...scopedIds(p)])assert.match(id,ID);
 assert.equal(new Set([p.networkId,...scopedIds(p)]).size,p.volume?5:4);
 assert.ok([p.producerPid,p.parentPid].every(x=>Number.isSafeInteger(x)&&x>1)&&p.producerPid!==p.parentPid);
 for(const x of [p.producerStart,p.parentStart])assert.match(x,/^[A-Za-z]{3} [A-Za-z]{3} +[0-9]{1,2} [0-9:]{8} [0-9]{4}$/);
 assert.match(p.sessionSha,SHA);path(p.leaseDir);ownerDir(p.leaseDir);
 exact(p.inventory,['gateway','ip','subnet']);assert.match(p.user,/^[1-9][0-9]*:[0-9]+$/);
 exact(p.images,['holder','connector','relay']);for(const v of Object.values(p.images))assert.match(v,IMAGE);
 exact(p.mounts,['resolv','token','relay']);path(p.mounts.resolv);path(p.mounts.token);
 assert.ok(Array.isArray(p.mounts.relay)&&p.mounts.relay.length<=12);
 const destinations=new Set();
 for(const m of p.mounts.relay){exact(m,['type','source','destination']);assert.ok(['bind','volume'].includes(m.type));path(m.destination);
  assert.ok(m.destination.startsWith('/run/')&&!destinations.has(m.destination));destinations.add(m.destination);
  if(m.type==='bind')path(m.source);else assert.match(m.source,/^ai-office-[a-z0-9_-]+$/);}
 assert.ok(Array.isArray(p.relayEntrypoint)&&p.relayEntrypoint.length>0&&p.relayEntrypoint.every(x=>typeof x==='string'));
 assert.ok(Array.isArray(p.relayCmd)&&p.relayCmd.every(x=>typeof x==='string'));
 assert.ok(['synthetic','test'].includes(p.mode));
 if(p.volume){
  exact(p.volume,['writerId','writerImage','name']);assert.match(p.volume.writerId,ID);assert.match(p.volume.writerImage,IMAGE);
  assert.equal(p.volume.name,p.label+'-lease');assert.ok(!p.mounts.relay.some(m=>m.type==='volume'&&m.source===p.volume.name));
 }
 const dir=dirname(p.readyPath);ownerDir(dir);
 for(const [k,n] of [['readyPath','ready'],['startedPath','started'],['resultPath','result']]){
  assert.equal(dirname(p[k]),dir);assert.equal(basename(p[k]),n);path(p[k]);
 }
 return Object.freeze(structuredClone(p));
}
const mountSpec=m=>({type:m.Type,source:m.Type==='volume'?m.Name:m.Source,destination:m.Destination});
// Fixed writer image entrypoint and only one unique RW Linux-local mount.
export function verifyVolumeWriter(p,d=docker,{running=true}={}){
 const v=p.volume;assert.ok(v);const x=d.inspect('container',v.writerId);assert.equal(x.Id,v.writerId);labels('container',x,p.label);
 assert.equal(x.Image,v.writerImage);assert.equal(x.Config.User,p.user);assert.equal(x.State.Running,running);
 assert.equal(x.HostConfig.NetworkMode,'none');assert.deepEqual(x.HostConfig.PortBindings??{},{});assert.equal(x.HostConfig.RestartPolicy.Name,'no');
 assert.equal(x.HostConfig.Privileged,false);assert.deepEqual(x.HostConfig.CapAdd??[],[]);assert.ok(x.HostConfig.CapDrop.includes('ALL'));
 assert.ok(x.HostConfig.SecurityOpt.some(z=>z==='no-new-privileges'||z==='no-new-privileges:true'));assert.equal(x.HostConfig.ReadonlyRootfs,true);
 for(const k of ['Devices','DeviceRequests','VolumesFrom','Links','ExtraHosts'])assert.deepEqual(x.HostConfig[k]??[],[]);
 assert.ok(!x.HostConfig.PublishAllPorts&&!x.HostConfig.UTSMode&&!x.HostConfig.PidMode);
 assert.ok(!x.HostConfig.IpcMode||['private','none'].includes(x.HostConfig.IpcMode));
 assert.deepEqual(x.Config.Entrypoint,['node','/registration/ops/connector-registration-preflight/lease-volume-writer.mjs']);
 assert.deepEqual(x.Config.Cmd,['write',p.sessionSha]);
 const env=envOf(x);assert.equal(env.AI_OFFICE_LEASE_VOLUME,'true');
 assert.ok(Object.keys(env).every(k=>['PATH','NODE_VERSION','YARN_VERSION','AI_OFFICE_RENEWABLE_TEST','AI_OFFICE_LEASE_VOLUME'].includes(k)));
 assert.equal(x.Mounts.length,1);assert.deepEqual(mountSpec(x.Mounts[0]),{type:'volume',source:v.name,destination:'/run/approved-lease'});assert.equal(x.Mounts[0].RW,true);
 const vol=d.inspect('volume',v.name);assert.equal(vol.Name,v.name);assert.equal(vol.Labels?.[labelKey],p.label);assert.equal(vol.Driver,'local');assert.equal(vol.Scope,'local');
 const [uid,gid]=p.user.split(':');assert.deepEqual(vol.Options,{type:'tmpfs',device:'tmpfs',o:'uid='+uid+',gid='+gid+',mode=0700,size=2m,nosuid,nodev,noexec'});
 const members=d.listVolumeContainers(v.name);assert.ok(members.includes(v.writerId));assert.ok(members.every(id=>id===v.writerId||id===p.connectorId));
 return x;
}
function verifyScope(p,d,{started=false,allowStarting=false,mark=()=>{},record=()=>{}}={}){
 mark('network');const n=d.inspect('network',p.networkId);assert.equal(n.Id,p.networkId);labels('network',n,p.label);
 assert.equal(n.Driver,'bridge');assert.equal(n.Internal,p.mode==='synthetic');assert.equal(n.EnableIPv6,false);
 assert.equal(n.IPAM.Config.length,1);assert.equal(n.IPAM.Config[0].Subnet,p.inventory.subnet);assert.equal(n.IPAM.Config[0].Gateway,p.inventory.gateway);
 assert.deepEqual(Object.keys(n.Containers??{}),[p.holderId]);
 mark('component_inspect');const [h,c,r]=[p.holderId,p.connectorId,p.relayId].map(id=>{const x=d.inspect('container',id);assert.equal(x.Id,id);return x;});
 for(const [x,key] of [[h,'holder'],[c,'connector'],[r,'relay']]){
  mark(key+'_identity_config');labels('container',x,p.label);record(key,safeState(x));assert.equal(x.Image,p.images[key]);assert.equal(x.Config.User,p.user);
  assert.equal(x.HostConfig.RestartPolicy.Name,'no');assert.deepEqual(x.HostConfig.PortBindings??{},{});
  assert.equal(x.HostConfig.Privileged,false);assert.deepEqual(x.HostConfig.CapAdd??[],[]);
  assert.ok(x.HostConfig.CapDrop.includes('ALL'));assert.ok(x.HostConfig.SecurityOpt.some(v=>v==='no-new-privileges'||v==='no-new-privileges:true'));
  assert.equal(x.HostConfig.ReadonlyRootfs,true);
  for(const k of ['Devices','DeviceRequests','VolumesFrom','Links','ExtraHosts'])assert.deepEqual(x.HostConfig[k]??[],[]);
  assert.ok(!x.HostConfig.PublishAllPorts&&!x.HostConfig.UTSMode);
  assert.ok(!x.HostConfig.PidMode||x.HostConfig.PidMode==='');
  assert.ok(!x.HostConfig.IpcMode||['private','none'].includes(x.HostConfig.IpcMode));
 }
 mark('namespace');assert.ok([n.Name,p.networkId].includes(h.HostConfig.NetworkMode));
 assert.equal(Object.keys(h.NetworkSettings.Networks).length,1);assert.equal(Object.values(h.NetworkSettings.Networks)[0]?.NetworkID,p.networkId);
 assert.equal(Object.values(h.NetworkSettings.Networks)[0]?.IPAddress,p.inventory.ip);
 assert.equal(c.HostConfig.NetworkMode,'container:'+p.holderId);assert.equal(r.HostConfig.NetworkMode,'container:'+p.holderId);
 mark('running_state');assert.equal(h.State.Running,true);assert.equal(r.State.Running,true);if(!allowStarting)assert.equal(c.State.Running,started);
 mark('entrypoints');assert.deepEqual(h.Config.Entrypoint,['node']);assert.deepEqual(h.Config.Cmd,['-e','setInterval(()=>{},1000)']);assert.equal(h.Mounts.length,0);
 assert.deepEqual(c.Config.Entrypoint,['node','/registration/ops/connector-registration-preflight/renewable-registration.mjs']);
 assert.ok(c.Config.Cmd===null||c.Config.Cmd.length===0);
 mark('connector_config');const env=envOf(c);assert.equal(env.AI_OFFICE_RENEWABLE_TEST,'true');assert.equal(env.APPROVED_SESSION_SHA,p.sessionSha);
 assert.ok(Object.keys(env).every(k=>['PATH','NODE_VERSION','YARN_VERSION','AI_OFFICE_RENEWABLE_TEST','APPROVED_SESSION_SHA'].includes(k)));
 mark('connector_mounts');assert.equal(c.Mounts.length,3);
 const mounts=[{type:p.volume?'volume':'bind',source:p.volume?p.volume.name:p.leaseDir,destination:'/run/approved-lease'},
  {type:'bind',source:p.mounts.resolv,destination:'/etc/resolv.conf'},{type:'bind',source:p.mounts.token,destination:'/run/cloudflared-token'}];
 for(const m of c.Mounts)assert.equal(m.RW,false);
 // Docker Desktop may expose its fixed /host_mnt representation when a
 // named volume accompanies RO binds. Accept only exact approved path or
 // that exact prefix; never learn a new host path from Docker.
 const connectorMounts=c.Mounts.map(mountSpec);
 if(p.volume)for(const m of connectorMounts){const approved=mounts.find(x=>x.destination===m.destination);if(approved?.type==='bind'&&m.source==='/host_mnt'+approved.source)m.source=approved.source;}
 assert.deepEqual(connectorMounts.sort((a,b)=>a.destination.localeCompare(b.destination)),mounts.sort((a,b)=>a.destination.localeCompare(b.destination)));
 mark('relay_config');assert.deepEqual(r.Config.Entrypoint,p.relayEntrypoint);assert.deepEqual(r.Config.Cmd??[],p.relayCmd);
 mark('relay_mounts');for(const m of r.Mounts)assert.equal(m.RW,false);
 assert.deepEqual(r.Mounts.map(mountSpec).sort((a,b)=>a.destination.localeCompare(b.destination)),[...p.mounts.relay].sort((a,b)=>a.destination.localeCompare(b.destination)));
 if(p.volume){mark('writer_scope');record('writer',safeState(verifyVolumeWriter(p,d)));}
 mark('scope_verified');return c.State.Running;
}
function cleanup(p,d){
 const failures=[],owned=new Set(),present=new Set();
 for(const id of scopedIds(p)){
  try{const x=d.inspect('container',id);assert.equal(x.Id,id);labels('container',x,p.label);owned.add(id);present.add(id);}
  catch{try{if(d.listContainers().includes(id)){present.add(id);failures.push('ownership');}}catch{failures.push('daemon');}}
 }
 // Stop exact verified application members even if an unexpected dependency
 // prevents namespace cleanup. Never remove an unverified holder or its network.
 for(const id of [p.connectorId,p.relayId,...(p.volume?[p.volume.writerId]:[])])if(owned.has(id))try{d.removeContainer(id);}catch{failures.push('container');}
 if(!failures.length&&owned.has(p.holderId))try{d.removeContainer(p.holderId);}catch{failures.push('container');}
 if(!failures.length)try{const n=d.inspect('network',p.networkId);assert.equal(n.Id,p.networkId);labels('network',n,p.label);
  assert.deepEqual(Object.keys(n.Containers??{}),[]);d.removeNetwork(p.networkId);}
 catch{try{if(d.listNetworks().includes(p.networkId))failures.push('network');}catch{failures.push('daemon');}}
 if(!failures.length&&p.volume)try{const v=d.inspect('volume',p.volume.name);assert.equal(v.Name,p.volume.name);assert.equal(v.Labels?.[labelKey],p.label);assert.deepEqual(d.listVolumeContainers(p.volume.name),[]);d.removeVolume(p.volume.name);}
 catch{try{if(d.listVolumes().includes(p.volume.name))failures.push('volume');}catch{failures.push('daemon');}}
 assert.equal(failures.length,0);
 if(p.volume)assert.ok(!d.listVolumes().includes(p.volume.name));
 assert.ok(scopedIds(p).every(id=>!d.listContainers().includes(id))&&!d.listNetworks().includes(p.networkId));
}
function readPlan(p){
 path(p);assert.equal(basename(p),'watchdog-plan.json');ownerDir(dirname(p));
 const fd=openSync(p,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{const st=fstatSync(fd);assert.ok(st.isFile()&&st.uid===process.getuid()&&st.nlink===1&&(st.mode&0o777)===0o600&&st.size>0&&st.size<=65536);
  const raw=readFileSync(fd,'utf8');assert.equal(Buffer.byteLength(raw),st.size);return JSON.parse(raw);
 }finally{closeSync(fd);}
}
// A two-step interlock avoids a stale "not started" observation spanning
// multiple Docker inspect calls. Launcher must not start until our exclusive
// armed marker is present; if it starts before arm, verification refuses.
function startRequested(p){
 try{
  const fd=openSync(p.startedPath,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{const s=fstatSync(fd);assert.ok(s.isFile()&&s.uid===process.getuid()&&s.nlink===1&&(s.mode&0o777)===0o600&&s.size===6);
   assert.equal(readFileSync(fd,'utf8'),'start\n');return true;
  }finally{closeSync(fd);}
 }catch(e){if(e.code==='ENOENT')return false;throw e;}
}
// Only bounded state from an already required, independently owned inspection.
// Never issue extra Docker queries before cleanup; never log raw error text,
// env, args, mounts, child logs, tokens or assertion payloads.
function safeState(info){
 const st=info.State;assert.ok(typeof st.Running==='boolean');
 return {running:st.Running,exitCode:Number.isSafeInteger(st.ExitCode)?st.ExitCode:null,
    oomKilled:st.OOMKilled===true,dead:st.Dead===true,restarting:st.Restarting===true,hasError:typeof st.Error==='string'&&st.Error.length>0};
}
// Use the same exact readback rules as the independent watchdog. The
// supervisor follows every lease transition, including during idle windows.
export function createNativeLiveCheck(plan,{sessionRaw,firstRaw,adapter=docker,alive=processAlive,clock}){
 const p=validateRenewableWatchdogPlan(plan);
 assert.ok(p.volume);
 assert.equal(sha(sessionRaw),p.sessionSha);
 const lease=createRenewableLease(JSON.parse(sessionRaw),firstRaw,clock);
 return {
  refresh(reserve=5000){
   assert.ok(alive(p.parentPid,p.parentStart)&&alive(p.producerPid,p.producerStart));
   verifyScope(p,adapter,{started:true});
   const raw=adapter.readVolume(p,'lease.json');
   lease.renew(raw);
   lease.status(reserve);
   return JSON.parse(raw);
  },
  close:()=>lease.stop(),
 };
}

export async function superviseRenewable(plan,{adapter=docker,alive=processAlive,sleep=ms=>new Promise(r=>setTimeout(r,ms)),
  readLease,readSession,clock}={}){
 const p=validateRenewableWatchdogPlan(plan),uid=process.getuid();
 const volumeRead=name=>{verifyVolumeWriter(p,adapter);return adapter.readVolume(p,name);};
 const getLease=readLease??(p.volume?(()=>volumeRead('lease.json')):(()=>readTrustedLease(p.leaseDir,uid))),
  getSession=readSession??(p.volume?(()=>volumeRead('session.json')):(()=>readTrustedLease(p.leaseDir,uid,'session.json')));
 let lease;const started=performance.now(),armedPath=join(dirname(p.readyPath),'armed');let reason='lease_or_deadline',ready=false,seenRunning=false,startMarkerAt=null,failureStage='initial_lease';
 const mark=stage=>{failureStage=stage;};
 let componentStates={connector:{unverified:true},relay:{unverified:true},holder:{unverified:true}};
 const verifyLatest=(options={})=>{componentStates={connector:{unverified:true},relay:{unverified:true},holder:{unverified:true}};return verifyScope(p,adapter,{...options,mark,record:(k,v)=>{componentStates[k]=v;}});};
 try{
  const sessionRaw=getSession();assert.equal(sha(sessionRaw),p.sessionSha);
  lease=createRenewableLease(JSON.parse(sessionRaw),getLease(),clock);
  assert.ok(!existsSync(p.startedPath)&&!existsSync(armedPath));
  verifyLatest();mark('process_liveness');assert.ok(alive(p.parentPid,p.parentStart)&&alive(p.producerPid,p.producerStart));
  writeFileSync(p.readyPath,'renewable-watchdog-ready\n',{mode:0o600,flag:'wx'});ready=true;
  for(;;){
   mark('process_liveness');if(!alive(p.producerPid,p.producerStart)){reason='producer_death';break;}
   if(!alive(p.parentPid,p.parentStart)){reason='parent_death';break;}
   mark('lease');lease.renew(getLease());lease.status(5000);
   mark('start_marker');const marker=startRequested(p);
   if(!marker&&startMarkerAt!==null)throw Error('start marker removed');
   if(marker&&startMarkerAt===null){
    // Still stopped at the time of authorization, not just a stale pre-marker read.
    verifyLatest();mark('arming_lease');lease.status(5000);
    startMarkerAt=performance.now();
    writeFileSync(armedPath,'renewable-watchdog-armed\n',{mode:0o600,flag:'wx'});
   }else{
    const running=verifyLatest({started:seenRunning,allowStarting:startMarkerAt!==null&&!seenRunning});
    if(running)seenRunning=true;
    else if(startMarkerAt!==null&&!seenRunning&&performance.now()-startMarkerAt>=3000){mark('start_deadline');throw Error('start deadline');}
   }
   await sleep(250);
  }
 }catch{reason=ready?'scope_or_lease_refused':'initial_scope_refused';}
 finally{
  lease?.stop();
  try{cleanup(p,adapter);writeFileSync(p.resultPath,JSON.stringify({reason,failureStage,componentStates,componentStatesFromLastScopeCheck:true,cleaned:true,elapsedMs:Math.round(performance.now()-started)})+'\n',{mode:0o600,flag:'wx'});}
  catch{writeFileSync(p.resultPath,JSON.stringify({reason,failureStage,componentStates,componentStatesFromLastScopeCheck:true,cleaned:false})+'\n',{mode:0o600,flag:'wx'});throw Error('renewable cleanup not verified');}
 }
}
const isMain=process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1]);
if(isMain){
 if(process.env.AI_OFFICE_RENEWABLE_WATCHDOG!=='true')console.log('renewable_watchdog_disabled');
 else try{assert.equal(process.argv.length,3);await superviseRenewable(readPlan(process.argv[2]));}
 catch{console.error('renewable_watchdog_refused_or_cleanup_failed');process.exitCode=1;}
}
