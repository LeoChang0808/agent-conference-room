// Dedicated Linux-native lease volume protocol. This module never performs DNS,
// reads credentials, invokes Docker or opens a network socket. Default OFF.
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {constants,openSync,closeSync,writeFileSync,readFileSync,fsyncSync,lstatSync,realpathSync,renameSync,unlinkSync,existsSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRenewableLease} from './renewable-lease.mjs';
import {readTrustedLease} from './renewable-registration.mjs';

const MAX=196608,FRAME_MAX=MAX*2+8192;
const sha=x=>createHash('sha256').update(x).digest('hex');
const exact=(v,keys)=>assert.ok(v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).sort().join(',')===[...keys].sort().join(','));
const validRaw=v=>assert.ok(typeof v==='string'&&Buffer.byteLength(v)>0&&Buffer.byteLength(v)<=MAX);
function ownerDir(dir,uid){
 assert.equal(resolve(dir),dir);assert.equal(realpathSync(dir),dir);
 const s=lstatSync(dir);assert.ok(s.isDirectory()&&s.uid===uid&&(s.mode&0o777)===0o700);
}
function exclusive(path,raw){
 const fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
 try{writeFileSync(fd,raw);fsyncSync(fd);}finally{closeSync(fd);}
}
function syncDir(dir){const fd=openSync(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{fsyncSync(fd);}finally{closeSync(fd);}}
function replace(dir,name,raw){
 const p=join(dir,'.next-'+randomBytes(16).toString('hex'));
 exclusive(p,raw);
 try{renameSync(p,join(dir,name));syncDir(dir);}finally{if(existsSync(p))unlinkSync(p);}
}

// One persistent writer per unique empty approved volume. The lock is never
// removed/reused: writer death requires complete scoped cleanup and reapproval.
export function createVolumeWriter(dir,sessionSha,uid=process.getuid()){
 assert.match(sessionSha,/^[0-9a-f]{64}$/);ownerDir(dir,uid);
 assert.ok(!existsSync(join(dir,'session.json'))&&!existsSync(join(dir,'lease.json')));
 exclusive(join(dir,'.writer-claimed'),sessionSha+'\n');syncDir(dir);
 let lease,sessionRaw,current,stopped=false;
 function stop(){stopped=true;lease?.stop();}
 function accept(msg){
  try{
   assert.ok(!stopped);
   if(!lease){
    exact(msg,['op','session','lease']);assert.equal(msg.op,'init');validRaw(msg.session);validRaw(msg.lease);
    assert.equal(sha(msg.session),sessionSha);
    const session=JSON.parse(msg.session);
    lease=createRenewableLease(session,msg.lease);
    // Both files exclusively created before ACK / connector start.
    exclusive(join(dir,'session.json'),msg.session);exclusive(join(dir,'lease.json'),msg.lease);syncDir(dir);
    sessionRaw=msg.session;current=msg.lease;
   }else{
    exact(msg,['op','previousSha','lease']);assert.equal(msg.op,'publish');validRaw(msg.lease);
    assert.equal(msg.previousSha,sha(current));
    assert.equal(readTrustedLease(dir,uid,'session.json'),sessionRaw);
    assert.equal(readTrustedLease(dir,uid),current);
    const before=lease.status(5000);lease.renew(msg.lease);const after=lease.status(5000);
    assert.equal(after.sequence,before.sequence+1);
    replace(dir,'lease.json',msg.lease);current=msg.lease;
   }
   // Check bytes actually visible on the Linux filesystem. ACK contains only
   // immutable hash/sequence/deadline metadata, never raw DNS/credentials.
   assert.equal(readTrustedLease(dir,uid),current);
   const status=lease.status();return {ok:true,sequence:status.sequence,sha256:sha(current),expiresAt:status.expiresAt};
  }catch(e){stop();throw e;}
 }
 return Object.freeze({accept,stop});
}

export function readVolumeSnapshot(dir,sessionSha,name='lease.json',uid=process.getuid()){
 assert.match(sessionSha,/^[0-9a-f]{64}$/);ownerDir(dir,uid);
 const session=readTrustedLease(dir,uid,'session.json');assert.equal(sha(session),sessionSha);
 assert.ok(['session.json','lease.json'].includes(name));
 return name==='session.json'?session:readTrustedLease(dir,uid,name);
}

// Bounded newline-delimited frames over the dedicated stdin pipe. No shell
// parsing, stdout only controlled ACKs, no raw error payloads. EOF exits.
async function runWriter(writer){
 let pending=Buffer.alloc(0);
 for await(const chunk of process.stdin){
  assert.ok(Buffer.isBuffer(chunk)&&pending.length+chunk.length<=FRAME_MAX);
  pending=Buffer.concat([pending,chunk]);let nl;
  while((nl=pending.indexOf(10))!==-1){
   assert.ok(nl>0);const raw=pending.subarray(0,nl);pending=pending.subarray(nl+1);
   assert.equal(Buffer.byteLength(raw.toString('utf8')),raw.length);
   process.stdout.write(JSON.stringify(writer.accept(JSON.parse(raw.toString('utf8'))))+'\n');
  }
 }
 assert.equal(pending.length,0);writer.stop();
}
const isMain=process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1]);
if(isMain){
 if(process.env.AI_OFFICE_LEASE_VOLUME!=='true')console.log('lease_volume_disabled');
 else try{
  assert.equal(process.platform,'linux');assert.ok(process.getuid()>0);
  assert.ok(process.argv.length===4||process.argv.length===5);
  // Fixed container path; no arbitrary host filenames or network capability.
  const mode=process.argv[2],sessionSha=process.argv[3],dir='/run/approved-lease';
  const status=readFileSync('/proc/self/status','utf8');
  for(const k of ['CapInh','CapPrm','CapEff','CapBnd','CapAmb'])assert.match(status,new RegExp('^'+k+':\\s+0+$','m'));
  assert.match(status,/^NoNewPrivs:\s+1$/m);
  const mounts=readFileSync('/proc/self/mountinfo','utf8').split('\n').map(line=>line.split(' '));
  assert.ok(mounts.some(x=>x[4]==='/'&&x[5].split(',').includes('ro')));
  assert.ok(mounts.some(x=>x[4]===dir&&x[5].split(',').includes('rw')));
  if(mode==='write'){assert.equal(process.argv.length,4);assert.equal(process.pid,1);await runWriter(createVolumeWriter(dir,sessionSha));}
  else if(mode==='read'){assert.equal(process.argv.length,5);process.stdout.write(readVolumeSnapshot(dir,sessionSha,process.argv[4]));}
  else throw Error('mode refused');
 }catch{console.error('lease_volume_refused');process.exitCode=1;}
}
