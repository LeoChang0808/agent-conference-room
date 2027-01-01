// Opt-in actual INTERNAL-ONLY Docker lifecycle proof. A synthetic Node idle
// image with the expected entrypoint is built from a stopped, network-none
// container; no cloudflared binary, actual token or external DNS/network use.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,realpathSync,rmSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {reviewedExpectedKernel} from '../connector-egress-policy/reviewed-synthetic-fixture.mjs';
import {buildLeaseEnvelope,reviewObservation,recordQueries} from './renewable-producer.mjs';
if(process.env.AI_OFFICE_RENEWABLE_INTERNAL_FIXTURE!=='true'){console.log('renewable_internal_fixture_disabled');process.exit(78);}
const base='node:22.24.0-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298';
const D=(args)=>execFileSync('docker',args,{encoding:'utf8',timeout:10000,stdio:['ignore','pipe','pipe']}).trim();
const inspect=(k,id)=>JSON.parse(D([k,'inspect',id]))[0]; const sha=x=>createHash('sha256').update(x).digest('hex');
const label='ai-office-renewable-fixture-'+randomBytes(6).toString('hex'),tag='ai-office/renewable-placeholder:'+label;
const common=['--pull','never','--label','ai-office.synthetic='+label,'--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--restart','no'];
const uid=process.getuid(),gid=process.getgid(),user=uid+':'+gid;
const root=realpathSync(mkdtempSync(join(tmpdir(),'renewable-docker-proof-')));chmodSync(root,0o700);
const leaseDir=join(root,'lease'),watchDir=join(root,'watch');mkdirSync(leaseDir,{mode:0o700});mkdirSync(watchDir,{mode:0o700});
const ids=new Set();let network,fixtureImage,producer,watchdog;
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const stopOwned=id=>{if(!id)return;let x;try{x=inspect('container',id);}catch{return;}assert.equal(x.Config.Labels['ai-office.synthetic'],label);D(['rm','-f',id]);};
function cleanup(){
 producer?.kill('SIGTERM');watchdog?.kill('SIGTERM');
 for(const id of [...ids].reverse())stopOwned(id);
 if(network){try{const n=inspect('network',network);assert.equal(n.Labels['ai-office.synthetic'],label);assert.deepEqual(Object.keys(n.Containers??{}),[]);D(['network','rm',network]);}catch{}}
 if(fixtureImage){try{assert.equal(D(['image','inspect',tag,'--format','{{.Id}}']),fixtureImage);D(['image','rm',tag]);}catch{}}
}
try{
 const start=Date.now(),deadlineAt=start+30000,sessionId='d'.repeat(32),authority='synthetic.invalid',ips=['11.22.33.44','12.23.34.45'];
 const dns={issuedAt:start,expiresAt:deadlineAt,ttl:30,srvName:'_v2-origintunneld._tcp.synthetic.invalid',
  targets:[{name:'region1.synthetic.invalid',priority:7,weight:11,addresses:[ips[0]]},{name:'region2.synthetic.invalid',priority:13,weight:17,addresses:[ips[1]]}],
  txtName:'features.synthetic.invalid',txt:['synthetic'],endpointApproval:{approvedQuicEndpoints:ips,approvedResolverIPv4:null,
    hostIPv4:['192.168.1.2','13.24.35.46'],gatewayIPv4:['192.168.1.1'],lanCIDRs:['192.168.1.0/24','13.24.35.0/24'],localCIDRs:['172.20.0.0/16']}};
 const vals=[['7 11 7844 region1.synthetic.invalid.','13 17 7844 region2.synthetic.invalid.'],[ips[0]],[ips[1]],['2001:db8::1'],['2001:db8::2'],['"synthetic"']];
 const raws=recordQueries(dns).map(([n,t],i)=>';; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: 1\n;; flags: qr aa; QUERY: 1, ANSWER: '+vals[i].length+', AUTHORITY: 0, ADDITIONAL: 1\n'+vals[i].map(v=>n+'. 300 IN '+t+' '+v).join('\n')+'\n;; SERVER: '+authority+'#53('+authority+')\n');
 // Create a source-only dummy image locally, without build or any registry request.
 const builder=D(['create','--pull','never','--network','none','--label','ai-office.synthetic='+label,'--entrypoint','node',base,'-e','process.exit(0)']);ids.add(builder);
 const sourceDir=join(root,'registration');mkdirSync(join(sourceDir,'ops','connector-registration-preflight'),{recursive:true});
 writeFileSync(join(sourceDir,'ops','connector-registration-preflight','renewable-registration.mjs'),'setInterval(()=>{},1000);\n');
 D(['cp',sourceDir,builder+':/registration']);fixtureImage=D(['commit','--change','ENTRYPOINT ["node","/registration/ops/connector-registration-preflight/renewable-registration.mjs"]','--change','CMD []',builder,tag]);
 stopOwned(builder);ids.delete(builder);
 // Renew fixture timestamp after local image assembly; no real DNS or TTL claims.
 const observedAt=Date.now(),end=observedAt+30000;dns.issuedAt=observedAt;dns.expiresAt=end;
 const evidence=reviewObservation({raws,dns,authority,observedAt});
 const first=buildLeaseEnvelope({sessionId,sequence:1,baseManifest:JSON.stringify({schema:'ai-office-guard-validation.v1',dnsApproval:dns,expectedKernel:reviewedExpectedKernel()}),evidence,deadlineAt:end,expectedRecordSetSha256:evidence.recordSetSha256});
 const pins=JSON.parse(first).pins,sessionRaw=JSON.stringify({schema:'ai-office-renewable-session.v1',sessionId,issuedAt:observedAt,deadlineAt:end,authority,recordSetSha256:evidence.recordSetSha256,initialEnvelopeSha256:sha(first),policySha256:pins.policy,kernelSha256:pins.kernel});
 writeFileSync(join(leaseDir,'session.json'),sessionRaw,{mode:0o600});writeFileSync(join(leaseDir,'lease.json'),first,{mode:0o600});
 const resolv=join(root,'resolv'),token=join(root,'fictional-token');writeFileSync(resolv,'nameserver 127.0.0.1\n',{mode:0o600});writeFileSync(token,'FICTIONAL-NO-CREDENTIAL\n',{mode:0o600});
 network=D(['network','create','--internal','--driver','bridge','--subnet','10.253.250.0/28','--gateway','10.253.250.1','--label','ai-office.synthetic='+label,label+'-net']);
 const holder=D(['run','-d',...common,'--user',user,'--network',network,'--entrypoint','node',base,'-e','setInterval(()=>{},1000)']);ids.add(holder);
 const relay=D(['run','-d',...common,'--user',user,'--network','container:'+holder,'--entrypoint','node',base,'-e','setInterval(()=>{},1000)']);ids.add(relay);
 const connector=D(['create',...common,'--user',user,'--network','container:'+holder,
  '--mount','type=bind,src='+leaseDir+',dst=/run/approved-lease,readonly',
  '--mount','type=bind,src='+resolv+',dst=/etc/resolv.conf,readonly',
  '--mount','type=bind,src='+token+',dst=/run/cloudflared-token,readonly',
  '-e','AI_OFFICE_RENEWABLE_TEST=true','-e','APPROVED_SESSION_SHA='+sha(sessionRaw),tag]);ids.add(connector);
 const n=inspect('network',network),h=inspect('container',holder),r=inspect('container',relay),c=inspect('container',connector);
 assert.equal(n.Internal,true);assert.equal(n.EnableIPv6,false);assert.equal(c.State.Running,false);
 producer=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});assert.ok(producer.pid);
 const lstart=pid=>execFileSync('/bin/ps',['-p',String(pid),'-o','lstart='],{encoding:'utf8',env:{PATH:'/usr/bin:/bin',LC_ALL:'C'}}).trim();
 const plan={label,networkId:network,holderId:holder,connectorId:connector,relayId:relay,producerPid:producer.pid,parentPid:process.pid,producerStart:lstart(producer.pid),parentStart:lstart(process.pid),sessionSha:sha(sessionRaw),leaseDir,
    inventory:{subnet:n.IPAM.Config[0].Subnet,gateway:n.IPAM.Config[0].Gateway,ip:Object.values(h.NetworkSettings.Networks)[0].IPAddress},user,images:{holder:h.Image,connector:c.Image,relay:r.Image},
    mounts:{resolv,token,relay:[]},relayEntrypoint:['node'],relayCmd:['-e','setInterval(()=>{},1000)'],readyPath:join(watchDir,'ready'),startedPath:join(watchDir,'started'),resultPath:join(watchDir,'result'),mode:'synthetic'};
 const planPath=join(watchDir,'watchdog-plan.json');writeFileSync(planPath,JSON.stringify(plan),{mode:0o600});
 watchdog=spawn(process.execPath,[join(dirname(fileURLToPath(import.meta.url)),'renewable-watchdog.mjs'),planPath],{env:{...process.env,AI_OFFICE_RENEWABLE_WATCHDOG:'true'},stdio:'inherit'});
 for(let i=0;i<60&&!existsSync(plan.readyPath);i++){assert.equal(watchdog.exitCode,null);await wait(100);}
 assert.ok(existsSync(plan.readyPath));
 writeFileSync(plan.startedPath,'start\n',{mode:0o600,flag:'wx'});
 const armed=join(watchDir,'armed');for(let i=0;i<40&&!existsSync(armed);i++){assert.equal(watchdog.exitCode,null);await wait(100);}
 assert.equal(readFileSync(armed,'utf8'),'renewable-watchdog-armed\n');D(['start',connector]);
 assert.equal(inspect('container',connector).State.Running,true);await wait(1000);
 producer.kill('SIGTERM');
 for(let i=0;i<100&&!existsSync(plan.resultPath);i++)await wait(100);
 assert.ok(existsSync(plan.resultPath));const result=JSON.parse(readFileSync(plan.resultPath,'utf8'));
 assert.equal(result.reason,'producer_death');assert.equal(result.cleaned,true);
 const left=D(['ps','-a','-q','--no-trunc','--filter','label=ai-office.synthetic='+label]).split('\n');assert.ok([holder,relay,connector].every(id=>!left.includes(id)));
 const nets=D(['network','ls','-q','--no-trunc','--filter','label=ai-office.synthetic='+label]).split('\n');assert.ok(!nets.includes(network));
 console.log(JSON.stringify({event:'renewable_actual_internal_cleanup_pass',...result}));
}finally{cleanup();rmSync(root,{recursive:true,force:true});}
