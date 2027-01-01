// Trusted HOST producer only. No token, Docker control, origin/provider request,
// public Worker operation, arbitrary QNAME/resolver fallback or auto widening.
// Default OFF. Actual observation/activation requires independent owner scope.
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {isIP} from 'node:net';
import {constants,openSync,writeFileSync,fsyncSync,closeSync,renameSync,unlinkSync,lstatSync,realpathSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRenewableLease} from './renewable-lease.mjs';
import {readTrustedLease} from './renewable-registration.mjs';
import {renderEgressPolicy} from '../connector-egress-policy/render.mjs';
import {calculateDnsReviewDigest} from './preflight.mjs';
const sha=x=>createHash('sha256').update(x).digest('hex');
const canonical=x=>Array.isArray(x)?'['+x.map(canonical).join(',')+']':x!==null&&typeof x==='object'?
  '{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+canonical(x[k])).join(',')+'}':JSON.stringify(x);
const digest=x=>sha(canonical(x));
const exact=(x,keys)=>assert.deepEqual(Object.keys(x).sort(),[...keys].sort());
const TTL_KEYS=['srv','region1A','region2A','region1AAAA','region2AAAA','txt'];
const GLOBAL=['_v2-origintunneld._tcp.argotunnel.com','region1.v2.argotunnel.com','region2.v2.argotunnel.com','cfd-features.argotunnel.com'];
export const recordQueries=dns=>Object.freeze([
  [dns.srvName,'SRV'],[dns.targets[0].name,'A'],[dns.targets[1].name,'A'],
  [dns.targets[0].name,'AAAA'],[dns.targets[1].name,'AAAA'],[dns.txtName,'TXT']
].map(x=>Object.freeze(x)));

function parseAnswer(raw,name,type,authority){
  assert.equal(typeof raw,'string');assert.ok(Buffer.byteLength(raw)<=65536);
  assert.equal((raw.match(/status: NOERROR/g)??[]).length,1);
  const flags=/^;; flags: ([a-z ]+); QUERY: 1, ANSWER: ([0-9]+), AUTHORITY: [0-9]+, ADDITIONAL: [0-9]+$/m.exec(raw);
  assert.ok(flags);assert.deepEqual(flags[1].trim().split(/ +/).sort(),['aa','qr']);
  const server=raw.split('\n').filter(x=>x.startsWith(';; SERVER: '));assert.equal(server.length,1);
  assert.ok(server[0].startsWith(';; SERVER: '+authority+'#53('+authority+')'));
  const rows=raw.split('\n').filter(x=>x.trim()&&!x.startsWith(';'));
  assert.equal(rows.length,Number(flags[2]));assert.ok(rows.length>0&&rows.length<=10);
  const values=[],ttls=[];
  for(const line of rows){
    const m=/^(\S+)\s+([0-9]+)\s+IN\s+(\S+)\s+(.+?)\s*$/.exec(line);assert.ok(m);
    assert.equal(m[1],name+'.');assert.equal(m[3],type);
    const ttl=Number(m[2]);assert.ok(Number.isSafeInteger(ttl)&&ttl>0&&ttl<=604800);ttls.push(ttl);
    if(type==='A'||type==='AAAA'){assert.equal(isIP(m[4]),type==='A'?4:6);values.push(m[4].toLowerCase());}
    else if(type==='SRV'){
      const r=/^(\d+)\s+(\d+)\s+(\d+)\s+([a-z0-9.-]+)\.$/.exec(m[4]);assert.ok(r);
      const [priority,weight,port]=r.slice(1,4).map(Number);assert.ok([priority,weight].every(v=>Number.isInteger(v)&&v>=0&&v<=65535));assert.equal(port,7844);
      values.push({name:r[4],priority,weight,port});
    }else{const txt=JSON.parse(m[4]);assert.equal(typeof txt,'string');assert.match(txt,/^[ -~]{1,128}$/);values.push(txt);}
  }
  const unique=values.map(canonical);assert.equal(new Set(unique).size,values.length);
  return {ttl:Math.min(...ttls),values:values.sort((a,b)=>canonical(a).localeCompare(canonical(b),'en'))};
}

// Strict semantic record evidence. AAAA is compared as evidence, never served or
// routed. Preserve raw separate proof; order/TTL do not alter recordSetSha256.
export function reviewObservation({raws,dns,authority,observedAt}){
  assert.ok(Array.isArray(raws)&&raws.length===6&&Number.isSafeInteger(observedAt));
  const qs=recordQueries(dns);
  const parsed=qs.map(([name,type],i)=>parseAnswer(raws[i],name,type,authority));
  const srv=dns.targets.map(x=>({name:x.name,priority:x.priority,weight:x.weight,port:7844})).sort((a,b)=>canonical(a).localeCompare(canonical(b),'en'));
  assert.deepEqual(parsed[0].values,srv);
  for(let i=0;i<2;i++){
    assert.deepEqual([...parsed[i+1].values].sort(),[...dns.targets[i].addresses].sort());
    assert.ok(parsed[i+3].values.length>0);
  }
  assert.deepEqual(parsed[5].values,[...dns.txt].sort());
  const records=qs.map(([name,type],i)=>({name,type,values:parsed[i].values}));
  const ttlSeconds=Object.fromEntries(TTL_KEYS.map((k,i)=>[k,parsed[i].ttl]));
  return Object.freeze({authority,observedAt,recordSetSha256:digest(records),rawRecordsSha256:digest(raws),ttlSeconds});
}

export function buildLeaseEnvelope({sessionId,sequence,baseManifest,evidence,deadlineAt,expectedRecordSetSha256}){
  assert.equal(evidence.recordSetSha256,expectedRecordSetSha256);
  const old=JSON.parse(baseManifest),dns=old.dnsApproval;
  const issuedAt=evidence.observedAt;
  const expiresAt=Math.min(deadlineAt,issuedAt+300000,issuedAt+Math.min(...Object.values(evidence.ttlSeconds))*1000);
  const updated={schema:old.schema,dnsApproval:{...dns,issuedAt,expiresAt},expectedKernel:old.expectedKernel};
  const manifest=JSON.stringify(updated),a=dns.endpointApproval;
  const policy=renderEgressPolicy({enabled:true,quicEndpoints:dns.targets.flatMap(t=>t.addresses),resolverIPv4:null},a);
  return JSON.stringify({schema:'ai-office-renewable-lease.v1',sessionId,sequence,manifest,
    pins:{manifest:sha(manifest),dns:calculateDnsReviewDigest(updated.dnsApproval),policy:policy.sha256,kernel:digest(updated.expectedKernel)},evidence});
}

function ownerDir(dir){
  assert.equal(resolve(dir),dir);assert.equal(realpathSync(dir),dir);
  const s=lstatSync(dir);assert.ok(s.isDirectory()&&!s.isSymbolicLink()&&s.uid===process.getuid()&&(s.mode&0o777)===0o700);
}
function atomicWrite(dir,name,raw){
  ownerDir(dir);assert.match(name,/^(lease\.json|observation-[1-9][0-9]*\.json)$/);assert.equal(typeof raw,'string');assert.ok(Buffer.byteLength(raw)<=524288);
  const tmp=join(dir,'.pending-'+randomBytes(16).toString('hex')),dest=join(dir,name);
  const fd=openSync(tmp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try{writeFileSync(fd,raw,'utf8');fsyncSync(fd);}finally{closeSync(fd);}
  try{
    if(name==='lease.json')readTrustedLease(dir,process.getuid()); // refuse an unsafe existing file, not overwrite it.
    else{try{lstatSync(dest);throw Error('evidence exists');}catch(e){if(e.code!=='ENOENT')throw e;}}
    renameSync(tmp,dest);const d=openSync(dir,constants.O_RDONLY|constants.O_NOFOLLOW);try{fsyncSync(d);}finally{closeSync(d);}
  }finally{try{unlinkSync(tmp);}catch(e){if(e.code!=='ENOENT')throw e;}}
}

// ONLY the exact known global service records, as independently owner-reviewed.
// No arbitrary DNS arguments, recursion/fallback, resolver search or endpoint probes.
export function observeGlobalAuthoritative(dns,authority){
  assert.equal(isIP(authority),4);
  assert.deepEqual([dns.srvName,...dns.targets.map(x=>x.name),dns.txtName],GLOBAL);
  assert.ok(dns.targets.every(x=>x.addresses.length===10));
  const observedAt=Date.now();
  const raws=recordQueries(dns).map(([q,type])=>execFileSync('/usr/bin/dig',
    ['@'+authority,q+'.',type,'+norecurse','+time=3','+tries=1','+noall','+comments','+answer','+stats'],
    {encoding:'utf8',timeout:4000,maxBuffer:65536,env:{PATH:'/usr/bin:/bin',LC_ALL:'C'},stdio:['ignore','pipe','pipe']}));
  assert.ok(Date.now()>=observedAt);
  return {raws,evidence:reviewObservation({raws,dns,authority,observedAt})};
}

// Mac host inventory digest; no active probe and no MAC/neighbour cache in
// evidence. A changed interface address, route destination/gateway/interface
// invalidates the whole session rather than adding a deny/allow rule live.
export function inventoryDigest(ifconfig,netstat){
  assert.equal(typeof ifconfig,'string');assert.equal(typeof netstat,'string');
  assert.ok(netstat.includes('Destination')&&netstat.includes('Gateway'));
  let iface='';const addresses=[];
  for(const line of ifconfig.split('\n')){
    const title=/^([a-zA-Z0-9]+):/.exec(line);if(title)iface=title[1];
    const inet=/^\s+inet ([0-9.]+)(?: --> ([0-9.]+))? netmask (0x[0-9a-f]+)(?: |$)/.exec(line);
    if(inet){assert.ok(iface&&isIP(inet[1])===4);addresses.push([iface,inet[1],inet[2]??'',inet[3]]);}
  }
  const routes=[];
  for(const line of netstat.split('\n')){
    const v=line.trim().split(/\s+/);if(v.length<4||!/^(default|[0-9.]+(?:\/[0-9]+)?)$/.test(v[0]))continue;
    if(v[1].includes(':'))continue; // dynamic MAC/neighbour-cache rows, no such data logged.
    assert.ok(isIP(v[1])===4||/^link#[0-9]+$/.test(v[1]));
    assert.match(v[3],/^[a-zA-Z0-9]+$/);routes.push([v[0],v[1],v[3]]);
  }
  assert.ok(addresses.length>0&&routes.some(x=>x[0]==='default'));
  const sort=a=>a.sort((x,y)=>canonical(x).localeCompare(canonical(y),'en'));
  return digest({addresses:sort(addresses),routes:sort(routes)});
}
export function captureHostInventoryDigest(){
  const options={encoding:'utf8',timeout:2500,maxBuffer:262144,env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LC_ALL:'C'},stdio:['ignore','pipe','pipe']};
  return inventoryDigest(execFileSync('/sbin/ifconfig',[],options),execFileSync('/usr/sbin/netstat',['-rn','-f','inet'],options));
}

// Host-side producer runs only under independent watchdog. Observer is injectable
// for offline tests; CLI below always binds the fixed authoritative function.
export async function runProducer({leaseDir,evidenceDir,sessionSha,expectedInventorySha,inventoryCheck=captureHostInventoryDigest,observe=observeGlobalAuthoritative,sleep=ms=>new Promise(r=>setTimeout(r,ms)),store}){
  ownerDir(leaseDir);ownerDir(evidenceDir);assert.notEqual(leaseDir,evidenceDir);
  assert.match(expectedInventorySha,/^[0-9a-f]{64}$/);assert.equal(inventoryCheck(),expectedInventorySha);
  const uid=process.getuid();
  // Optional exact Linux volume adapter; CLI remains legacy/default until
  // separately reviewed launch/watchdog wiring. No fallback if adapter fails.
  const get=store?.read??(name=>readTrustedLease(leaseDir,uid,name));
  const publish=store?.publish??((raw)=>atomicWrite(leaseDir,'lease.json',raw));
  const sessionRaw=await get('session.json');assert.equal(sha(sessionRaw),sessionSha);
  const session=JSON.parse(sessionRaw),first=await get('lease.json');
  const lease=createRenewableLease(session,first);
  const initial=JSON.parse(first),baseManifest=initial.manifest,dns=JSON.parse(baseManifest).dnsApproval;
  let status=lease.status(),seq=status.sequence,currentRaw=first;
  for(;;){
    status=lease.status(5000);
    assert.equal(inventoryCheck(),expectedInventorySha);assert.equal(await get('lease.json'),currentRaw);
    // The last immutable lease covers the overall deadline; wait only to exit.
    if(status.expiresAt===status.deadlineAt){await sleep(Math.min(1000,status.deadlineAt-Date.now()));continue;}
    const remaining=status.expiresAt-Date.now();
    if(remaining>90000){await sleep(Math.min(1000,remaining-90000));continue;}
    if(remaining<30000)throw Error('lease refresh too late');
    const {raws,evidence}=observe(dns,session.authority);
    // Recompute parser proof independently of observer-supplied evidence.
    assert.deepEqual(reviewObservation({raws,dns,authority:session.authority,observedAt:evidence.observedAt}),evidence);
    const next=buildLeaseEnvelope({sessionId:session.sessionId,sequence:seq+1,baseManifest,evidence,deadlineAt:session.deadlineAt,expectedRecordSetSha256:session.recordSetSha256});
    assert.equal(inventoryCheck(),expectedInventorySha);assert.equal(await get('lease.json'),currentRaw);
    lease.renew(next);lease.status(5000);
    atomicWrite(evidenceDir,'observation-'+(seq+1)+'.json',JSON.stringify({evidence,raws}));
    await publish(next,sha(currentRaw));assert.equal(await get('lease.json'),next);seq++;currentRaw=next;
  }
}

const isMain=process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1]);
if(isMain){
  if(process.env.AI_OFFICE_RENEWABLE_PRODUCER!=='true')console.log('renewable_producer_disabled');
  else try{
    assert.equal(process.argv.length,6);
    await runProducer({leaseDir:process.argv[2],evidenceDir:process.argv[3],sessionSha:process.argv[4],expectedInventorySha:process.argv[5]});
  }catch{console.error('renewable_producer_stopped');process.exitCode=1;}
}
