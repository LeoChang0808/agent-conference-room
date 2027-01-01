import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,chmodSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createVolumeWriter,readVolumeSnapshot} from './lease-volume-writer.mjs';
import {fixture} from './lease-volume-synthetic-fixture.mjs';
const pause=ms=>new Promise(r=>setTimeout(r,ms));
test('strict one writer; publish validated next lease; read actual; reject replay, wrong generation and second writer',async()=>{
 const d=mkdtempSync(join(tmpdir(),'volume-writer-'));chmodSync(d,0o700);
 try{
  const f=fixture(),w=createVolumeWriter(d,f.sessionSha);
  assert.equal(w.accept({op:'init',session:f.session,lease:f.first}).sequence,1);
  assert.equal(readVolumeSnapshot(d,f.sessionSha),f.first);
  assert.throws(()=>createVolumeWriter(d,f.sessionSha));
  assert.throws(()=>readVolumeSnapshot(d,'0'.repeat(64)));
  await pause(5);const next=f.next(2);
  assert.deepEqual(w.accept({op:'publish',previousSha:f.sha(f.first),lease:next}),{ok:true,sequence:2,sha256:f.sha(next),expiresAt:JSON.parse(JSON.parse(next).manifest).dnsApproval.expiresAt});
  assert.equal(readVolumeSnapshot(d,f.sessionSha),next);
  assert.equal(readVolumeSnapshot(d,f.sessionSha,'session.json'),f.session);
  assert.throws(()=>w.accept({op:'publish',previousSha:f.sha(next),lease:next}));
  assert.throws(()=>w.accept({op:'publish',previousSha:f.sha(next),lease:f.next(3)}));
  assert.equal(readVolumeSnapshot(d,f.sessionSha),next);
 }finally{rmSync(d,{recursive:true,force:true});}
});

test('native launcher mounts only its scoped volume to network-none writer; connector read-only',async()=>{
 const {nativeLeaseVolumePlan}=await import('./lease-volume-launch.mjs');
 const p=nativeLeaseVolumePlan({label:'ai-office-renewable-unit',user:'501:20',writerImage:'sha256:'+'a'.repeat(64),sessionSha:'b'.repeat(64)});
 assert.equal(p.name,'ai-office-renewable-unit-lease');
 assert.equal(p.createWriterArgs[p.createWriterArgs.indexOf('--network')+1],'none');
 assert.equal(p.createWriterArgs.filter(x=>x==='--mount').length,1);
 assert.ok(p.connectorMountArgs[1].endsWith(',readonly'));
 assert.ok(!p.createWriterArgs.join(' ').includes('token'));
 assert.throws(()=>nativeLeaseVolumePlan({label:'other',user:'0:0',writerImage:'sha256:'+'a'.repeat(64),sessionSha:'b'.repeat(64)}));
});
