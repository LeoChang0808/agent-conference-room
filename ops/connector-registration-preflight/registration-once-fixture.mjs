// Internal-only disposable fixture. No real token or external endpoint traffic.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {calculateDnsReviewDigest} from './preflight.mjs';
import {renderEgressPolicy} from '../connector-egress-policy/render.mjs';
import {reviewedExpectedKernel} from '../connector-egress-policy/reviewed-synthetic-fixture.mjs';
if(process.env.AI_OFFICE_RUN_REGISTRATION_FIXTURE!=='true'){console.log('fixture disabled');process.exit(78);}
const sha=x=>createHash('sha256').update(x).digest('hex');
const canonical=x=>Array.isArray(x)?'['+x.map(canonical).join(',')+']':x!==null&&typeof x==='object'?'{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+canonical(x[k])).join(',')+'}':JSON.stringify(x);
const run=args=>execFileSync('docker',args,{encoding:'utf8',timeout:8000,stdio:['ignore','pipe','pipe']}).trim();
const inspect=(kind,x)=>JSON.parse(run([kind,'inspect',x]))[0];
const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'registration-once-'))),label='ai-office-registration-once-'+Date.now()+'-'+process.pid;
const base='node:22.24.0-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298';
const image='ai-office/registration-once:review-6dd8689',user=process.getuid()+':'+process.getgid();
const now=Date.now(),ips=['11.22.33.44','12.23.34.45'];
const dnsApproval={issuedAt:now-1000,expiresAt:now+60000,ttl:30,srvName:'_v2-origintunneld._tcp.synthetic.invalid',targets:[{name:'r1.synthetic.invalid',priority:1,weight:1,addresses:[ips[0]]},{name:'r2.synthetic.invalid',priority:2,weight:1,addresses:[ips[1]]}],txtName:'features.synthetic.invalid',txt:['fictional'],endpointApproval:{approvedQuicEndpoints:ips,approvedResolverIPv4:null,hostIPv4:['192.168.1.2','13.24.35.46'],gatewayIPv4:['192.168.1.1'],lanCIDRs:['192.168.1.0/24','13.24.35.0/24'],localCIDRs:['172.20.0.0/16']}};
const x={schema:'ai-office-guard-validation.v1',dnsApproval,expectedKernel:reviewedExpectedKernel()},raw=JSON.stringify(x),expiresAt=now+40000;
const env={APPROVED_MANIFEST_SHA:sha(raw),APPROVED_DNS_SHA:calculateDnsReviewDigest(dnsApproval),APPROVED_POLICY_SHA:renderEgressPolicy({enabled:true,quicEndpoints:ips,resolverIPv4:null},dnsApproval.endpointApproval).sha256,APPROVED_KERNEL_SHA:sha(canonical(x.expectedKernel)),APPROVED_DEADLINE_MS:String(expiresAt),APPROVED_DURATION_MS:'2200',AI_OFFICE_REGISTRATION_ONCE:'dry-run'};
const mounts=Object.fromEntries(['token','manifest','resolv'].map(k=>[k,path.join(dir,k)]));
for(const [k,content] of [['token','synthetic-not-credential'],['manifest',raw],['resolv','nameserver 127.0.0.1\n']])fs.writeFileSync(mounts[k],content,{mode:0o600});
const binds=Object.entries({token:'/run/cloudflared-token',manifest:'/run/approved-manifest',resolv:'/etc/resolv.conf'}).flatMap(([k,dest])=>['--mount','type=bind,source='+mounts[k]+',target='+dest+',readonly']);
const common=['--pull','never','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--user',user,'--restart','no','--label','ai-office.synthetic='+label];
const args=Object.entries(env).flatMap(([k,v])=>['-e',k+'='+v]);
let n,h,m;
const remove=(kind,x)=>{if(!x)return;try{const info=inspect(kind,x);if((kind==='network'?info.Labels:info.Config.Labels)?.['ai-office.synthetic']!==label)return;run(kind==='container'?['rm','-f',x]:['network','rm',x]);}catch{}};
async function wait(p){for(let i=0;i<200&&!fs.existsSync(p);i++)await new Promise(r=>setTimeout(r,50));assert.ok(fs.existsSync(p));}
try{
 const out=run(['run','--rm','--network','none',...common,...binds,...args,image]);
 assert.equal(JSON.parse(out).event,'registration_dry_run');assert.equal(JSON.parse(out).code,0);console.log('exact no-network dry-run',out);
 n=run(['network','create','--internal','--driver','bridge','--label','ai-office.synthetic='+label,label]);
 h=run(['run','-d',...common,'--network',n,'--entrypoint','node',base,'-e','setInterval(()=>{},1000)']);
 m=run(['create',...common,'--network','container:'+h,...binds,...args,image]);
 const net=inspect('network',n), holder=inspect('container',h);
 const plan={label,networkId:n,holderId:h,memberId:m,parentPid:process.pid,durationMs:14000,expiresAt,mode:'dry-run',imageId:inspect('container',m).Image,user,inventory:{subnet:net.IPAM.Config[0].Subnet,gateway:net.IPAM.Config[0].Gateway??'',ip:Object.values(holder.NetworkSettings.Networks)[0].IPAddress},mounts,readyPath:path.join(dir,'ready'),startedPath:path.join(dir,'started'),resultPath:path.join(dir,'result')};
 const planPath=path.join(dir,'plan.json');fs.writeFileSync(planPath,JSON.stringify(plan),{mode:0o600});
 const child=spawn(process.execPath,[path.join(path.dirname(fileURLToPath(import.meta.url)),'registration-watchdog.mjs'),planPath],{detached:true,stdio:'inherit',env:{...process.env,AI_OFFICE_REGISTRATION_WATCHDOG:'true'}});
 await wait(plan.readyPath);run(['start',m]);fs.writeFileSync(plan.startedPath,'started',{mode:0o600,flag:'wx'});
 await wait(plan.resultPath);const result=JSON.parse(fs.readFileSync(plan.resultPath,'utf8'));assert.equal(result.cleaned,true);assert.equal(result.reason,'member_exit');console.log('scoped watchdog',result);
 assert.equal(run(['ps','-a','-q','--filter','label=ai-office.synthetic='+label]),'');assert.equal(run(['network','ls','-q','--filter','label=ai-office.synthetic='+label]),'');
}catch(e){console.error(e);throw e;}finally{remove('container',m);remove('container',h);remove('network',n);fs.rmSync(dir,{recursive:true,force:true});}
