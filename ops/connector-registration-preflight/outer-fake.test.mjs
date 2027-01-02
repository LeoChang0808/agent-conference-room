import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,chmodSync,writeFileSync,realpathSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
const launcher=join(dirname(fileURLToPath(import.meta.url)),'outer-native-launch.mjs');
function run(mutator=()=>{},mode='--dry-run',env={},clock){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'outer-native-fake-')));chmodSync(root,0o700);
 const scope=join(root,'scope');mkdirSync(scope,{mode:0o700});
 // No real host, Token, PKI, source checkout, official evidence or container.
 // Nonexistent fictional paths prove dry-run does not access those resources.
 const c={schema:'ai-office-native-outer.v1',mode:'synthetic',scopeDir:scope,sourceRoot:join(root,'nonexistent-source'),sourceRevision:'c'.repeat(40),publicHost:'office-test.invalid',edgeContainerId:'a'.repeat(64),edgeImage:'sha256:a602dfd4b1eda52b9737d7f6dca22e8df698dc1d3a8760fe1ce8b10846cec68c',edgeSocketVolume:'ai-office-fictional-edge-socket',edgeControlDir:join(root,'nonexistent-control'),pkiDir:join(root,'nonexistent-pki'),tokenFile:join(root,'nonexistent-token'),officialEvidenceFile:join(root,'nonexistent-evidence'),officialEvidenceSha:'b'.repeat(64),uidgid:process.getuid()+':'+process.getgid(),approvedUntilMs:Date.now()+360000,certificateNotAfterMs:Date.now()+480000,releaseApproval:'none',workerDisabledVerifiedAtMs:0};
 const config=join(root,'config.json');mutator(c);writeFileSync(config,JSON.stringify(c),{mode:0o600});
 try{
  const clockArgs=clock===undefined?[]:['--import','data:text/javascript,'+encodeURIComponent('Date.now=()=>'+clock)];
  const child=spawnSync(process.execPath,[...clockArgs,launcher,mode,config],{encoding:'utf8',timeout:3000,
   env:{PATH:'/nonexistent',HOME:'/nonexistent',...env}});
  assert.equal(existsSync(join(scope,'native-renewable-run')),false);
  return {status:child.status,out:child.stdout.trim(),err:child.stderr.trim()};
 }finally{rmSync(root,{recursive:true,force:true});}
}
test('fictional owner config dry-run; no source/credentials/Docker/DNS required',()=>{
 assert.deepEqual(run(),{status:0,out:'native_outer_config_ok_default_inert',err:''});
});
test('synthetic config cannot release transport',()=>{
 const r=run(()=>{},'--release');assert.equal(r.status,1);assert.equal(r.err,'native_outer_launch_config_refused');
});
test('wrong Edge pin, direct volume, external-looking host, fake approval, noncanonical path or floating revision fail closed',()=>{
 for(const change of [c=>c.edgeImage='sha256:a80009e7a4970c31f51d7ba089b79ecb09a8ad1c7e9f33522dbdcc6bba9769d5',c=>c.edgeImage='sha256:028d09599721227a141582e2211d5b6132b2f887ec8b4a870788bae3f9342e0c',c=>c.edgeImage='sha256:'+'f'.repeat(64),c=>c.edgeSocketVolume='ai-office-direct-edge-socket',c=>c.publicHost='not-a-real-site.example.workers.dev',c=>c.releaseApproval='explicit-fresh-approved-test',c=>c.tokenFile='/foo/../bar',c=>c.sourceRoot=c.tokenFile,c=>c.sourceRevision='floating-head']){
  const r=run(change);assert.equal(r.status,1);assert.equal(r.err,'native_outer_launch_config_refused');
 }
});
test('no args: explicit config/mode required; default OFF',()=>{
 const r=spawnSync(process.execPath,[launcher],{encoding:'utf8',timeout:3000,env:{PATH:'/nonexistent',HOME:'/nonexistent'}});
 assert.equal(r.status,1);assert.equal(r.stderr.trim(),'native_outer_launch_config_refused');
});

function duet(c){
 Object.assign(c,{profile:'duet-sdk-test',sourceRevision:'2e972f0920a19465969ed5bd276397546f8cea55',
  edgeImage:'sha256:2babf93bb81c6dd8a2b6352e3daaef1bdbaf5a273847ecdb7070d4f27ddf9548',
  coreImage:'sha256:e59dbca2b67e6619300b1d314f43178c7a6a7f62afa13d804626681836b872ad',coreContainerId:'d'.repeat(64)});
}
test('Duet Test pins accept an inert dry-run and require their exact profile, source and image set',()=>{
 assert.equal(run(duet).status,0);
 assert.equal(run(duet,'--release').status,1);
 for(const mutate of [c=>delete c.profile,c=>c.profile='ordinary',c=>c.sourceRevision='e'.repeat(40),
  c=>c.edgeImage='sha256:a602dfd4b1eda52b9737d7f6dca22e8df698dc1d3a8760fe1ce8b10846cec68c',
  c=>c.coreImage=c.edgeImage,c=>c.coreContainerId=c.edgeContainerId,c=>c.relayImage=c.edgeImage]){
  assert.equal(run(c=>{duet(c);mutate(c);}).status,1);
 }
 assert.equal(run().status,0);
});

test('bounded Duet profile requires the same configured deadline and refuses an expired live gate',()=>{
 const cutoff=Date.parse('2027-01-03T04:00:00Z');
 const env={AI_OFFICE_TEST_WINDOW:'bounded',AI_OFFICE_TEST_CUTOFF_MS:String(cutoff)};
 const profile=c=>{duet(c);Object.assign(c,{mode:'test',publicHost:'fictional-office.fictional-account.workers.dev',
  releaseApproval:'explicit-fresh-approved-test',approvedUntilMs:cutoff,certificateNotAfterMs:cutoff+60000,
  workerDisabledVerifiedAtMs:cutoff-25*60000,
  officialEvidenceSha:"cd275cda3633796bd5322b736932cba935084e3965dd5c0fe5fd20951d551961",
  liveProbe:{bearer:c.scopeDir+'/fictional-bearer',ca:c.scopeDir+'/fictional-ca',cert:c.scopeDir+'/fictional-cert',
   key:c.scopeDir+'/fictional-key',requestId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'}});};
 assert.equal(run(profile,'--dry-run',env,cutoff-25*60000).status,0);
 assert.equal(run(profile,'--dry-run',{AI_OFFICE_TEST_WINDOW:'bounded'},cutoff-25*60000).status,1);
 assert.equal(run(c=>{profile(c);c.approvedUntilMs+=1;},'--dry-run',env,cutoff-25*60000).status,1);
 for(const now of [cutoff,cutoff+1]){
  assert.equal(run(profile,'--release',env,now).status,1);
  assert.equal(run(profile,'--check-live',env,now).status,1);
 }
});
