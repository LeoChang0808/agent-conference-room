import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,chmod,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {reviewedExpectedKernel} from '../connector-egress-policy/reviewed-synthetic-fixture.mjs';
import {buildLeaseEnvelope,reviewObservation,recordQueries,runProducer,inventoryDigest} from './renewable-producer.mjs';
import {superviseRenewable} from './renewable-watchdog.mjs';
const sha=x=>createHash('sha256').update(x).digest('hex');
const ips=['11.22.33.44','12.23.34.45'],authority='synthetic.invalid',sessionId='c'.repeat(32);
const dnsBase={ttl:30,srvName:'_v2-origintunneld._tcp.synthetic.invalid',
 targets:[{name:'region1.synthetic.invalid',priority:7,weight:11,addresses:[ips[0]]},{name:'region2.synthetic.invalid',priority:13,weight:17,addresses:[ips[1]]}],
 txtName:'features.synthetic.invalid',txt:['synthetic'],endpointApproval:{approvedQuicEndpoints:ips,approvedResolverIPv4:null,
 hostIPv4:['192.168.1.2','13.24.35.46'],gatewayIPv4:['192.168.1.1'],lanCIDRs:['192.168.1.0/24','13.24.35.0/24'],localCIDRs:['172.20.0.0/16']}};
function syntheticRecords({ttl=300,addr=ips[0],txt='synthetic',priority=7,aa=true}={}){
 const data=[[priority+' 11 7844 region1.synthetic.invalid.','13 17 7844 region2.synthetic.invalid.'],[addr],[ips[1]],['2001:db8::1'],['2001:db8::2'],[JSON.stringify(txt)]];
 return recordQueries(dnsBase).map(([name,type],i)=>';; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: 1\n;; flags: qr '+(aa?'aa':'ra')+'; QUERY: 1, ANSWER: '+data[i].length+', AUTHORITY: 0, ADDITIONAL: 1\n'+data[i].map(v=>name+'. '+ttl+' IN '+type+' '+v).join('\n')+'\n;; SERVER: '+authority+'#53('+authority+')\n');
}
function initial(s,deadlineAt){
 const raws=syntheticRecords(),evidence=reviewObservation({raws,dns:dnsBase,authority,observedAt:s});
 const baseManifest=JSON.stringify({schema:'ai-office-guard-validation.v1',dnsApproval:{...dnsBase,issuedAt:s,expiresAt:s+300000},expectedKernel:reviewedExpectedKernel()});
 const first=buildLeaseEnvelope({sessionId,sequence:1,baseManifest,evidence,deadlineAt,expectedRecordSetSha256:evidence.recordSetSha256});
 const pins=JSON.parse(first).pins,session={schema:'ai-office-renewable-session.v1',sessionId,issuedAt:s,deadlineAt,authority,recordSetSha256:evidence.recordSetSha256,
 initialEnvelopeSha256:sha(first),policySha256:pins.policy,kernelSha256:pins.kernel};
 return {first,sessionRaw:JSON.stringify(session),evidence};
}
async function fixture(s,deadlineAt){
 const root=await mkdtemp(join(tmpdir(),'renewable-host-'));await chmod(root,0o700);
 const leaseDir=join(root,'lease'),evidenceDir=join(root,'evidence'),watchDir=join(root,'watch');
 for(const dir of [leaseDir,evidenceDir,watchDir])await mkdir(dir,{mode:0o700});
 const f=initial(s,deadlineAt);
 await writeFile(join(leaseDir,'session.json'),f.sessionRaw,{mode:0o600});
 await writeFile(join(leaseDir,'lease.json'),f.first,{mode:0o600});
 return {...f,root,leaseDir,evidenceDir,watchDir};
}
test('authoritative parser exact complete sets, semantic digest ignores TTL/order but rejects mismatch',()=>{
 const s=Date.now(),raws=syntheticRecords(),a=reviewObservation({raws,dns:dnsBase,authority,observedAt:s});
 const b=reviewObservation({raws:syntheticRecords({ttl:120}),dns:dnsBase,authority,observedAt:s+1000});
 assert.equal(a.recordSetSha256,b.recordSetSha256);assert.notEqual(a.rawRecordsSha256,b.rawRecordsSha256);
 assert.equal(b.ttlSeconds.srv,120);
 for(const bad of [syntheticRecords({addr:'13.1.2.3'}),syntheticRecords({priority:8}),syntheticRecords({txt:'changed'}),
  syntheticRecords({aa:false}),raws.slice(0,5),raws.map(x=>x.replace(authority,'other.invalid'))]){
   assert.throws(()=>reviewObservation({raws:bad,dns:dnsBase,authority,observedAt:s}));
 }
 const changed6=raws.map(x=>x.replace('2001:db8::1','2001:db8::3'));
 assert.notEqual(reviewObservation({raws:changed6,dns:dnsBase,authority,observedAt:s}).recordSetSha256,a.recordSetSha256);
});
test('producer writes only fresh atomic exact lease and raw evidence, stops on original cap',async()=>{
 const original=Date.now;let now=original();Date.now=()=>now;const f=await fixture(now,now+500000);
 let observed=0;
 try{
  await assert.rejects(runProducer({leaseDir:f.leaseDir,evidenceDir:f.evidenceDir,sessionSha:sha(f.sessionRaw),expectedInventorySha:'f'.repeat(64),inventoryCheck:()=> 'f'.repeat(64),
    sleep:async ms=>{now+=ms;},observe:(dns,auth)=>{observed++;const raws=syntheticRecords();return{raws,evidence:reviewObservation({raws,dns,authority:auth,observedAt:now})};}}));
  assert.equal(observed,1);const latest=JSON.parse(await readFile(join(f.leaseDir,'lease.json'),'utf8'));
  assert.equal(latest.sequence,2);assert.equal(JSON.parse(latest.manifest).dnsApproval.expiresAt,JSON.parse(f.sessionRaw).deadlineAt);
  const raw=JSON.parse(await readFile(join(f.evidenceDir,'observation-2.json'),'utf8'));assert.equal(raw.evidence.rawRecordsSha256,latest.evidence.rawRecordsSha256);
 }finally{Date.now=original;await rm(f.root,{recursive:true,force:true});}
});
test('producer authority or record mismatch stops without altering lease',async()=>{
 const original=Date.now;let now=original();Date.now=()=>now;const f=await fixture(now,now+500000);
 try{
  await assert.rejects(runProducer({leaseDir:f.leaseDir,evidenceDir:f.evidenceDir,sessionSha:sha(f.sessionRaw),expectedInventorySha:'f'.repeat(64),inventoryCheck:()=> 'f'.repeat(64),
    sleep:async ms=>{now+=ms;},observe:(dns,auth)=>{const raws=syntheticRecords().map(x=>x.replace('2001:db8::1','2001:db8::3'));
      return{raws,evidence:reviewObservation({raws,dns,authority:auth,observedAt:now})};}}));
  assert.equal(await readFile(join(f.leaseDir,'lease.json'),'utf8'),f.first);
 }finally{Date.now=original;await rm(f.root,{recursive:true,force:true});}
});
test('host inventory route/address mismatch digest and active producer stops before a query',async()=>{
 const ifc='en0: flags=1\n  inet 192.168.0.165 netmask 0xffffff00 broadcast 192.168.0.255\n';
 const rt='Destination Gateway Flags Netif Expire\ndefault 192.168.0.1 UG en0\n192.168.0 link#1 UCS en0\n';
 const expected=inventoryDigest(ifc,rt);
 assert.notEqual(inventoryDigest(ifc,rt+'8.8.8.8 link#2 U utun4\n'),expected);
 assert.equal(inventoryDigest(ifc,rt+'192.168.0.5 aa:bb:cc:dd:ee:ff UHLWI en0\n'),expected);
 const f=await fixture(Date.now(),Date.now()+500000);let count=0;
 try{await assert.rejects(runProducer({leaseDir:f.leaseDir,evidenceDir:f.evidenceDir,sessionSha:sha(f.sessionRaw),
  expectedInventorySha:expected,inventoryCheck:()=> '0'.repeat(64),observe:()=>{count++;throw Error('not called');}}));
  assert.equal(count,0);assert.equal(await readFile(join(f.leaseDir,'lease.json'),'utf8'),f.first);
 }finally{await rm(f.root,{recursive:true,force:true});}
});
function watchdogFixture(f){
 const ids=['1','2','3','4'].map(x=>x.repeat(64)),[networkId,holderId,connectorId,relayId]=ids;
 const label='ai-office-renewable-fixture',images={holder:'sha256:'+'a'.repeat(64),connector:'sha256:'+'b'.repeat(64),relay:'sha256:'+'c'.repeat(64)};
 const plan={label,networkId,holderId,connectorId,relayId,producerPid:1234,parentPid:2345,
 producerStart:'Fri Jan  1 00:00:00 2027',parentStart:'Fri Jan  1 00:00:00 2027',
 sessionSha:sha(f.sessionRaw),leaseDir:f.leaseDir,inventory:{gateway:'192.168.240.1',ip:'192.168.240.2',subnet:'192.168.240.0/20'},user:'65532:65532',images,
 mounts:{resolv:'/fixture/resolv',token:'/fixture/token',relay:[{type:'bind',source:'/fixture/relay-cert',destination:'/run/relay-cert'}]},
 relayEntrypoint:['node'],relayCmd:['fixture'],readyPath:join(f.watchDir,'ready'),startedPath:join(f.watchDir,'started'),resultPath:join(f.watchDir,'result'),mode:'synthetic'};
 const mk=(id,key,entry,cmd,running,networkMode,mounts,env=[])=>({Id:id,Image:images[key],Config:{Labels:{'ai-office.synthetic':label},User:plan.user,Entrypoint:entry,Cmd:cmd,Env:env},
 HostConfig:{NetworkMode:networkMode,RestartPolicy:{Name:'no'},PortBindings:{},Privileged:false,CapAdd:[],CapDrop:['ALL'],SecurityOpt:['no-new-privileges'],ReadonlyRootfs:true},
 NetworkSettings:{Networks:key==='holder'?{fixture:{NetworkID:networkId,IPAddress:plan.inventory.ip}}:{}},State:{Running:running},Mounts:mounts});
 const mount=(src,dst)=>({Type:'bind',Source:src,Destination:dst,RW:false});
 const cs=new Map([
 [holderId,mk(holderId,'holder',['node'],['-e','setInterval(()=>{},1000)'],true,'fixture',[])],
 [connectorId,mk(connectorId,'connector',['node','/registration/ops/connector-registration-preflight/renewable-registration.mjs'],null,false,'container:'+holderId,
 [mount(f.leaseDir,'/run/approved-lease'),mount(plan.mounts.resolv,'/etc/resolv.conf'),mount(plan.mounts.token,'/run/cloudflared-token')],['AI_OFFICE_RENEWABLE_TEST=true','APPROVED_SESSION_SHA='+plan.sessionSha])],
 [relayId,mk(relayId,'relay',['node'],['fixture'],true,'container:'+holderId,[mount('/fixture/relay-cert','/run/relay-cert')])]
 ]);
 let n={Id:networkId,Name:'fixture',Labels:{'ai-office.synthetic':label},Driver:'bridge',Internal:true,EnableIPv6:false,IPAM:{Config:[{Subnet:plan.inventory.subnet,Gateway:plan.inventory.gateway}]},Containers:{[holderId]:{}}};
 const removed=[],adapter={inspect:(kind,id)=>{const x=kind==='network'?n:cs.get(id);if(!x)throw Error('absent');return structuredClone(x);},
 removeContainer:id=>{removed.push(id);cs.delete(id);if(id===holderId)delete n.Containers[id];},removeNetwork:id=>{removed.push(id);n=null;},
 listContainers:()=>[...cs.keys()],listNetworks:()=>n?[networkId]:[]};
 return{plan,adapter,removed,ids,cs};
}
for(const mode of ['producer-death','parent-death','lease-expiry','overall-cap','authority-tamper','foreign-relay']){
 test('watchdog exact scoped cleanup: '+mode,async()=>{
  const real=Date.now;let now=real(),mono=0;Date.now=()=>now;const s=now;
  const f=await fixture(s,s+(mode==='overall-cap'?200000:600000));const w=watchdogFixture(f);let steps=0;
  try{
   if(mode==='foreign-relay')w.cs.get(w.plan.relayId).Config.Labels['ai-office.synthetic']='foreign';
   const run=superviseRenewable(w.plan,{adapter:w.adapter,clock:{wall:()=>now,mono:()=>mono},
     alive:pid=>!(steps>0&&((mode==='producer-death'&&pid===w.plan.producerPid)||(mode==='parent-death'&&pid===w.plan.parentPid))),
     sleep:async()=>{steps++;if(mode==='lease-expiry'){now+=296000;mono+=296000;}else if(mode==='overall-cap'){now+=196000;mono+=196000;}
       else if(mode==='authority-tamper'){const e=JSON.parse(f.first);e.evidence.authority='foreign.invalid';await writeFile(join(f.leaseDir,'lease.json'),JSON.stringify(e));}}});
   if(mode==='foreign-relay'){await assert.rejects(run);assert.deepEqual(w.removed,[w.plan.connectorId]);assert.ok(w.cs.has(w.plan.relayId));}
   else{await run;assert.deepEqual(w.removed,[w.plan.connectorId,w.plan.relayId,w.plan.holderId,w.plan.networkId]);
    const result=JSON.parse(await readFile(w.plan.resultPath,'utf8'));assert.equal(result.cleaned,true);
    if(mode.endsWith('-death'))assert.equal(result.reason,mode.replace('-','_'));}
  }finally{Date.now=real;await rm(f.root,{recursive:true,force:true});}
 });
}
test('two-step start arm: watchdog sees stopped first; premature unarmed start refuses',async()=>{
 for(const early of [false,true]){
  const f=await fixture(Date.now(),Date.now()+300000),w=watchdogFixture(f);let steps=0;
  try{
   await superviseRenewable(w.plan,{adapter:w.adapter,alive:pid=>!(steps>2&&pid===w.plan.producerPid),
    sleep:async()=>{
     steps++;
     if(steps===1){await writeFile(w.plan.startedPath,'start\n',{mode:0o600,flag:'wx'});if(early)w.cs.get(w.plan.connectorId).State.Running=true;}
     if(steps===2){assert.equal(await readFile(join(f.watchDir,'armed'),'utf8'),'renewable-watchdog-armed\n');w.cs.get(w.plan.connectorId).State.Running=true;}
    }});
   const result=JSON.parse(await readFile(w.plan.resultPath,'utf8'));
   assert.equal(result.cleaned,true);
   assert.equal(result.reason,early?'scope_or_lease_refused':'producer_death');
   if(early)await assert.rejects(readFile(join(f.watchDir,'armed'),'utf8'));
   assert.deepEqual(w.removed,[w.plan.connectorId,w.plan.relayId,w.plan.holderId,w.plan.networkId]);
  }finally{await rm(f.root,{recursive:true,force:true});}
 }
});
test('redacted post-start diagnosis retains exact owned component exit status before cleanup',async()=>{
 const f=await fixture(Date.now(),Date.now()+300000),w=watchdogFixture(f);let steps=0;
 try{
  await superviseRenewable(w.plan,{adapter:w.adapter,alive:()=>true,sleep:async()=>{
   steps++;
   if(steps===1)await writeFile(w.plan.startedPath,'start\n',{mode:0o600,flag:'wx'});
   if(steps===2)w.cs.get(w.plan.connectorId).State={Running:true,ExitCode:0,Error:''};
   if(steps===3)w.cs.get(w.plan.connectorId).State={Running:false,ExitCode:1,OOMKilled:false,Error:'fictional-private-detail'};
  }});
  const result=JSON.parse(await readFile(w.plan.resultPath,'utf8'));assert.equal(result.reason,'scope_or_lease_refused');assert.equal(result.failureStage,'running_state');
  assert.deepEqual(result.componentStates.connector,{running:false,exitCode:1,oomKilled:false,dead:false,restarting:false,hasError:true});
  assert.doesNotMatch(JSON.stringify(result),/fictional-private-detail/);assert.equal(result.cleaned,true);
 }finally{await rm(f.root,{recursive:true,force:true});}
});

test('producer renews without workload for over ten virtual minutes and stops at the original cap',async()=>{
 const original=Date.now;let now=original();Date.now=()=>now;
 const start=now, f=await fixture(start,start+660000);
 let observations=0;
 try{
  await assert.rejects(runProducer({leaseDir:f.leaseDir,evidenceDir:f.evidenceDir,sessionSha:sha(f.sessionRaw),
   expectedInventorySha:'f'.repeat(64),inventoryCheck:()=> 'f'.repeat(64),
   sleep:async ms=>{now+=ms;},
   observe:()=>{observations++;const raws=syntheticRecords();return{raws,evidence:reviewObservation({raws,dns:dnsBase,authority,observedAt:now})};}}));
  assert.ok(now-start>=600000&&now<=start+660000);
  assert.ok(observations>=2);
  const latest=JSON.parse(await readFile(join(f.leaseDir,'lease.json'),'utf8'));
  assert.equal(JSON.parse(latest.manifest).dnsApproval.expiresAt,start+660000);
 }finally{Date.now=original;await rm(f.root,{recursive:true,force:true});}
});
