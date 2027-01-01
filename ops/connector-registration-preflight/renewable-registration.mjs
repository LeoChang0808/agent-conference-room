// Separate source-only real-capable entrypoint, default OFF. No provider/host
// DNS fetch, token contents read, credentials output, guard install or auto-retry.
// DO NOT activate until independent host watchdog and live scope approval exist.
import assert from 'node:assert/strict';
import {constants,openSync,readFileSync,readSync,fstatSync,lstatSync,closeSync,accessSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {resolve,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Resolver} from 'node:dns/promises';
import {createRenewableLease,startRenewableDns} from './renewable-lease.mjs';
import {runRenewableChild} from './renewable-child.mjs';
const LEASE_DIR='/run/approved-lease';
const max=196608;

// Only a local trusted owner writer; RO directory mount must remain fixed.
// Atomic replacement of lease.json is intentional, symlinks/hardlinks are not.
export function readTrustedLease(dir,uid,name='lease.json'){
  assert.ok(dir.startsWith('/')&&resolve(dir)===dir&&['lease.json','session.json'].includes(name));
  for(let at=dir;;at=dirname(at)){
    const d=lstatSync(at);
    assert.ok(d.isDirectory()&&!d.isSymbolicLink()&&(d.uid===uid||d.uid===0));
    if(at===dir)assert.ok(d.uid===uid&&(d.mode&0o777)===0o700);
    else assert.ok((d.mode&0o022)===0||(d.mode&0o1000)!==0);
    if(at==='/')break;
  }
  // An atomic rename can unlink an already open old inode while its
  // immutable bytes are being read. Recognize ONLY that distinct case and
  // reopen the exact current path once; never return the unlinked bytes.
  let unlinked=null;
  for(let attempt=0;attempt<2;attempt++){
    const fd=openSync(join(dir,name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try{
      const s=fstatSync(fd);
      assert.ok(s.isFile()&&s.nlink===1&&s.uid===uid&&(s.mode&0o777)===0o600&&s.size>0&&s.size<=max);
      if(unlinked)assert.ok(s.dev!==unlinked.dev||s.ino!==unlinked.ino);
      const bytes=Buffer.alloc(s.size);let offset=0;
      while(offset<bytes.length){const n=readSync(fd,bytes,offset,bytes.length-offset,null);assert.ok(n>0);offset+=n;}
      assert.equal(readSync(fd,Buffer.alloc(1),0,1,null),0);
      const raw=bytes.toString('utf8');assert.ok(Buffer.byteLength(raw)===s.size);
      const after=fstatSync(fd);
      const unchanged=after.isFile()&&after.dev===s.dev&&after.ino===s.ino&&after.size===s.size&&
        after.mtimeMs===s.mtimeMs&&after.mode===s.mode&&after.uid===s.uid&&after.gid===s.gid;
      assert.ok(unchanged);
      if(after.nlink===1&&after.ctimeMs===s.ctimeMs)return raw;
      if(name==='lease.json'&&attempt===0&&after.nlink===0&&after.ctimeMs>=s.ctimeMs){
        unlinked=s;continue; // close in finally, then one exact secure reopen.
      }
      throw Error('lease file changed');
    }finally{closeSync(fd);}
  }
  throw Error('lease file changed');
}

const command=Object.freeze(['tunnel','--protocol','quic','--edge-ip-version','4','--no-autoupdate','--metrics','127.0.0.1:20241','run','--token-file','/run/cloudflared-token']);
const isMain=process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1]);
if(isMain){
 if(process.env.AI_OFFICE_RENEWABLE_TEST!=='true')console.log('renewable_test_disabled');
 else try{
  assert.equal(process.pid,1);assert.equal(process.argv.length,2);const uid=process.getuid();assert.ok(uid>0);
  const status=readFileSync('/proc/self/status','utf8');
  for(const k of ['CapInh','CapPrm','CapEff','CapBnd','CapAmb'])assert.match(status,new RegExp('^'+k+':\\s+0+$','m'));
  assert.match(status,/^NoNewPrivs:\s+1$/m);
  assert.equal(readFileSync('/etc/resolv.conf','utf8'),'nameserver 127.0.0.1\n');
  const mounts=readFileSync('/proc/self/mountinfo','utf8').split('\n').map(line=>line.split(' '));
  for(const dest of ['/','/etc/resolv.conf',LEASE_DIR,'/run/cloudflared-token'])
    assert.ok(mounts.some(parts=>parts[4]===dest&&parts[5].split(',').includes('ro')));
  // Token metadata only; actual token bytes are consumed exclusively by cloudflared.
  const token=lstatSync('/run/cloudflared-token');assert.ok(token.isFile()&&!token.isSymbolicLink()&&token.nlink===1&&token.uid===uid&&(token.mode&0o077)===0);
  accessSync('/run/cloudflared-token',constants.R_OK);
  const read=()=>readTrustedLease(LEASE_DIR,uid);
  const sessionRaw=readTrustedLease(LEASE_DIR,uid,'session.json');
  assert.match(process.env.APPROVED_SESSION_SHA??'',/^[0-9a-f]{64}$/);
  assert.equal(createHash('sha256').update(sessionRaw).digest('hex'),process.env.APPROVED_SESSION_SHA);
  const approval=JSON.parse(sessionRaw);
  const initial=read();const lease=createRenewableLease(approval,initial);
  const resolver=await startRenewableDns(lease);
  try{
    const dns=JSON.parse(JSON.parse(initial).manifest).dnsApproval;
    const verify=new Resolver({timeout:500,tries:1});verify.setServers(['127.0.0.1']);
    const sort=x=>x.sort((a,b)=>a.name.localeCompare(b.name));
    assert.deepEqual(sort(await verify.resolveSrv(dns.srvName)),sort(dns.targets.map(x=>({name:x.name,priority:x.priority,weight:x.weight,port:7844}))));
    for(const target of dns.targets){assert.deepEqual((await verify.resolve4(target.name)).sort(),[...target.addresses].sort());await assert.rejects(verify.resolve6(target.name),{code:'ENODATA'});}
    if(dns.txt.length)assert.deepEqual(await verify.resolveTxt(dns.txtName),[dns.txt]);else await assert.rejects(verify.resolveTxt(dns.txtName),{code:'ENODATA'});
    lease.renew(read());lease.status(750);
    const result=await runRenewableChild({lease,readLease:read,file:'/usr/local/bin/cloudflared',args:command});
    console.log(JSON.stringify({event:'renewable_child_exit',...result}));
    // No local child exit is proof of an authorized successful Test. An unsolicited
    // child exit or lease stop requires host-side readback and cannot signal PASS.
    if(result.reason==='child_exit')process.exitCode=21;
    else if(result.reason==='lease_refused_or_expired')process.exitCode=result.fault==='lease_read'?22:23;
    else if(result.reason!=='parent_signal')process.exitCode=24;
  }finally{await resolver.close();}
 }catch{console.error('renewable_test_refused');process.exitCode=24;}
}
