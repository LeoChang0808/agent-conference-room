// Pure launcher assembly for unique native Linux lease storage. Default-off
// transport; no Docker invocation, DNS, credentials or external operation.
import assert from 'node:assert/strict';
const IMAGE=/^sha256:[a-f0-9]{64}$/,ID=/^[a-f0-9]{64}$/,SHA=/^[a-f0-9]{64}$/;
const entrypoint='/registration/ops/connector-registration-preflight/lease-volume-writer.mjs';
export function nativeLeaseVolumePlan({label,user,writerImage,sessionSha}){
 assert.match(label,/^ai-office-renewable-[a-z0-9-]+$/);assert.match(user,/^[1-9][0-9]*:[0-9]+$/);
 assert.match(writerImage,IMAGE);assert.match(sessionSha,SHA);
 const [uid,gid]=user.split(':'),name=label+'-lease',mount='type=volume,src='+name+',dst=/run/approved-lease,volume-nocopy';
 return Object.freeze({
  name,writerImage,
  createVolumeArgs:Object.freeze(['volume','create','--driver','local','--opt','type=tmpfs','--opt','device=tmpfs','--opt','o=uid='+uid+',gid='+gid+',mode=0700,size=2m,nosuid,nodev,noexec','--label','ai-office.synthetic='+label,name]),
  // Writer image MUST expose exact [node,entrypoint] default entrypoint.
  // No actual cloudflared, socket, source bind, credential or network mount.
  createWriterArgs:Object.freeze(['create','-i','--pull','never','--label','ai-office.synthetic='+label,'--read-only','--cap-drop','ALL','--security-opt','no-new-privileges:true','--restart','no','--user',user,'--network','none','--mount',mount,'-e','AI_OFFICE_LEASE_VOLUME=true',writerImage,'write',sessionSha]),
  connectorMountArgs:Object.freeze(['--mount',mount+',readonly']),
  writerEntrypoint:Object.freeze(['node',entrypoint]),
  watchdogFields:writerId=>{assert.match(writerId,ID);return {writerId,writerImage,name};}
 });
}
