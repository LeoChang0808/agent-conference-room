// Separately authorized one-time registration only. No origin/config/route setup.
import assert from 'node:assert/strict';
import {readFileSync, lstatSync, accessSync, constants} from 'node:fs';
import {Resolver} from 'node:dns/promises';
import {reviewManifest,requireFresh} from './guard-validation.mjs';
import {startFixedDns} from '../connector-dns-resolver/resolver.mjs';
import {runBoundedChild} from './bounded-child.mjs';

export const command=Object.freeze(['tunnel','--protocol','quic','--edge-ip-version','4','--no-autoupdate','--metrics','127.0.0.1:20241','run','--token-file','/run/cloudflared-token']);
const mode=process.env.AI_OFFICE_REGISTRATION_ONCE;
if(mode!==undefined&&mode!=='false'){
 try{
  assert.ok(mode==='dry-run'||mode==='true');
  assert.equal(process.pid,1);assert.equal(process.argv.length,2);assert.ok(process.getuid()>0);
  const status=readFileSync('/proc/self/status','utf8');
  for(const key of ['CapInh','CapPrm','CapEff','CapBnd','CapAmb'])assert.match(status,new RegExp('^'+key+':\\s+0+$','m'));
  assert.match(status,/^NoNewPrivs:\s+1$/m);
  assert.equal(readFileSync('/etc/resolv.conf','utf8'),'nameserver 127.0.0.1\n');
  const raw=readFileSync('/run/approved-manifest','utf8');
  const pins={manifest:process.env.APPROVED_MANIFEST_SHA,dns:process.env.APPROVED_DNS_SHA,policy:process.env.APPROVED_POLICY_SHA,kernel:process.env.APPROVED_KERNEL_SHA};
  const review=reviewManifest(raw,pins),dns=JSON.parse(raw).dnsApproval;
  const expiresAt=Number(process.env.APPROVED_DEADLINE_MS),durationMs=Number(process.env.APPROVED_DURATION_MS);
  assert.ok(Number.isSafeInteger(expiresAt)&&expiresAt<=review.expiresAt&&Number.isSafeInteger(durationMs)&&durationMs>=1500&&durationMs<=300000);
  assert.ok(Date.now()+durationMs<=expiresAt);
  const token=lstatSync('/run/cloudflared-token');
  assert.ok(token.isFile()&&(token.mode&0o077)===0&&token.uid===process.getuid());accessSync('/run/cloudflared-token',constants.R_OK);
  const mountinfo=readFileSync('/proc/self/mountinfo','utf8').split('\n');
  for(const dest of ['/','/etc/resolv.conf','/run/approved-manifest','/run/cloudflared-token']){
   assert.ok(mountinfo.some(line=>{const x=line.split(' ');return x[4]===dest&&x[5].split(',').includes('ro');}), 'required read-only mount');
  }
  if(mode==='dry-run')assert.ok(dns.srvName.endsWith('.synthetic.invalid'));
  const server=await startFixedDns({enabled:true},dns);
  try{
   const resolver=new Resolver({timeout:500,tries:1});resolver.setServers(['127.0.0.1']);
   const actual=await resolver.resolveSrv(dns.srvName);
   const expected=dns.targets.map(x=>({name:x.name,priority:x.priority,weight:x.weight,port:7844}));
   const sort=x=>x.sort((a,b)=>a.name.localeCompare(b.name));assert.deepEqual(sort(actual),sort(expected));
   for(const target of dns.targets)assert.deepEqual((await resolver.resolve4(target.name)).sort(),[...target.addresses].sort());
   requireFresh(review);
   assert.ok(Date.now()+durationMs<=expiresAt);
   const result=await runBoundedChild({file:'/usr/local/bin/cloudflared',args:mode==='dry-run'?['--version']:command,durationMs,expiresAt,stdio:'ignore'});
   // Intentionally suppress token-bearing child logs and args. Root separately verifies control-plane disconnect.
   console.log(JSON.stringify({event:mode==='dry-run'?'registration_dry_run':'registration_child_exit',...result}));
   if(mode==='dry-run')assert.equal(result.code,0);
  }finally{await server.close();}
 }catch{console.error('registration_once_refused');process.exitCode=1;}
}else console.log('registration_once_disabled');
