// Disposable internal-only actual origin/relay watchdog fixture. Never starts registration.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomBytes} from 'node:crypto';
const here=path.dirname(fileURLToPath(import.meta.url));
const run=args=>execFileSync('docker',args,{encoding:'utf8',timeout:8000,stdio:['ignore','pipe','pipe']}).trim();
const inspect=(kind,x)=>JSON.parse(run([kind,'inspect',x]))[0];
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function wait(p){for(let i=0;i<300&&!fs.existsSync(p);i++)await delay(50);assert.ok(fs.existsSync(p));}
if(process.env.AI_OFFICE_RUN_VPC_WATCHDOG_FIXTURE!=='true'){console.log('disabled');process.exit(78);}
if(process.argv[2]==='child'){
 const plan=JSON.parse(fs.readFileSync(process.argv[3],'utf8'));plan.parentPid=process.pid;
 const planPath=path.join(path.dirname(plan.readyPath),'plan.json');fs.writeFileSync(planPath,JSON.stringify(plan),{mode:0o600});
 const child=spawn(process.execPath,[path.join(here,'vpc-watchdog.mjs'),planPath],{detached:true,stdio:'inherit',env:{...process.env,AI_OFFICE_VPC_WATCHDOG:'true'}});child.unref();
 await wait(plan.readyPath);process.kill(process.pid,'SIGKILL');
}
const certDir=fs.realpathSync(process.argv[2]),user=process.getuid()+':'+process.getgid();
const base='node:22.24.0-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298';
const originImageId='sha256:eed36e6c302fcbae5bf33380f580ee34f9c871e547cfc206340605c1a8534e6d',relayImageId='sha256:a729d5cda83c38b586dac55cb09b96b4edd220ac9830faeb016a53e18ebfc0b3';
const regImage='sha256:69caabbdd0369f834a6ca2a80eda8ac88ac9191052bfc7ea305592c8dd9a9488';
for(const mode of ['deadline','caller-death']){
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'vpc-watchdog-'))),label='ai-office-registration-once-vpc-fixture-'+Date.now()+'-'+process.pid,volumeName=label+'-socket',marker=randomBytes(16).toString('hex');
 const relayControl=path.join(dir,'control');fs.mkdirSync(relayControl,{mode:0o700});fs.writeFileSync(path.join(relayControl,'run'),'',{mode:0o600});
 const mounts=Object.fromEntries(['token','manifest','resolv'].map(k=>[k,path.join(dir,k)]));
 for(const [k,p] of Object.entries(mounts))fs.writeFileSync(p,k==='resolv'?'nameserver 127.0.0.1\n':'synthetic-only',{mode:0o600});
 const common=['--pull','never','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--user',user,'--restart','no','--label','ai-office.synthetic='+label];
 let n,h,o,r,m;
 const remove=(kind,x)=>{if(!x)return;try{const info=inspect(kind,x);if((kind==='container'?info.Config.Labels:info.Labels)?.['ai-office.synthetic']!==label)return;run(kind==='container'?['rm','-f',x]:[kind,'rm',x]);}catch{}};
 try{
  n=run(['network','create','--internal','--driver','bridge','--label','ai-office.synthetic='+label,label]);
  const [uid,gid]=user.split(':');run(['volume','create','--driver','local','--opt','type=tmpfs','--opt','device=tmpfs','--opt','o=uid='+uid+',gid='+gid+',mode=0700,size=1m,nosuid,nodev,noexec','--label','ai-office.synthetic='+label,volumeName]);
  h=run(['run','-d',...common,'--network',n,'--entrypoint','node',base,'-e','setInterval(()=>{},1000)']);
  const socketMount='type=volume,source='+volumeName+',target=/run/connector-edge,volume-nocopy';
  o=run(['run','-d',...common,'--network','none','--mount',socketMount,'-e','AI_OFFICE_SYNTHETIC_ORIGIN=true','-e','SYNTHETIC_ORIGIN_MARKER='+marker,originImageId]);
  for(let i=0;i<30&&!run(['logs',o]).includes('synthetic_origin_ready');i++)await delay(100);
  const relayEnv={CONNECTOR_RELAY_ENABLED:'true',CONNECTOR_RELAY_LISTEN:'127.0.0.1:8443',CONNECTOR_RELAY_PUBLIC_HOST:'office-vpc-test.invalid',CONNECTOR_RELAY_EDGE_SOCKET:'/run/connector-edge/edge.sock',CONNECTOR_RELAY_CONTROL:'/run/connector-edge-control',CONNECTOR_RELAY_TLS_CERT:'/run/connector-relay-tls/server.pem',CONNECTOR_RELAY_TLS_KEY:'/run/connector-relay-tls/server.key',CONNECTOR_RELAY_CLIENT_CA:'/run/connector-relay-tls/client-ca.pem'};
  r=run(['run','-d',...common,'--network','container:'+h,'--mount',socketMount+',readonly','--mount','type=bind,source='+certDir+',target=/run/connector-relay-tls,readonly','--mount','type=bind,source='+relayControl+',target=/run/connector-edge-control,readonly',...Object.entries(relayEnv).flatMap(([k,v])=>['-e',k+'='+v]),relayImageId]);
  const expiresAt=Date.now()+30000,regEnv={AI_OFFICE_REGISTRATION_ONCE:'dry-run',APPROVED_DEADLINE_MS:String(expiresAt),APPROVED_DURATION_MS:'2200',APPROVED_MANIFEST_SHA:'0'.repeat(64),APPROVED_DNS_SHA:'0'.repeat(64),APPROVED_POLICY_SHA:'0'.repeat(64),APPROVED_KERNEL_SHA:'0'.repeat(64)};
  const binds=Object.entries({token:'/run/cloudflared-token',manifest:'/run/approved-manifest',resolv:'/etc/resolv.conf'}).flatMap(([k,dest])=>['--mount','type=bind,source='+mounts[k]+',target='+dest+',readonly']);
  m=run(['create',...common,'--network','container:'+h,...binds,...Object.entries(regEnv).flatMap(([k,v])=>['-e',k+'='+v]),regImage]);
  const net=inspect('network',n),holder=inspect('container',h);
  const plan={label,networkId:n,holderId:h,memberId:m,originId:o,relayId:r,volumeName,originImageId,relayImageId,relayTls:certDir,relayControl,marker,host:'office-vpc-test.invalid',parentPid:process.pid,durationMs:mode==='deadline'?6500:12000,expiresAt,mode:'dry-run',imageId:inspect('container',m).Image,user,inventory:{subnet:net.IPAM.Config[0].Subnet,gateway:net.IPAM.Config[0].Gateway??'',ip:Object.values(holder.NetworkSettings.Networks)[0].IPAddress},mounts,readyPath:path.join(dir,'ready'),startedPath:path.join(dir,'started'),resultPath:path.join(dir,'result')};
  const planPath=path.join(dir,'fixture-plan.json');fs.writeFileSync(planPath,JSON.stringify(plan),{mode:0o600});
  const cmd=mode==='deadline'?[path.join(here,'vpc-watchdog.mjs'),planPath]:[fileURLToPath(import.meta.url),'child',planPath];
  const child=spawn(process.execPath,cmd,{stdio:'inherit',env:{...process.env,AI_OFFICE_VPC_WATCHDOG:'true'}});
  await wait(plan.readyPath);await wait(plan.resultPath);
  const result=JSON.parse(fs.readFileSync(plan.resultPath,'utf8'));assert.equal(result.cleaned,true);assert.equal(result.reason,mode==='deadline'?'deadline':'caller_death');assert.ok(result.elapsedMs<=plan.durationMs);
  for(const kind of ['container','network','volume'])assert.equal(run([kind==='container'?'ps':kind,kind==='container'?'-a':'ls','-q','--filter','label=ai-office.synthetic='+label]),'');
  console.log(mode,result);
 }finally{remove('container',m);remove('container',r);remove('container',o);remove('container',h);remove('network',n);remove('volume',volumeName);fs.rmSync(dir,{recursive:true,force:true});}
}
