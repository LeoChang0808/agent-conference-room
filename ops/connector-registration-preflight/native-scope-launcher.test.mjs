import test from 'node:test';
import {DUET_TEST,verifyDuetTestContainers} from './duet-test-profile.mjs';
import assert from 'node:assert/strict';
import {fixture} from './lease-volume-synthetic-fixture.mjs';
import {prepareNativeScope,runNativeScope,NATIVE_WRITER_IMAGE,NATIVE_SCOPE_IMAGES} from './native-scope-launcher.mjs';
const id=x=>x.repeat(64),image=x=>'sha256:'+id(x);
function input(){
 const f=fixture(),e=JSON.parse(f.first),session=JSON.parse(f.session);
 return {label:'ai-office-renewable-synthetic',user:'501:20',networkId:id('a'),holderId:id('b'),relayId:id('c'),inventory:{gateway:'10.253.250.1',ip:'10.253.250.2',subnet:'10.253.250.0/28'},images:{...NATIVE_SCOPE_IMAGES},
 mounts:{resolv:'/synthetic/run/resolv.conf',token:'/synthetic/fictional-marker',relay:[{type:'volume',source:'ai-office-synthetic-edge-socket',destination:'/run/connector-edge'},{type:'bind',source:'/synthetic/control',destination:'/run/connector-edge-control'},{type:'bind',source:'/synthetic/pki',destination:'/run/connector-relay-tls'}]},
 relayEntrypoint:['node'],relayCmd:['ops/connector-edge/https-relay.mjs'],sessionRaw:f.session,firstRaw:f.first,guardReadback:'internal_guard_exact_validated '+e.pins.kernel,inventorySha:id('1'),approvedUntilMs:session.deadlineAt,runDir:'/synthetic/run',leaseDir:'/synthetic/run/lease',evidenceDir:'/synthetic/run/evidence',watchDir:'/synthetic/run/watch',sourceRoot:'/synthetic/source',sourceRevision:'2'.repeat(40)};
}
test('pure exact writer/connector assembly; watchdog plan has fixed scope and separate volumes',()=>{
 const i=input(),p=prepareNativeScope(i);
 assert.equal(p.native.name,i.label+'-lease');assert.equal(p.native.writerImage,NATIVE_WRITER_IMAGE);assert.equal(NATIVE_SCOPE_IMAGES.relay,'sha256:d758e082147070149f2e1071f2adf57bb62c0500e929d37d7b87605c2b5087c5');assert.equal(NATIVE_SCOPE_IMAGES.connector,'sha256:43cd1829dc5741e21a0deae1a7fa4492ddcb635c5465b7f4e0cd9890398a07aa');
 assert.equal(p.native.createWriterArgs[p.native.createWriterArgs.indexOf('--network')+1],'none');
 assert.equal(p.native.createWriterArgs.filter(v=>v==='--mount').length,1);
 assert.ok(!p.native.createWriterArgs.join(' ').includes('fictional-marker'));
 assert.ok(p.connectorArgs.includes('type=volume,src='+p.native.name+',dst=/run/approved-lease,volume-nocopy,readonly'));
 assert.ok(p.connectorArgs.includes('container:'+i.holderId));assert.equal(p.connectorArgs.filter(v=>v==='--mount').length,3);
 const w=p.makeWatchdog({writerId:id('1'),connectorId:id('2'),producerPid:10,parentPid:20,producerStart:'Mon Jan  1 00:00:00 2027',parentStart:'Mon Jan  1 00:00:00 2027'});
 assert.equal(w.volume.name,p.native.name);assert.equal(w.volume.writerId,id('1'));assert.equal(w.images.connector,i.images.connector);assert.equal(w.readyPath,i.watchDir+'/ready');assert.equal(w.startedPath,i.watchDir+'/started');
});
test('default-off dry run ignores adapter entirely, no path reads or startup',async()=>{
 const i=input(),adapter=new Proxy({},{get(){throw Error('any adapter use violates dry-run');}});
 assert.deepEqual(await runNativeScope(i,{adapter}),{state:'dry_run',writerNetwork:'none',connectorLease:'readonly_volume',deadline:JSON.parse(i.sessionRaw).deadlineAt});
});
test('reject wrong writer image, guard pin, direct mount, deadline, unsafe paths, duplicate scope and malformed session',()=>{
 const mutations=[
  x=>x.images.writer=image('0'),x=>x.images.connector=image('0'),x=>x.images.relay=image('0'),x=>x.images.relay='sha256:3da885c52512cc584bcfee2a3b89f3e22145f7d0fb02d70593b368952bb98759',x=>x.guardReadback='internal_guard_exact_validated '+id('0'),
  x=>x.mounts.relay[0].source='ai-office-direct-dot-socket',
  x=>x.approvedUntilMs=Date.now()+1000,x=>x.mounts.token='/docker.sock',
  x=>x.mounts.resolv='/other/resolv.conf',x=>x.leaseDir='/synthetic/elsewhere/lease',
  x=>x.relayId=x.holderId,x=>x.sessionRaw='{}',x=>x.mounts.relay.push({type:'bind',source:'/synthetic/extra',destination:'/run/extra'}),
  x=>x.sourceRevision='floating-head',x=>x.user='0:0'
 ];
 for(const mutate of mutations){const i=input();mutate(i);assert.throws(()=>prepareNativeScope(i));}
});
test('expired lease never enters even dry run; no stale bootstrap accepted',()=>{
 const i=input(),session=JSON.parse(i.sessionRaw);assert.throws(()=>prepareNativeScope(i,{now:session.deadlineAt+1}));
});

import {mkdtempSync,mkdirSync,chmodSync,writeFileSync,readFileSync,existsSync,rmSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
function mockRun({badWriterMarker=false,volumeCollision=false}={}){
 const i=input(),root=realpathSync(mkdtempSync(join(realpathSync(tmpdir()),'native-scope-unit-')));
 chmodSync(root,0o700);i.user=process.getuid()+':'+process.getgid();i.runDir=root;i.leaseDir=join(root,'lease');i.evidenceDir=join(root,'evidence');i.watchDir=join(root,'watch');i.mounts.resolv=join(root,'resolv.conf');
 for(const p of [i.leaseDir,i.evidenceDir,i.watchDir])mkdirSync(p,{mode:0o700});
 writeFileSync(join(i.leaseDir,'session.json'),i.sessionRaw,{mode:0o600});writeFileSync(join(i.leaseDir,'lease.json'),i.firstRaw,{mode:0o600});writeFileSync(i.mounts.resolv,'nameserver 127.0.0.1\n',{mode:0o600});
 const v=i.label+'-lease',writerId=id('1'),connectorId=id('2'),key='ai-office.synthetic';
 const c=new Map([[i.holderId,{Id:i.holderId,Config:{Labels:{[key]:i.label}},State:{Running:true}}],[i.relayId,{Id:i.relayId,Config:{Labels:{[key]:i.label}},State:{Running:true}}]]);
 const n=new Map([[i.networkId,{Id:i.networkId,Labels:{[key]:i.label},Containers:{}}]]),vol=new Map(volumeCollision?[[v,{Name:v,Labels:{[key]:'unrelated'}}]]:[]);
 const events=[],marker=(name,text)=>writeFileSync(join(i.watchDir,name),text,{mode:0o600,flag:'wx'});
 const adapter={revision:()=>i.sourceRevision,clean:()=>true,lstart:()=> 'Mon Jan  1 00:00:00 2027',
  inspect(kind,k){if(kind==='image')return {Id:k};const x=(kind==='container'?c:kind==='network'?n:vol).get(k);assert.ok(x);return x;},
  docker(args){
   events.push(args[0]+' '+args[1]);
   if(args[0]==='volume'&&args[1]==='ls')return [...vol.keys()].join('\n');
   if(args[0]==='volume'&&args[1]==='create'){assert.ok(!vol.has(v));vol.set(v,{Name:v,Labels:{[key]:i.label}});return v;}
   if(args[0]==='volume'&&args[1]==='rm'){vol.delete(args[2]);return args[2];}
   if(args[0]==='create'){
    const writer=args.includes(NATIVE_WRITER_IMAGE),k=writer?writerId:connectorId;
    c.set(k,{Id:k,Config:{Labels:{[key]:i.label},Entrypoint:['node','/registration/ops/connector-registration-preflight/renewable-registration.mjs']},State:{Running:false}});return k;
   }
   if(args[0]==='start'){c.get(args[1]).State.Running=true;return args[1];}
   if(args[0]==='rm'){c.delete(args[2]);return args[2];}
   if(args[0]==='ps')return args.includes('--filter')?'':[...c.keys()].join('\n');
   if(args[0]==='network'&&args[1]==='ls')return [...n.keys()].join('\n');
   if(args[0]==='network'&&args[1]==='rm'){n.delete(args[2]);return args[2];}
   throw Error('unexpected mock operation');
  },
  spawn(file,args,flag){
   events.push(flag);const p={pid:flag==='AI_OFFICE_VOLUME_PRODUCER'?101:102,exitCode:null,signalCode:null,kill(){this.exitCode=0;}};
   if(flag==='AI_OFFICE_VOLUME_PRODUCER')marker('writer-ready',badWriterMarker?'wrong\n':'writer-ready\n');
   else {const plan=JSON.parse(readFileSync(args[0],'utf8'));assert.equal(plan.volume.writerId,writerId);assert.equal(plan.images.relay,i.images.relay);marker('ready','renewable-watchdog-ready\n');}
   return p;
  }};
 let stop=false;const wait=async()=>{if(existsSync(join(i.watchDir,'started'))&&!existsSync(join(i.watchDir,'armed')))marker('armed','renewable-watchdog-armed\n');};
 return {i,adapter,events,stopRequested:()=>stop,onStarted:()=>{stop=true;},wait,dispose:()=>rmSync(root,{recursive:true,force:true}),vol};
}
for(const profile of ['ordinary',DUET_TEST.name])test(profile+' mock orchestration retains ready gates and exact scoped cleanup',async()=>{
 const m=mockRun();
 if(profile===DUET_TEST.name)Object.assign(m.i,{profile,sourceRevision:DUET_TEST.sourceRevision,
  images:{...m.i.images,relay:DUET_TEST.relay}});
 try{
  const r=await runNativeScope(m.i,{enable:true,adapter:m.adapter,stopRequested:m.stopRequested,onStarted:m.onStarted,wait:m.wait});
  assert.equal(r.reason,'owner_stop');assert.equal(r.cleaned,true);
  assert.ok(m.events.indexOf('AI_OFFICE_VOLUME_PRODUCER')<m.events.indexOf('AI_OFFICE_RENEWABLE_WATCHDOG'));
  assert.ok(m.events.indexOf('AI_OFFICE_RENEWABLE_WATCHDOG')<m.events.indexOf('start '+id('2')));
  assert.equal(m.vol.size,0);
 }finally{m.dispose();}
});
test('bad ready marker refuses before connector start and cleans only scoped resources',async()=>{
 const m=mockRun({badWriterMarker:true});try{
  const r=await runNativeScope(m.i,{enable:true,adapter:m.adapter,wait:m.wait});
  assert.equal(r.reason,'launch_refused');assert.equal(r.cleaned,true);
  assert.ok(!m.events.some(x=>x.startsWith('start ')));assert.equal(m.vol.size,0);
 }finally{m.dispose();}
});
test('preexisting same-name volume is never reused or removed, no connector start',async()=>{
 const m=mockRun({volumeCollision:true});try{
  const r=await runNativeScope(m.i,{enable:true,adapter:m.adapter,wait:m.wait});
  assert.equal(r.reason,'launch_refused');assert.equal(r.cleaned,false);
  assert.ok(!m.events.some(x=>x.startsWith('start ')||x==='volume rm'));assert.equal(m.vol.size,1);
 }finally{m.dispose();}
});

test('Duet relay requires the explicit profile and exact source, with normal rollback pins still accepted',async()=>{
 const i=input(),sdk={...i,profile:DUET_TEST.name,sourceRevision:DUET_TEST.sourceRevision,
  images:{...i.images,relay:DUET_TEST.relay}};
 assert.equal(prepareNativeScope(sdk).makeWatchdog({
  writerId:id('1'),connectorId:id('2'),producerPid:10,parentPid:20,
 }).images.relay,DUET_TEST.relay);
 assert.throws(()=>prepareNativeScope({...sdk,sourceRevision:i.sourceRevision}));
 assert.throws(()=>prepareNativeScope({...sdk,images:i.images}));
 assert.throws(()=>prepareNativeScope({...i,images:sdk.images}));
 assert.ok(prepareNativeScope(i));
});

test('Duet runtime checks require the actual SDK entry point, exact Core and disjoint socket volumes',async()=>{
 const config={publicHost:'fixture.invalid',edgeControlDir:'/fictional/control',
  edgeSocketVolume:'ai-office-fictional-edge-socket',coreContainerId:id('d')};
 const edge={Image:DUET_TEST.edge,Path:'node',Args:['ops/connector-edge/duet-test.mjs'],Config:{Env:[
  'CONNECTOR_EDGE_ENABLED=true','CONNECTOR_EDGE_PUBLIC_HOST=fixture.invalid',
  'CONNECTOR_EDGE_SOCKET=/run/connector-edge/edge.sock','CONNECTOR_EDGE_CONTROL=/run/connector-edge-control',
  'CONNECTOR_EDGE_CORE_SOCKET=/run/ai-office-edge-link/core.sock','CONNECTOR_EDGE_CORE_VOLUME=ai-office-edge-link-fictional',
  'CONNECTOR_EDGE_DUET_OAUTH=true','CONNECTOR_EDGE_DOT_DIRECT=true',
  'CONNECTOR_EDGE_MEETING=true','CONNECTOR_EDGE_DOT_DIRECT_SOCKET=/run/direct-dot/dot.sock',
 ]},Mounts:[
  {Destination:'/run/connector-edge-control',Source:'/host_mnt/fictional/control',Type:'bind',RW:false},
  {Destination:'/run/direct-dot',Name:'fictional-direct',Type:'volume',RW:true},
  {Destination:'/run/ai-office-edge-link',Name:'ai-office-edge-link-fictional',Type:'volume',RW:false},
 ]};
 const core={Id:config.coreContainerId,Image:DUET_TEST.core,State:{Running:true},
  Path:'/usr/local/bin/node',Args:['/runner/ops/seat-test-runtime/role.mjs','core'],
  Mounts:[{Destination:'/edge-link',Name:'ai-office-edge-link-fictional',Type:'volume',RW:true}]};
 verifyDuetTestContainers(config,edge,core);
 for(const mutate of [
  (e)=>e.Args=['ops/connector-edge/edge.mjs'],(e)=>e.Mounts[1].Name=config.edgeSocketVolume,
  (e)=>e.Mounts[0].Source='/fictional/other-control',(e)=>e.Config.Env.push('CONNECTOR_EDGE_DOT_DIRECT=false'),
  (e,c)=>c.Image=image('e'),(e,c)=>c.State.Running=false,(e,c)=>c.Mounts[0].Name='ai-office-edge-link-other',
 ]){
  const a=structuredClone(edge),b=structuredClone(core);mutate(a,b);
  assert.throws(()=>verifyDuetTestContainers(config,a,b));
 }
});
