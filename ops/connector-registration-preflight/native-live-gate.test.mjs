import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawn,execFile} from 'node:child_process';
import {once} from 'node:events';
import {promisify} from 'node:util';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,existsSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DUET_TEST} from './duet-test-profile.mjs';
import {openNativeLiveGate} from './native-live-gate.mjs';

const launcher=fileURLToPath(new URL('./outer-native-launch.mjs',import.meta.url));
const gateModule=new URL('./native-live-gate.mjs',import.meta.url).href;
const run=promisify(execFile);
// A canonical short path is required by AF_UNIX on the deployment platform.
function fixture(t){
 const scope=mkdtempSync(join(realpathSync('/tmp'),'live-'));
 t.after(()=>rmSync(scope,{recursive:true,force:true}));
 const p=name=>join(scope,name);
 const c={profile:DUET_TEST.name,sourceRevision:DUET_TEST.sourceRevision,edgeImage:DUET_TEST.edge,
  coreImage:DUET_TEST.core,coreContainerId:'d'.repeat(64),edgeContainerId:'a'.repeat(64),
  schema:'ai-office-native-outer.v1',mode:'test',scopeDir:scope,sourceRoot:p('source'),
  publicHost:'fictional.fixture.workers.dev',edgeSocketVolume:'ai-office-fixture-edge-socket',
  edgeControlDir:p('control'),pkiDir:p('pki'),tokenFile:p('token'),officialEvidenceFile:p('evidence'),
  officialEvidenceSha:'cd275cda3633796bd5322b736932cba935084e3965dd5c0fe5fd20951d551961',
  uidgid:process.getuid()+':'+process.getgid(),approvedUntilMs:Date.now()+360000,
  certificateNotAfterMs:Date.now()+480000,releaseApproval:'explicit-fresh-approved-test',workerDisabledVerifiedAtMs:Date.now(),
  liveProbe:{bearer:p('bearer'),ca:p('ca'),cert:p('cert'),key:p('key'),requestId:'12345678-1234-1234-1234-123456789abc'}};
 const canonical='{'+Object.keys(c).sort().map(k=>JSON.stringify(k)+':'+(k==='liveProbe'
  ?JSON.stringify(Object.fromEntries(Object.entries(c[k]).sort(([a],[b])=>a.localeCompare(b)))):JSON.stringify(c[k]))).join(',')+'}';
 const hash=createHash('sha256').update(canonical).digest('hex');
 writeFileSync(p('config'),JSON.stringify(c),{mode:0o600});
 mkdirSync(p('native-renewable-run'),{mode:0o700});
 writeFileSync(p('native-renewable-run/started.json'),'{}',{mode:0o600});
 const check=()=>run(process.execPath,[launcher,'--check-live',p('config')],{timeout:2500});
 return {p,hash,check};
}

test('actual launcher check requires each fresh prerequisite and refuses after owner stop',async t=>{
 const {p,hash,check}=fixture(t);
 const state={connector:true,writer:true,holder:true,relay:true,lease:true,guard:true,authenticated:true};
 const close=await openNativeLiveGate(p('live.sock'),hash,()=>Object.values(state).every(Boolean));
 t.after(close);
 assert.equal((await check()).stdout.trim(),'native_live_verified');
 for(const key of Object.keys(state)){
  state[key]=false;
  await assert.rejects(check(),/native_outer_launch_config_refused/);
  state[key]=true;
 }
 close();
 await assert.rejects(check());
 assert.ok(existsSync(p('native-renewable-run/started.json')));
});

test('SIGKILL of host supervisor leaves historical artifacts but launcher refuses',async t=>{
 const {p,hash,check}=fixture(t);
 const child=spawn(process.execPath,['--input-type=module','-e',
  'import {openNativeLiveGate} from '+JSON.stringify(gateModule)+';await openNativeLiveGate(process.argv[1],process.argv[2],()=>true);console.log("ready");',
  p('live.sock'),hash],{stdio:['ignore','pipe','pipe']});
 t.after(()=>child.kill());
 const ready=await Promise.race([once(child.stdout,'data'),once(child,'exit').then(()=>[])]);
 assert.equal(ready[0]?.toString().trim(),'ready');
 assert.equal((await check()).stdout.trim(),'native_live_verified');
 const exited=once(child,'exit');child.kill('SIGKILL');await exited;
 assert.ok(existsSync(p('live.sock'))&&existsSync(p('native-renewable-run/started.json')));
 await assert.rejects(check(),/native_outer_launch_config_refused/);
});
