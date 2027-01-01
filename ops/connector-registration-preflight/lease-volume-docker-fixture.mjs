// Actual internal Linux filesystem proof; original cloudflared binary is never
// executed. A synthetic child is installed and verified in a stopped fixture.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {mkdtempSync,chmodSync,mkdirSync,writeFileSync,readFileSync,rmSync,realpathSync} from 'node:fs';
import {join,dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {connectVolumeStore} from './lease-volume-host.mjs';
import {fixture} from './lease-volume-synthetic-fixture.mjs';
import {existsSync} from 'node:fs';
if(process.env.AI_OFFICE_VOLUME_INTERNAL_FIXTURE!=='true'){console.log('lease_volume_fixture_disabled');process.exit(78);}
const docker=process.env.DOCKER_FIXTURE_BIN??'docker';
const d=args=>execFileSync(docker,args,{encoding:'utf8',timeout:12000,stdio:['ignore','pipe','pipe']}).trim();
const inspect=(kind,id)=>JSON.parse(d([kind,'inspect',id]))[0],wait=ms=>new Promise(r=>setTimeout(r,ms));
const sha=x=>createHash('sha256').update(x).digest('hex');
const label='ai-office-renewable-volume-fixture-'+randomBytes(6).toString('hex'),key='ai-office.synthetic',ids=[];
const uid=process.getuid(),gid=process.getgid(),user=uid+':'+gid;
const base='sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298',original='sha256:43cd1829dc5741e21a0deae1a7fa4492ddcb635c5465b7f4e0cd9890398a07aa';
const tag='ai-office/lease-volume-fixture:'+label,writerTag='ai-office/lease-writer-fixture:'+label,volume=label+'-lease';
const root=realpathSync(mkdtempSync('/private/tmp/n7-native-lease-'));chmodSync(root,0o700);
const source=resolve(dirname(fileURLToPath(import.meta.url)),'../..'),sourceMount='type=bind,src='+source+',dst=/candidate,readonly';
const writerPath='/registration/ops/connector-registration-preflight/lease-volume-writer.mjs';
const opts=['--pull','never','--label',key+'='+label,'--read-only','--cap-drop','ALL','--security-opt','no-new-privileges:true','--restart','no','--user',user];
const volRead='type=volume,src='+volume+',dst=/run/approved-lease,readonly,volume-nocopy',volWrite='type=volume,src='+volume+',dst=/run/approved-lease,volume-nocopy';
let image,writerImage,writer,net,volCreated=false,consumer,watchdog,producer,store;
try{
 const fake=join(root,'fake');writeFileSync(fake,'#!/usr/local/bin/node\nconsole.log("synthetic_child_started");setInterval(()=>{},1000);\n',{mode:0o755});
 const builder=d(['create','--pull','never','--network','none','--label',key+'='+label,original]);ids.push(builder);
 d(['cp',fake,builder+':/usr/local/bin/cloudflared']);image=d(['commit',builder,tag]);
 const check=d(['create','--pull','never','--network','none','--label',key+'='+label,image]);ids.push(check);
 d(['cp',check+':/usr/local/bin/cloudflared',join(root,'check')]);assert.equal(sha(readFileSync(fake)),sha(readFileSync(join(root,'check'))));
 assert.equal(d(['volume','create','--driver','local','--opt','type=tmpfs','--opt','device=tmpfs','--opt','o=uid='+uid+',gid='+gid+',mode=0700,size=2m,nosuid,nodev,noexec','--label',key+'='+label,volume]),volume);volCreated=true;
 // Build a stopped synthetic writer image with exact entrypoint and no bind
 // source in operation. Writer never joins the connector namespace.
 const wb=d(['create','--pull','never','--network','none','--label',key+'='+label,image]);ids.push(wb);
 d(['cp',join(source,'ops/connector-registration-preflight/lease-volume-writer.mjs'),wb+':'+writerPath]);
 writerImage=d(['commit','--change','ENTRYPOINT ["node","'+writerPath+'"]','--change','CMD []',wb,writerTag]);
 const f=fixture(),writerId=d(['create','-i',...opts,'--network','none','--mount',volWrite,'-e','AI_OFFICE_LEASE_VOLUME=true',writerImage,'write',f.sessionSha]);ids.push(writerId);
 // Independent actual connector wrapper in an isolated internal namespace.
 net=d(['network','create','--internal','--driver','bridge','--subnet','10.253.250.0/28','--gateway','10.253.250.1','--label',key+'='+label,label]);
 const h=d(['run','-d',...opts,'--network',net,'--entrypoint','node',base,'-e','setInterval(()=>{},1000)']);ids.push(h);
 const relay=d(['run','-d',...opts,'--network','container:'+h,'--entrypoint','node',base,'-e','setInterval(()=>{},1000)']);ids.push(relay);
 const resolv=join(root,'resolv'),token=join(root,'fictional');writeFileSync(resolv,'nameserver 127.0.0.1\n',{mode:0o600});writeFileSync(token,'FICTIONAL-NO-CREDENTIAL\n',{mode:0o600});
 consumer=d(['create',...opts,'--network','container:'+h,'--mount',volRead,'--mount','type=bind,src='+resolv+',dst=/etc/resolv.conf,readonly','--mount','type=bind,src='+token+',dst=/run/cloudflared-token,readonly','-e','AI_OFFICE_RENEWABLE_TEST=true','-e','APPROVED_SESSION_SHA='+f.sessionSha,image]);ids.push(consumer);
 assert.equal(inspect('container',consumer).Mounts.find(m=>m.Destination==='/run/approved-lease').RW,false);
 assert.equal(inspect('container',writerId).HostConfig.NetworkMode,'none');
 producer=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});assert.ok(producer.pid);
 const leaseDir=join(root,'bootstrap'),watchDir=join(root,'watch');mkdirSync(leaseDir,{mode:0o700});mkdirSync(watchDir,{mode:0o700});
 const lstart=pid=>execFileSync('/bin/ps',['-p',String(pid),'-o','lstart='],{encoding:'utf8',env:{PATH:'/usr/bin:/bin',LC_ALL:'C'}}).trim();
 const n=inspect('network',net),hi=inspect('container',h),plan={label,networkId:net,holderId:h,connectorId:consumer,relayId:relay,producerPid:producer.pid,parentPid:process.pid,producerStart:lstart(producer.pid),parentStart:lstart(process.pid),sessionSha:f.sessionSha,leaseDir,
 inventory:{subnet:n.IPAM.Config[0].Subnet,gateway:n.IPAM.Config[0].Gateway,ip:Object.values(hi.NetworkSettings.Networks)[0].IPAddress},user,images:{holder:hi.Image,connector:image,relay:inspect('container',relay).Image},
 mounts:{resolv,token,relay:[]},relayEntrypoint:['node'],relayCmd:['-e','setInterval(()=>{},1000)'],readyPath:join(watchDir,'ready'),startedPath:join(watchDir,'started'),resultPath:join(watchDir,'result'),mode:'synthetic',volume:{writerId,writerImage,name:volume}};
 store=await connectVolumeStore(plan,{sessionRaw:f.session,firstRaw:f.first});assert.equal(await store.read('lease.json'),f.first);
 const planPath=join(watchDir,'watchdog-plan.json');writeFileSync(planPath,JSON.stringify(plan),{mode:0o600});
 watchdog=spawn(process.execPath,[join(source,'ops/connector-registration-preflight/renewable-watchdog.mjs'),planPath],{env:{...process.env,AI_OFFICE_RENEWABLE_WATCHDOG:'true'},stdio:'ignore'});
 for(let i=0;i<60&&!existsSync(plan.readyPath);i++){assert.equal(watchdog.exitCode,null);await wait(100);}
 assert.ok(existsSync(plan.readyPath));writeFileSync(plan.startedPath,'start\n',{mode:0o600,flag:'wx'});
 for(let i=0;i<40&&!existsSync(join(watchDir,'armed'));i++){assert.equal(watchdog.exitCode,null);await wait(100);}
 assert.ok(existsSync(join(watchDir,'armed')));d(['start',consumer]);await wait(400);assert.equal(inspect('container',consumer).State.Running,true);
 let current=f.first;
 for(let seq=2;seq<=5;seq++){
  await wait(1500);const next=f.next(seq);
  const ack=await store.publish(next,f.sha(current));
  assert.equal(ack.sequence,seq);assert.equal(ack.sha256,f.sha(next));assert.equal(await store.read('lease.json'),next);
  assert.equal(inspect('container',consumer).State.Running,true);current=next;
 }
 console.log('native_volume_watchdog_survived_4_renames');
 // Simulated writer failure: host producer remains alive; watchdog must
 // remove exact writer/consumer/relay/holder/network/unique lease volume.
 d(['stop','-t','0',writerId]);
 for(let i=0;i<100&&!existsSync(plan.resultPath);i++)await wait(100);
 const result=JSON.parse(readFileSync(plan.resultPath,'utf8'));assert.equal(result.cleaned,true);assert.equal(result.reason,'scope_or_lease_refused');
 console.log('writer_death_exact_cleanup',JSON.stringify(result));
}catch(e){try{console.log('watchdog_result',readFileSync(join(root,'watch','result'),'utf8'));}catch{}if(consumer){try{const st=inspect('container',consumer).State;console.log('fixture_safe_exit',st.Running,st.ExitCode,d(['logs',consumer]));}catch{}}throw e;}
finally{
 store?.close();producer?.kill('SIGTERM');watchdog?.kill('SIGTERM');
 for(const id of ids.reverse()){try{const x=inspect('container',id);assert.equal(x.Config.Labels[key],label);d(['rm','-f',id]);}catch{}}
 if(net&&d(['network','ls','-q','--no-trunc']).split('\n').includes(net)){const x=inspect('network',net);assert.equal(x.Labels[key],label);d(['network','rm',net]);}
 if(volCreated&&d(['volume','ls','-q']).split('\n').includes(volume)){const x=inspect('volume',volume);assert.equal(x.Labels[key],label);d(['volume','rm',volume]);}
 if(writerImage){assert.equal(inspect('image',writerTag).Id,writerImage);d(['image','rm',writerTag]);}
 if(image){assert.equal(inspect('image',tag).Id,image);d(['image','rm',tag]);}
 assert.equal(d(['ps','-a','-q','--filter','label='+key+'='+label]),'');
 assert.equal(d(['network','ls','-q','--filter','label='+key+'='+label]),'');
 assert.equal(d(['volume','ls','-q','--filter','label='+key+'='+label]),'');
 rmSync(root,{recursive:true,force:true});
}
