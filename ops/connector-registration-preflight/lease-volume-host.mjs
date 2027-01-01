// Host adapter for the exact, precreated writer container. No new network,
// credentials, arbitrary image/command execution or provider calls.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync,openSync,constants,fstatSync,closeSync,writeFileSync,existsSync} from 'node:fs';
import {dirname,resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readTrustedLease} from './renewable-registration.mjs';
import {runProducer} from './renewable-producer.mjs';
import {validateRenewableWatchdogPlan,verifyVolumeWriter} from './renewable-watchdog.mjs';
const sha=x=>createHash('sha256').update(x).digest('hex'),max=196608;
const writerPath='/registration/ops/connector-registration-preflight/lease-volume-writer.mjs';
const exec=args=>execFileSync('docker',args,{encoding:'utf8',timeout:3000,maxBuffer:max+4096,stdio:['ignore','pipe','pipe']}).trim();

export async function connectVolumeStore(plan,{sessionRaw,firstRaw,spawnWriter=id=>spawn('docker',['start','-ai',id],{stdio:['pipe','pipe','pipe']}),read=undefined,verify=undefined}={}){
 const p=validateRenewableWatchdogPlan(plan);assert.ok(p.volume);
 const check=verify??(running=>verifyVolumeWriter(p,undefined,{running}));check(false);
 assert.equal(sha(sessionRaw),p.sessionSha);
 assert.ok(Buffer.byteLength(firstRaw)<=max);
 const child=spawnWriter(p.volume.writerId);assert.ok(child.pid);
 let busy=false,closed=false,failed=false,buffer='',pending;
 child.stderr.resume(); // never relay raw child errors
 const reject=()=>{failed=true;if(pending){const q=pending;pending=undefined;q.reject(Error('writer unavailable'));}};
 child.once('error',reject);child.once('close',reject);
 child.stdout.setEncoding('utf8');child.stdout.on('data',chunk=>{
  try{
   assert.ok(!failed&&pending&&typeof chunk==='string'&&buffer.length+chunk.length<=4096);
   buffer+=chunk;const end=buffer.indexOf('\n');if(end===-1)return;
   assert.equal(end,buffer.length-1);const raw=buffer.slice(0,end);buffer='';const q=pending,ack=JSON.parse(raw);
   assert.deepEqual(Object.keys(ack).sort(),['expiresAt','ok','sequence','sha256']);
   pending=undefined;q.resolve(ack);
  }catch{reject();}
 });
 child.stdin.on('error',reject);
 const send=async(msg,raw,seq)=>{
  assert.ok(!busy&&!failed&&!closed);busy=true;
  let timer;
  try{
   const ack=await new Promise((resolve,rejectPromise)=>{
    pending={resolve,reject:rejectPromise};
    timer=setTimeout(()=>{reject();child.stdin.destroy();},3500);
    child.stdin.write(JSON.stringify(msg)+'\n');
   });
   assert.equal(ack.ok,true);assert.equal(ack.sequence,seq);assert.equal(ack.sha256,sha(raw));
   assert.equal(ack.expiresAt,JSON.parse(JSON.parse(raw).manifest).dnsApproval.expiresAt);
   return ack;
  }catch(e){reject();throw e;}finally{clearTimeout(timer);busy=false;}
 };
 const get=async name=>{
  assert.ok(!failed&&!closed&&['session.json','lease.json'].includes(name));check(true);
  const raw=read?await read(name):exec(['exec',p.volume.writerId,'node',writerPath,'read',p.sessionSha,name]);
  assert.ok(typeof raw==='string'&&Buffer.byteLength(raw)>0&&Buffer.byteLength(raw)<=max);
  return raw;
 };
 try{
  await send({op:'init',session:sessionRaw,lease:firstRaw},firstRaw,1);
  assert.equal(await get('session.json'),sessionRaw);assert.equal(await get('lease.json'),firstRaw);
 }catch(e){child.stdin.destroy();child.kill('SIGTERM');throw e;}
 return Object.freeze({read:get,publish:async(raw,previousSha)=>{
  const current=await get('lease.json');assert.equal(previousSha,sha(current));
  const seq=JSON.parse(current).sequence+1;const ack=await send({op:'publish',previousSha,lease:raw},raw,seq);
  assert.equal(await get('lease.json'),raw);return ack;
 },close:()=>{closed=true;child.stdin.end();child.kill('SIGTERM');}});
}
function readPlan(path){
 assert.equal(resolve(path),path);
 const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{const x=fstatSync(fd);assert.ok(x.isFile()&&x.uid===process.getuid()&&x.nlink===1&&(x.mode&0o777)===0o600&&x.size<=65536);
  const raw=readFileSync(fd,'utf8');assert.equal(Buffer.byteLength(raw),x.size);return validateRenewableWatchdogPlan(JSON.parse(raw));
 }finally{closeSync(fd);}
}
const isMain=process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1]);
if(isMain){
 if(process.env.AI_OFFICE_VOLUME_PRODUCER!=='true')console.log('volume_producer_disabled');
 else {
  let store;
  try{
   assert.equal(process.argv.length,5);
   // Launcher must know child PID before sealing the immutable plan.
   const planPath=process.argv[2];for(let i=0;i<20&&!existsSync(planPath);i++)await new Promise(r=>setTimeout(r,100));
   const p=readPlan(planPath),evidenceDir=process.argv[3],expectedInventorySha=process.argv[4];
   assert.equal(p.producerPid,process.pid);
   const sessionRaw=readTrustedLease(p.leaseDir,process.getuid(),'session.json'),firstRaw=readTrustedLease(p.leaseDir,process.getuid());
   store=await connectVolumeStore(p,{sessionRaw,firstRaw});
   writeFileSync(join(dirname(p.readyPath),'writer-ready'),'writer-ready\n',{mode:0o600,flag:'wx'});
   await runProducer({leaseDir:p.leaseDir,evidenceDir,sessionSha:p.sessionSha,expectedInventorySha,store});
  }catch{console.error('volume_producer_stopped');process.exitCode=1;}
  finally{store?.close();}
 }
}
