import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,writeFile,chmod,symlink,link,rename,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Resolver} from 'node:dns/promises';
import {reviewedExpectedKernel} from '../connector-egress-policy/reviewed-synthetic-fixture.mjs';
import {renderEgressPolicy} from '../connector-egress-policy/render.mjs';
import {calculateDnsReviewDigest} from './preflight.mjs';
import {createRenewableLease,startRenewableDns} from './renewable-lease.mjs';
import {runRenewableChild} from './renewable-child.mjs';
import {readTrustedLease} from './renewable-registration.mjs';
const sha=x=>createHash('sha256').update(x).digest('hex');
const canonical=x=>Array.isArray(x)?x.map(canonical):x!==null&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])])):x;
const digest=x=>sha(JSON.stringify(canonical(x)));
const ips=['11.22.33.44','12.23.34.45'];
const endpointApproval={approvedQuicEndpoints:ips,approvedResolverIPv4:null,hostIPv4:['192.168.1.2','13.24.35.46'],
  gatewayIPv4:['192.168.1.1'],lanCIDRs:['192.168.1.0/24','13.24.35.0/24'],localCIDRs:['172.20.0.0/16']};
const req={enabled:true,quicEndpoints:ips,resolverIPv4:null};
const policy=renderEgressPolicy(req,endpointApproval).sha256,kernel=digest(reviewedExpectedKernel());
const sessionId='a'.repeat(32),recordSetSha256='b'.repeat(64);
function make(issuedAt,expiresAt,sequence,change=()=>{}){
  const dnsApproval={issuedAt,expiresAt,ttl:30,srvName:'_v2-origintunneld._tcp.synthetic.invalid',
    targets:[{name:'region1.synthetic.invalid',priority:7,weight:11,addresses:[ips[0]]},{name:'region2.synthetic.invalid',priority:13,weight:17,addresses:[ips[1]]}],
    txtName:'features.synthetic.invalid',txt:['synthetic'],endpointApproval:structuredClone(endpointApproval)};
  change(dnsApproval);
  const manifest=JSON.stringify({schema:'ai-office-guard-validation.v1',dnsApproval,expectedKernel:reviewedExpectedKernel()});
  return JSON.stringify({schema:'ai-office-renewable-lease.v1',sessionId,sequence,manifest,
    pins:{manifest:sha(manifest),dns:calculateDnsReviewDigest(dnsApproval),policy,kernel},
    evidence:{authority:'synthetic.invalid',observedAt:issuedAt,recordSetSha256,rawRecordsSha256:sha('synthetic-'+sequence),
      ttlSeconds:{srv:300,region1A:86400,region2A:86400,region1AAAA:86400,region2AAAA:86400,txt:300}}});
}
const approval=(issuedAt,deadlineAt,raw)=>({schema:'ai-office-renewable-session.v1',sessionId,issuedAt,deadlineAt,
 authority:'synthetic.invalid',recordSetSha256,initialEnvelopeSha256:sha(raw),policySha256:policy,kernelSha256:kernel});
function fake(fn){
  const original=Date.now;let w=original(),m=0;Date.now=()=>w;
  try{fn({now:()=>w,clock:{wall:()=>w,mono:()=>m},advance:(dw,dm=dw)=>{w+=dw;m+=dm;}});}
  finally{Date.now=original;}
}
test('same exact record and policy can renew monotonically; duplicates harmless; absolute cutoff never extends',()=>fake(({now,clock,advance})=>{
  const start=now(),first=make(start,start+2000,1),lease=createRenewableLease(approval(start,start+5000,first),first,clock);
  advance(1000);const second=make(now(),start+4000,2);assert.equal(lease.renew(second).sequence,2);
  assert.equal(lease.renew(second).sequence,2);
  advance(1000);const third=make(now(),start+5000,3);assert.equal(lease.renew(third).expiresAt,start+5000);
  advance(3000);assert.throws(()=>lease.status());assert.equal(lease.answer(Buffer.alloc(0)),null);
  advance(-100);assert.throws(()=>lease.renew(third));
}));
test('wrong initial hash, overall beyond 2h, TTL extension and exact evidence shape refuse',()=>fake(({now,clock})=>{
  const s=now(),a=make(s,s+2000,1);
  assert.throws(()=>createRenewableLease({...approval(s,s+3000,a),initialEnvelopeSha256:'0'.repeat(64)},a,clock));
  assert.throws(()=>createRenewableLease(approval(s,s+7200001,a),a,clock));
  let e=JSON.parse(a);e.evidence.ttlSeconds.srv=1;let raw=JSON.stringify(e);
  assert.throws(()=>createRenewableLease(approval(s,s+3000,raw),raw,clock));
  e=JSON.parse(a);delete e.evidence.ttlSeconds.txt;raw=JSON.stringify(e);assert.throws(()=>createRenewableLease(approval(s,s+3000,raw),raw,clock));
}));
test('record/priority/TXT/TTL/pin/sequence/authority changes stop, including a malformed active file',()=>fake(({now,clock,advance})=>{
  for(const modify of [
    raw=>JSON.stringify({...JSON.parse(raw),sequence:3}),
    raw=>JSON.stringify({...JSON.parse(raw),sessionId:'0'.repeat(32)}),
    raw=>{const e=JSON.parse(raw);e.evidence.authority='other.invalid';return JSON.stringify(e);},
    raw=>{const e=JSON.parse(raw);e.evidence.recordSetSha256='0'.repeat(64);return JSON.stringify(e);},
    raw=>{const e=JSON.parse(raw);e.pins.policy='0'.repeat(64);return JSON.stringify(e);},
    ()=>'{',
    (_,s)=>make(now(),s+4000,2,d=>d.targets[0].priority++),
    (_,s)=>make(now(),s+4000,2,d=>d.txt=['different']),
    (_,s)=>make(now(),s+4000,2,d=>d.ttl=31),
  ]){
    const s=now(),first=make(s,s+2000,1),lease=createRenewableLease(approval(s,s+5000,first),first,clock);
    advance(500);const replacement=make(now(),s+4000,2);assert.throws(()=>lease.renew(modify(replacement,s)));
    assert.throws(()=>lease.renew(replacement));assert.equal(lease.answer(Buffer.alloc(0)),null);
  }
}));
test('expired prior lease cannot be revived; wall or monotonic rollback quarantines',()=>fake(({now,clock,advance})=>{
  let s=now(),first=make(s,s+1000,1),lease=createRenewableLease(approval(s,s+3000,first),first,clock);
  advance(1000);assert.throws(()=>lease.renew(make(now(),s+2500,2)));
  s=now();first=make(s,s+2000,1);lease=createRenewableLease(approval(s,s+3000,first),first,clock);
  advance(500);lease.status();advance(-1,1);assert.throws(()=>lease.status());
  s=now();first=make(s,s+2000,1);lease=createRenewableLease(approval(s,s+3000,first),first,clock);
  advance(1,-1);assert.throws(()=>lease.status());
  s=now();first=make(s,s+2000,1);lease=createRenewableLease(approval(s,s+3000,first),first,clock);
  advance(0,2000);assert.throws(()=>lease.status());
}));
test('owner-only atomic file, refuse symlinks/hardlinks/mode drift',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'lease-fixture-'));const p=join(dir,'lease.json'),uid=process.getuid();
  try{
    await chmod(dir,0o700);await writeFile(p,'first',{mode:0o600});assert.equal(readTrustedLease(dir,uid),'first');
    await writeFile(join(dir,'next'),'second',{mode:0o600});await rename(join(dir,'next'),p);assert.equal(readTrustedLease(dir,uid),'second');
    await chmod(p,0o644);assert.throws(()=>readTrustedLease(dir,uid));await chmod(p,0o600);
    await link(p,join(dir,'hard'));assert.throws(()=>readTrustedLease(dir,uid));await rm(join(dir,'hard'));
    await rename(p,join(dir,'target'));await symlink(join(dir,'target'),p);assert.throws(()=>readTrustedLease(dir,uid));
  }finally{await rm(dir,{recursive:true,force:true});}
});
test('one local UDP socket survives renewal, then denies stopped lease',{skip:process.env.FIXED_DNS_RENEWAL_LOOPBACK!=='1'},async()=>{
  const now=Date.now(),first=make(now,now+4000,1),lease=createRenewableLease(approval(now,now+10000,first),first);
  const server=await startRenewableDns(lease);const r=new Resolver({timeout:200,tries:1});r.setServers(['127.0.0.1']);
  try{
    assert.deepEqual(await r.resolve4('region1.synthetic.invalid'),[ips[0]]);
    await new Promise(resolve=>setTimeout(resolve,10));
    lease.renew(make(Date.now(),now+8000,2));assert.deepEqual(await r.resolve4('region2.synthetic.invalid'),[ips[1]]);
    lease.stop();await assert.rejects(r.resolve4('region1.synthetic.invalid'));
  }finally{await server.close();}
});
test('actual stubborn local child continues through renewal and dies at overall cutoff',async()=>{
  const s=Date.now();let raw=make(s,s+1700,1);const lease=createRenewableLease(approval(s,s+2600,raw),raw);
  const renew=setTimeout(()=>{raw=make(Date.now(),s+2600,2);},350);
  try{
    const result=await runRenewableChild({lease,readLease:()=>raw,file:process.execPath,args:['-e','process.on("SIGTERM",()=>{});setInterval(()=>{},1000)']});
    assert.equal(result.reason,'lease_refused_or_expired');assert.equal(result.signal,'SIGKILL');assert.equal(result.fault,'lease_validation_or_expiry');assert.ok(result.elapsedMs>1700&&result.elapsedMs<2800);
  }finally{clearTimeout(renew);}
});
test('missing/invalid updated file forces live child close before initial expiry',async()=>{
  const s=Date.now(),raw=make(s,s+4000,1),lease=createRenewableLease(approval(s,s+6000,raw),raw);
  const result=await runRenewableChild({lease,readLease:()=>{throw Error('missing')},file:process.execPath,args:['-e','setInterval(()=>{},1000)']});
  assert.equal(result.reason,'lease_refused_or_expired');assert.equal(result.fault,'lease_read');assert.ok(result.elapsedMs<2000);
});
test('deterministic old-open-inode atomic replacement only: reopen fresh exact file once, never old bytes',async()=>{
 const fs=(await import('node:fs')).default,{syncBuiltinESMExports}=await import('node:module');
 const dir=await mkdtemp(join(tmpdir(),'lease-rename-'));await chmod(dir,0o700);
 const p=join(dir,'lease.json'),uid=process.getuid(),orig=fs.readSync;
 function replace(name,data){const next=join(dir,'next');fs.writeFileSync(next,data,{mode:0o600});fs.renameSync(next,join(dir,name));}
 async function tryCase(name,action,check){
  const target=join(dir,name);fs.rmSync(target,{force:true});fs.writeFileSync(target,'old',{mode:0o600});let calls=0;
  fs.readSync=function(...args){const n=orig.apply(this,args);if(n>0){calls++;action(calls,target);}return n;};syncBuiltinESMExports();
  try{check(()=>readTrustedLease(dir,uid,name));}finally{fs.readSync=orig;syncBuiltinESMExports();}
 }
 try{
  await tryCase('lease.json',n=>{if(n===1)replace('lease.json','new');},run=>assert.equal(run(),'new'));
  await tryCase('lease.json',(n,target)=>{if(n===1)fs.unlinkSync(target);},run=>assert.throws(run));
  await tryCase('lease.json',(n,target)=>{if(n===1)fs.writeFileSync(target,'bad');},run=>assert.throws(run));
  await tryCase('lease.json',(n,target)=>{if(n===1){fs.unlinkSync(target);fs.symlinkSync(join(dir,'missing'),target);}},run=>assert.throws(run));
  await tryCase('lease.json',n=>{if(n===1)replace('lease.json','new');if(n===2)replace('lease.json','newer');},run=>assert.throws(run));
  await tryCase('session.json',n=>{if(n===1)replace('session.json','new');},run=>assert.throws(run));
 }finally{await rm(dir,{recursive:true,force:true});}
});
