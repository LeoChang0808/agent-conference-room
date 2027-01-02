#!/opt/homebrew/bin/node
// Source-only outer integration template. Explicit fresh Test approval +
// independently verified Worker disabled required before --release.
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {execFileSync,spawn} from 'node:child_process';
import {existsSync,lstatSync,realpathSync,readFileSync,writeFileSync,mkdirSync,openSync,fsyncSync,closeSync,fstatSync,constants} from 'node:fs';
import {resolve,join,dirname} from 'node:path';
import {performance} from 'node:perf_hooks';
import {isIP} from 'node:net';
import {testWindowCutoff} from '../../cloudflare-room/src/office-room-seat-operator-cli.mjs';
let SRC;
let REV;
const DOCKER='/Applications/Docker.app/Contents/Resources/bin/docker';
const NODE='/opt/homebrew/bin/node';
const HOLDER='sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298';
const GUARD='sha256:92574a09dd700634356e6488d97c73382b077d8634c36e737a6f95d2c27fe37d';
const CONNECTOR='sha256:43cd1829dc5741e21a0deae1a7fa4492ddcb635c5465b7f4e0cd9890398a07aa';
const RELAY='sha256:d758e082147070149f2e1071f2adf57bb62c0500e929d37d7b87605c2b5087c5';
const WRITER='sha256:85a9293a069756b5f8345349f8445e07c3e369c77fef3bcc302d67a86aef600c';
const EDGE='sha256:a602dfd4b1eda52b9737d7f6dca22e8df698dc1d3a8760fe1ce8b10846cec68c';
let HOST;

const EVIDENCE_SHA='cd275cda3633796bd5322b736932cba935084e3965dd5c0fe5fd20951d551961';
const PATH_ENV={PATH:'/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin',HOME:process.env.HOME,LC_ALL:'C'};
const sha=x=>createHash('sha256').update(x).digest('hex'),canon=x=>Array.isArray(x)?'['+x.map(canon).join(',')+']':x!==null&&typeof x==='object'?'{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+canon(x[k])).join(',')+'}':JSON.stringify(x);
const digest=x=>sha(canon(x));
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const path=x=>assert.ok(typeof x==='string'&&x.startsWith('/')&&resolve(x)===x&&x!=='/'&&!x.endsWith('/docker.sock'));
const uid=process.getuid(),gid=process.getgid(),user=uid+':'+gid;
const fields=['schema','mode','scopeDir','sourceRoot','sourceRevision','publicHost','edgeContainerId','edgeImage','edgeSocketVolume','edgeControlDir','pkiDir','tokenFile','officialEvidenceFile','officialEvidenceSha','uidgid','approvedUntilMs','certificateNotAfterMs','releaseApproval','workerDisabledVerifiedAtMs'];
function ownerDir(p){path(p);const st=lstatSync(p);assert.ok(st.isDirectory()&&!st.isSymbolicLink()&&realpathSync(p)===p&&st.uid===uid&&(st.mode&0o777)===0o700);}
function ownerFile(p,max=196608){path(p);ownerDir(dirname(p));const fd=openSync(p,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);try{const s=fstatSync(fd);assert.ok(s.isFile()&&s.uid===uid&&(s.mode&0o777)===0o600&&s.nlink===1&&s.size>0&&s.size<=max);const b=readFileSync(fd);assert.equal(b.length,s.size);return b;}finally{closeSync(fd);}}
function writeExclusive(p,data){const fd=openSync(p,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{writeFileSync(fd,data);fsyncSync(fd);}finally{closeSync(fd);}}
function command(file,args,{input,timeout=12000}={}){return execFileSync(file,args,{encoding:'utf8',timeout,maxBuffer:1024*1024,env:PATH_ENV,stdio:[input===undefined?'ignore':'pipe','pipe','pipe'],...(input===undefined?{}:{input})}).trim();}
const d=(args,opts)=>command(DOCKER,args,opts);
const inspect=(kind,id)=>JSON.parse(d([kind,'inspect',id]))[0];
const knownImage=id=>assert.equal(inspect('image',id).Id,id);
async function configRead(p){
 const c=JSON.parse(ownerFile(p));
 const profile=Object.hasOwn(c,'profile')?await import('./duet-test-profile.mjs'):null;
 const sdk=profile?.DUET_TEST;
 const probe=Object.hasOwn(c,'liveProbe');
 assert.ok(!probe||sdk);
 assert.deepEqual(Object.keys(c).sort(),(sdk?[...fields,'profile','coreContainerId','coreImage',...(probe?['liveProbe']:[])]:[...fields]).sort());
 if(probe){
  const p=c.liveProbe;
  assert.deepEqual(Object.keys(p).sort(),['bearer','ca','cert','key','requestId']);
  for(const k of ['bearer','ca','cert','key']){path(p[k]);assert.ok(!p[k].includes(','));}
  assert.equal(new Set([p.bearer,p.ca,p.cert,p.key,c.tokenFile]).size,5);
  assert.match(p.requestId,/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
 }
 if(sdk){
  assert.equal(c.profile,sdk.name);assert.equal(c.sourceRevision,sdk.sourceRevision);
  assert.equal(c.coreImage,sdk.core);assert.match(c.coreContainerId,/^[a-f0-9]{64}$/);
  assert.notEqual(c.coreContainerId,c.edgeContainerId);
 }assert.equal(c.schema,'ai-office-native-outer.v1');assert.ok(['synthetic','test'].includes(c.mode));
 assert.equal(c.edgeImage,sdk?.edge??EDGE);assert.match(c.sourceRevision,/^[a-f0-9]{40}$/);assert.equal(c.uidgid,user);assert.ok(uid>0);assert.match(c.edgeContainerId,/^[a-f0-9]{64}$/);
 assert.match(c.edgeSocketVolume,/^ai-office-[a-z0-9_-]+-edge-socket$/);assert.ok(!c.edgeSocketVolume.includes('direct'));
 if(c.mode==='synthetic'){assert.equal(c.publicHost,'office-test.invalid');assert.equal(c.releaseApproval,'none');assert.equal(c.workerDisabledVerifiedAtMs,0);}
 else{assert.match(c.publicHost,/^[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/);assert.equal(c.releaseApproval,'explicit-fresh-approved-test');assert.ok(Number.isSafeInteger(c.workerDisabledVerifiedAtMs)&&c.workerDisabledVerifiedAtMs>0);}
 for(const k of ['scopeDir','sourceRoot','edgeControlDir','pkiDir','tokenFile','officialEvidenceFile'])path(c[k]);
 assert.equal(new Set(['scopeDir','sourceRoot','edgeControlDir','pkiDir','tokenFile','officialEvidenceFile'].map(k=>c[k])).size,6);ownerDir(c.scopeDir);
 if(c.mode==='test')assert.equal(c.officialEvidenceSha,EVIDENCE_SHA);else assert.match(c.officialEvidenceSha,/^[a-f0-9]{64}$/);
 assert.ok(Number.isSafeInteger(c.approvedUntilMs)&&Number.isSafeInteger(c.certificateNotAfterMs)&&c.approvedUntilMs>0&&c.certificateNotAfterMs>0);
 return {c,profile};
}
const number=ip=>{assert.equal(isIP(ip),4);return ip.split('.').reduce((n,x)=>n*256+Number(x),0);};
const dotted=x=>[24,16,8,0].map(s=>(x>>>s)&255).join('.');
function cidr(input){const [a,b]=input.split('/'),parts=a.split('.');assert.ok(parts.length<=4&&parts.every(x=>/^\d{1,3}$/.test(x)&&Number(x)<=255));const bits=b===undefined?parts.length*8:Number(b);assert.ok(Number.isInteger(bits)&&bits>=0&&bits<=32);const n=number([...parts,...Array(4-parts.length).fill('0')].map(Number).join('.')),width=2**(32-bits);return dotted(Math.floor(n/width)*width)+'/'+bits;}
const span=x=>{const [a,b='32']=x.split('/'),n=number(a),w=2**(32-Number(b));return[n,n+w-1];};
const overlap=(a,b)=>{const [x,y]=span(a),[z,w]=span(b);return x<=w&&z<=y;};
const uniq=x=>[...new Set(x)];
function hostInfo(){
 const ifc=command('/sbin/ifconfig',[]),rt=command('/usr/sbin/netstat',['-rn','-f','inet']);const hosts=[],gateways=[],lan=[],routes=[];
 for(const line of ifc.split('\n')){
  const m=/^\s+inet ([0-9.]+)(?: --> ([0-9.]+))? netmask (0x[0-9a-f]+)(?: |$)/.exec(line);if(!m)continue;
  hosts.push(m[1]);const mask=Number.parseInt(m[3],16)>>>0,bits=mask.toString(2).replace(/0/g,'').length;assert.equal(mask,bits===0?0:(0xffffffff<<(32-bits))>>>0);lan.push(cidr(m[1]+'/'+bits));
 }
 for(const line of rt.split('\n')){
  const v=line.trim().split(/\s+/);if(v.length<4||!/^(default|[0-9.]+(?:\/[0-9]+)?)$/.test(v[0])||v[1].includes(':'))continue;
  if(isIP(v[1])===4)gateways.push(v[1]);else assert.match(v[1],/^link#[0-9]+$/);
  if(v[0]!=='default')routes.push(cidr(v[0]));
 }
 assert.ok(hosts.length&&gateways.length&&lan.length);return{ifc,rt,hosts:uniq(hosts),gateways:uniq(gateways),lan:uniq(lan),routes:uniq(routes)};
}
function dockerSubnets(){const ids=d(['network','ls','-q','--no-trunc']).split('\n').filter(Boolean);return ids.flatMap(id=>inspect('network',id).IPAM.Config??[]).map(x=>x.Subnet).filter(x=>typeof x==='string'&&!x.includes(':')).map(cidr);}
function chooseSubnet(host){const used=[...host.lan,...host.routes,...dockerSubnets()];for(const c of ['10.253.250.0/28','10.253.251.0/28','172.29.250.0/28','192.168.240.0/28'])if(!used.some(x=>overlap(c,x)))return c;throw Error('no nonoverlapping approved candidate subnet');}
function expectedKernel(template,approval){
 const list=[...approval.hostIPv4,...approval.gatewayIPv4,...approval.lanCIDRs,...approval.localCIDRs].map(span).sort((a,b)=>a[0]-b[0]||a[1]-b[1]),merged=[];
 for(const r of list){const p=merged.at(-1);if(p&&r[0]<=p[1]+1)p[1]=Math.max(p[1],r[1]);else merged.push([...r]);}
 const elem=merged.map(([a,b])=>{if(a===b)return dotted(a);const n=b-a+1,lg=Math.log2(n);return Number.isInteger(lg)&&a%n===0?{prefix:{addr:dotted(a),len:32-lg}}:{range:[dotted(a),dotted(b)]};});
 template.find(x=>x.set?.name==='local_deny4').set.elem=elem;
 template.find(x=>x.set?.name==='tunnel4').set.elem=[...approval.approvedQuicEndpoints].sort((a,b)=>number(a)-number(b));return template;
}
function officialSemantic(e){const map=new Map(e.records.map(x=>[x.name+' '+x.type,x.values]));const s=e.dnsSnapshotFields;const qs=[[s.srvName,'SRV'],[s.targets[0].name,'A'],[s.targets[1].name,'A'],[s.targets[0].name,'AAAA'],[s.targets[1].name,'AAAA'],[s.txtName,'TXT']];return digest(qs.map(([name,type])=>{let values=map.get(name+' '+type);assert.ok(Array.isArray(values));if(type==='SRV')values=values.map(v=>{const [p,w,port,n]=v.split(' ');return{name:n.replace(/\.$/,''),priority:Number(p),weight:Number(w),port:Number(port)};});return{name,type,values:[...values].sort((a,b)=>canon(a).localeCompare(canon(b),'en'))};}));}
// Docker Desktop may expose bind source with its fixed VM /host_mnt prefix
// when a named volume is attached as well. Verify the exact preapproved host
// source OR its exact VM representation, never arbitrary readback learning.
function pinRelayMounts(actual,expected){
 assert.equal(actual.length,expected.length);const pinned=[];
 for(const approved of expected){
  const matches=actual.filter(m=>m.Destination===approved.destination);assert.equal(matches.length,1);
  const m=matches[0];assert.equal(m.Type,approved.type);assert.equal(m.RW,false);
  if(approved.type==='volume'){assert.equal(m.Name,approved.source);pinned.push({...approved});}
  else{path(approved.source);assert.ok(m.Source===approved.source||m.Source==='/host_mnt'+approved.source);
    pinned.push({...approved,source:m.Source});}
 }
 return pinned;
}
const labelKey='ai-office.synthetic';
function scopeAbsent(ids,network){
 try{const containers=d(['ps','-a','-q','--no-trunc']).split('\n'),networks=d(['network','ls','-q','--no-trunc']).split('\n');return ids.every(id=>!containers.includes(id))&&(!network||!networks.includes(network));}catch{return false;}
}
function clean(ids,network,label){
 const errors=[],owned=new Set();
 for(const id of ids)try{const x=inspect('container',id);assert.equal(x.Id,id);assert.equal(x.Config.Labels[labelKey],label);owned.add(id);}
 catch{try{if(d(['ps','-a','-q','--no-trunc']).split('\n').includes(id))errors.push('ownership');}catch{errors.push('daemon');}}
 // Application components are independent owned members; preserve holder/net
 // if any dependent ownership/daemon check failed, never touch unknown member.
 for(const id of ids.slice(1).reverse())if(owned.has(id))try{d(['rm','-f',id]);}catch{errors.push('container');}
 if(!errors.length&&ids[0]&&owned.has(ids[0]))try{d(['rm','-f',ids[0]]);}catch{errors.push('holder');}
 if(network&&!errors.length)try{const n=inspect('network',network);assert.equal(n.Id,network);assert.equal(n.Labels[labelKey],label);assert.deepEqual(Object.keys(n.Containers??{}),[]);d(['network','rm',network]);}catch{try{if(d(['network','ls','-q','--no-trunc']).split('\n').includes(network))errors.push('network');}catch{errors.push('daemon');}}
 return errors.length===0&&scopeAbsent(ids,network);
}
const aliveChild=p=>p?.exitCode===null&&p?.signalCode===null;
const STOP='stop';
async function main(){
 const args=process.argv.slice(2);assert.ok(args.length===2&&['--dry-run','--release','--stop','--check-live'].includes(args[0]));const [mode,cfg]=args,{c,profile}=await configRead(cfg);SRC=c.sourceRoot;REV=c.sourceRevision;HOST=c.publicHost;
 const sdk=profile?.DUET_TEST,relayImage=sdk?.relay??RELAY;
 const runDir=join(c.scopeDir,'native-renewable-run');
 const livePath=join(c.scopeDir,'live.sock');
 const cutoff=mode==='--stop'?undefined:testWindowCutoff(process.env);
 if(cutoff!==undefined){
  assert.ok(sdk&&c.mode==='test'&&c.approvedUntilMs===cutoff);
  if(mode!=='--dry-run')assert.ok(Date.now()<cutoff);
 }
 if(mode==='--check-live'){
  assert.ok(sdk&&c.mode==='test'&&c.liveProbe);
  const {requireNativeLiveGate}=await import('./native-live-gate.mjs');
  await requireNativeLiveGate(livePath,digest(c));
  console.log('native_live_verified');return;
 }
 if(mode==='--stop'){ownerDir(runDir);writeExclusive(join(runDir,STOP),'stop\n');console.log('stop_requested');return;}
 // Dry run does not read sourceRoot, token, PKI, evidence, Docker or network.
 if(mode==='--dry-run'){console.log('native_outer_config_ok_default_inert');return;}
 assert.equal(c.mode,'test');assert.equal(c.releaseApproval,'explicit-fresh-approved-test');
 // Run the SDK supervisor in the owner's dedicated terminal, independent of
 // an agent turn. No installation, background restart or inherited approvals.
 if(sdk)assert.ok(c.liveProbe&&Buffer.byteLength(livePath)<=100&&process.stdin.isTTY&&process.stdout.isTTY&&!existsSync(livePath));
 const now=Date.now();assert.ok(c.workerDisabledVerifiedAtMs<=now&&now-c.workerDisabledVerifiedAtMs<=120000);
 assert.ok(c.approvedUntilMs>now&&c.approvedUntilMs-now<=7200000);
 const git=command('/usr/bin/git',['-C',SRC,'rev-parse','HEAD']);assert.equal(git,REV);
 assert.equal(command('/usr/bin/git',['-C',SRC,'status','--porcelain']),'');
 const start=Date.now(),mono=performance.now(),deadline=Math.min(start+7200000,c.approvedUntilMs,c.certificateNotAfterMs);
 assert.ok(deadline-start>=180000,'insufficient approved window');
 mkdirSync(runDir,{mode:0o700});ownerDir(runDir);
 const leaseDir=join(runDir,'lease'),evidenceDir=join(runDir,'evidence'),watchDir=join(runDir,'watch');
 for(const dir of [leaseDir,evidenceDir,watchDir])mkdirSync(dir,{mode:0o700});
 const stopPath=join(runDir,STOP),label='ai-office-renewable-'+randomBytes(6).toString('hex'),ids=[];
 let net=null,stage='initial',reason='launch_failed',cleaned=false,handedOff=false;
 let requestedStop=false;const requestStop=()=>{requestedStop=true;};process.once('SIGTERM',requestStop);process.once('SIGINT',requestStop);process.once('SIGHUP',requestStop);
 const remaining=()=>Math.min(deadline-Date.now(),(deadline-start)-(performance.now()-mono));
 const common=['--pull','never','--label',labelKey+'='+label,'--read-only','--cap-drop','ALL','--security-opt','no-new-privileges:true','--restart','no','--user',user];
 try{
  stage='local_review';for(const image of [HOLDER,GUARD,CONNECTOR,relayImage,WRITER,c.edgeImage,...(sdk?[sdk.core]:[])])knownImage(image);
  assert.equal(inspect('volume',c.edgeSocketVolume).Name,c.edgeSocketVolume);
  const edge=inspect('container',c.edgeContainerId);assert.equal(edge.Id,c.edgeContainerId);assert.equal(edge.Image,c.edgeImage);assert.equal(edge.State.Running,true);assert.equal(edge.HostConfig.NetworkMode,'none');assert.deepEqual(edge.HostConfig.PortBindings??{},{});
  const edgeMounts=edge.Mounts.filter(m=>m.Destination==='/run/connector-edge');assert.equal(edgeMounts.length,1);assert.equal(edgeMounts[0].Type,'volume');assert.equal(edgeMounts[0].Name,c.edgeSocketVolume);assert.equal(edgeMounts[0].RW,true);
  if(sdk)profile.verifyDuetTestContainers(c,edge,inspect('container',c.coreContainerId));
  ownerDir(c.edgeControlDir);ownerDir(c.pkiDir);
  const ready=lstatSync(join(c.edgeControlDir,'run'));assert.ok(ready.isFile()&&!ready.isSymbolicLink()&&ready.uid===uid&&(ready.mode&0o022)===0&&!existsSync(join(c.edgeControlDir,'kill')));
  const cert=command('/usr/bin/openssl',['x509','-in',join(c.pkiDir,'server.pem'),'-noout','-enddate','-text']);assert.ok(cert.includes('DNS:'+HOST));assert.equal(Date.parse(/notAfter=(.+)/.exec(cert)[1]),c.certificateNotAfterMs);
  // Token metadata only; script NEVER reads its contents.
  const token=lstatSync(c.tokenFile);assert.ok(token.isFile()&&!token.isSymbolicLink()&&token.uid===uid&&token.nlink===1&&(token.mode&0o777)===0o600);
  const evidenceRaw=readFileSync(c.officialEvidenceFile);assert.equal(sha(evidenceRaw),EVIDENCE_SHA);const official=JSON.parse(evidenceRaw);
  const {reviewObservation,buildLeaseEnvelope,observeGlobalAuthoritative,inventoryDigest,captureHostInventoryDigest}=await import(SRC+'/ops/connector-registration-preflight/renewable-producer.mjs');
  const {reviewedExpectedKernel}=await import(SRC+'/ops/connector-egress-policy/reviewed-synthetic-fixture.mjs');
  stage='holder';const subnet=chooseSubnet(hostInfo()),gateway=dotted(span(subnet)[0]+1);
  net=d(['network','create','--driver','bridge','--subnet',subnet,'--gateway',gateway,'--label',labelKey+'='+label,label+'-net']);
  const h=d(['run','-d',...common,'--network',net,'--entrypoint','node',HOLDER,'-e','setInterval(()=>{},1000)']);ids.push(h);
  const n=inspect('network',net),hi=inspect('container',h);assert.equal(n.Internal,false);assert.equal(n.EnableIPv6,false);assert.deepEqual(Object.keys(n.Containers??{}),[h]);assert.equal(n.IPAM.Config[0].Subnet,subnet);assert.equal(n.IPAM.Config[0].Gateway,gateway);
  const holderIp=Object.values(hi.NetworkSettings.Networks)[0].IPAddress;
  const current=hostInfo(),inventorySha=inventoryDigest(current.ifc,current.rt);assert.equal(captureHostInventoryDigest(),inventorySha);
  const staticDns=official.dnsSnapshotFields,endpoints=staticDns.targets.flatMap(t=>t.addresses);
  assert.equal(endpoints.length,20);assert.deepEqual([...endpoints].sort(),[...official.requestedEgress.quicEndpoints].sort());
  const endpointApproval={approvedQuicEndpoints:endpoints,approvedResolverIPv4:null,hostIPv4:uniq([...current.hosts,holderIp]),gatewayIPv4:uniq([...current.gateways,gateway]),lanCIDRs:uniq(current.lan),localCIDRs:uniq([...current.routes,subnet])};
  stage='fresh_dns';assert.ok(remaining()>=150000);
  const authority=official.authoritativeServer,{raws,evidence}=observeGlobalAuthoritative(staticDns,authority);
  assert.equal(evidence.recordSetSha256,officialSemantic(official));assert.deepEqual(reviewObservation({raws,dns:staticDns,authority,observedAt:evidence.observedAt}),evidence);assert.equal(captureHostInventoryDigest(),inventorySha);
  const expiresAt=Math.min(deadline,evidence.observedAt+300000,evidence.observedAt+1000*Math.min(...Object.values(evidence.ttlSeconds)));assert.ok(expiresAt-Date.now()>120000);
  const dnsApproval={issuedAt:evidence.observedAt,expiresAt,...staticDns,endpointApproval};
  const baseManifest=JSON.stringify({schema:'ai-office-guard-validation.v1',dnsApproval,expectedKernel:expectedKernel(reviewedExpectedKernel(),endpointApproval)});
  const sessionId=randomBytes(16).toString('hex'),first=buildLeaseEnvelope({sessionId,sequence:1,baseManifest,evidence,deadlineAt:deadline,expectedRecordSetSha256:evidence.recordSetSha256}),e=JSON.parse(first);
  const sessionRaw=JSON.stringify({schema:'ai-office-renewable-session.v1',sessionId,issuedAt:start,deadlineAt:deadline,authority,recordSetSha256:evidence.recordSetSha256,initialEnvelopeSha256:sha(first),policySha256:e.pins.policy,kernelSha256:e.pins.kernel});
  const sessionSha=sha(sessionRaw);writeExclusive(join(leaseDir,'session.json'),sessionRaw);writeExclusive(join(leaseDir,'lease.json'),first);writeExclusive(join(evidenceDir,'observation-1.json'),JSON.stringify({raws,evidence}));
  writeExclusive(join(runDir,'manifest.json'),e.manifest);writeExclusive(join(runDir,'pins.json'),JSON.stringify({...e.pins,sessionSha,inventorySha,deadline}));
  const resolv=join(runDir,'resolv.conf');writeExclusive(resolv,'nameserver 127.0.0.1\n');
  stage='guard';const guarded=d(['run','--rm','-i','--pull','never','--network','container:'+h,'--read-only','--cap-drop','ALL','--cap-add','NET_ADMIN','--user','0:0','--security-opt','no-new-privileges:true','-e','AI_OFFICE_INTERNAL_GUARD_VALIDATION=true','-e','APPROVED_MANIFEST_SHA='+e.pins.manifest,'-e','APPROVED_DNS_SHA='+e.pins.dns,'-e','APPROVED_POLICY_SHA='+e.pins.policy,'-e','APPROVED_KERNEL_SHA='+e.pins.kernel,GUARD],{input:e.manifest,timeout:20000});assert.equal(guarded,'internal_guard_exact_validated '+e.pins.kernel);
  assert.deepEqual(Object.keys(inspect('network',net).Containers??{}),[h]);assert.ok(Date.now()<expiresAt-90000);
  stage='relay';
  const r=d(['run','-d',...common,'--network','container:'+h,'--mount','type=volume,src='+c.edgeSocketVolume+',dst=/run/connector-edge,readonly','--mount','type=bind,src='+c.edgeControlDir+',dst=/run/connector-edge-control,readonly','--mount','type=bind,src='+c.pkiDir+',dst=/run/connector-relay-tls,readonly',
   '-e','CONNECTOR_RELAY_ENABLED=true','-e','CONNECTOR_RELAY_LISTEN=127.0.0.1:8443','-e','CONNECTOR_RELAY_TLS_CERT=/run/connector-relay-tls/server.pem','-e','CONNECTOR_RELAY_TLS_KEY=/run/connector-relay-tls/server.key','-e','CONNECTOR_RELAY_CLIENT_CA=/run/connector-relay-tls/client-ca.pem','-e','CONNECTOR_RELAY_EDGE_SOCKET=/run/connector-edge/edge.sock','-e','CONNECTOR_RELAY_CONTROL=/run/connector-edge-control','-e','CONNECTOR_RELAY_PUBLIC_HOST='+HOST,'-e','CONNECTOR_RELAY_OAUTH=true','--entrypoint','node',relayImage,'ops/connector-edge/https-relay.mjs']);ids.push(r);
  await sleep(500);const relayReadback=inspect('container',r);assert.equal(relayReadback.State.Running,true);
  const relayMounts=pinRelayMounts(relayReadback.Mounts,[{type:'volume',source:c.edgeSocketVolume,destination:'/run/connector-edge'},{type:'bind',source:c.edgeControlDir,destination:'/run/connector-edge-control'},{type:'bind',source:c.pkiDir,destination:'/run/connector-relay-tls'}]);
  stage='native_integration';
  const {runNativeScope,NATIVE_SCOPE_IMAGES,DUET_SCOPE_IMAGES}=sdk
   ?await import('./native-scope-launcher.mjs')
   :await import(SRC+'/ops/connector-registration-preflight/native-scope-launcher.mjs');
  const images=sdk?DUET_SCOPE_IMAGES:NATIVE_SCOPE_IMAGES;
  assert.deepEqual(images,{holder:HOLDER,connector:CONNECTOR,relay:relayImage,writer:WRITER});
  let liveGate;
  if(sdk){
   const {reviewManifest,verifyKernel}=await import('./guard-validation.mjs');
   const source=readFileSync(new URL('./native-relay-probe.mjs',import.meta.url),'utf8');
   liveGate={path:livePath,configSha:digest(c),probe(plan,envelope){
    // Inspect the live kernel only. The guard install path is never invoked here.
    const review=reviewManifest(envelope.manifest,envelope.pins);
    const table=d(['run','--rm','--pull','never','--network','container:'+plan.holderId,'--read-only',
     '--cap-drop','ALL','--cap-add','NET_ADMIN','--user','0:0','--security-opt','no-new-privileges:true',
     '--entrypoint','/usr/sbin/nft',GUARD,'-j','list','table','inet','ai_office_ingress'],{timeout:5000});
    verifyKernel(JSON.parse(table),review,envelope.pins.kernel);
    const mount=(key,file)=>{
     const source=c.liveProbe[key],st=lstatSync(source);ownerDir(dirname(source));
     assert.ok(st.isFile()&&!st.isSymbolicLink()&&st.uid===uid&&(st.mode&0o777)===0o600&&st.nlink===1);
     return ['--mount','type=bind,src='+source+',dst=/probe/'+file+',readonly'];
    };
    const readback=d(['run','--rm','-i',...common,'--log-driver','none','--network','container:'+plan.holderId,
     ...mount('bearer','bearer'),...mount('ca','ca.pem'),...mount('cert','client.pem'),...mount('key','client.key'),
     '-e','NATIVE_HOST='+HOST,'-e','NATIVE_REQUEST_ID='+c.liveProbe.requestId,
     '--entrypoint','node',HOLDER,'--input-type=module'],{input:source,timeout:9500});
    assert.equal(readback,'native_relay_authenticated');
   }};
  }
  const result=await runNativeScope({label,user,networkId:net,holderId:h,relayId:r,inventory:{gateway,ip:holderIp,subnet},images,...(sdk?{profile:sdk.name}:{}),mounts:{resolv,token:c.tokenFile,relay:relayMounts},relayEntrypoint:['node'],relayCmd:['ops/connector-edge/https-relay.mjs'],sessionRaw,firstRaw:first,guardReadback:guarded,inventorySha,approvedUntilMs:deadline,runDir,leaseDir,evidenceDir,watchDir,sourceRoot:SRC,sourceRevision:REV},
   {enable:true,liveGate,stopRequested:()=>requestedStop||existsSync(stopPath),onStarted:()=>console.log(sdk?'native_connector_started; use --check-live before enabling Worker':'native_connector_started; root must verify real Cloudflare Healthy and authenticated readback before enabling Worker')});
  handedOff=true;cleaned=result.cleaned===true;reason=result.reason;stage=result.stage;
 }catch(e){console.error('native_outer_launch_refused_stage='+stage+' code='+(e.code??e.name??'error'));}
 finally{
  // Native module has exact resource cleanup including its unique volume.
  // Before handoff, outer owns only holder/relay/network; never delete any
  // existing Edge/PG or other volume, even if native cleanup was incomplete.
  if(!handedOff)cleaned=clean(ids,net,label);
  // A stopped transport is not a disabled Worker. Root separately disables /
  // revokes the exact control-plane scope immediately; this script never does.
  writeExclusive(join(runDir,'summary.json'),JSON.stringify({reason,stage,cleaned,deadline}));
  console.log(JSON.stringify({event:'native_outer_scope_stopped',reason,cleaned}));
  if(!cleaned||['launch_failed','launch_refused'].includes(reason))process.exitCode=1;
 }
}
try{await main();}catch{console.error('native_outer_launch_config_refused');process.exitCode=1;}
