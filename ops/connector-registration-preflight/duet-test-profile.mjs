import assert from 'node:assert/strict';
import {dirname} from 'node:path';

export const DUET_TEST = Object.freeze({
 name:'duet-sdk-test',
 sourceRevision:'2e972f0920a19465969ed5bd276397546f8cea55',
 edge:'sha256:2babf93bb81c6dd8a2b6352e3daaef1bdbaf5a273847ecdb7070d4f27ddf9548',
 relay:'sha256:ed6a3b5b0f7322338b27de0b564da5ac70dd23537f0909dbc344616faa282965',
 core:'sha256:e59dbca2b67e6619300b1d314f43178c7a6a7f62afa13d804626681836b872ad',
});

export function verifyDuetTestContainers(config,edge,core){
 const mount=(container,destination,type,rw)=>{
  const matches=container.Mounts.filter(m=>m.Destination===destination);
  assert.equal(matches.length,1);
  assert.equal(matches[0].Type,type);
  assert.equal(matches[0].RW,rw);
  return matches[0];
 };
 const env=(name,value)=>{
  assert.deepEqual(edge.Config.Env.filter(entry=>entry.startsWith(name+'=')),[name+'='+value]);
 };
 assert.equal(edge.Image,DUET_TEST.edge);
 assert.equal(edge.Path,'node');
 assert.deepEqual(edge.Args,['ops/connector-edge/duet-test.mjs']);
 env('CONNECTOR_EDGE_ENABLED','true');
 env('CONNECTOR_EDGE_PUBLIC_HOST',config.publicHost);
 env('CONNECTOR_EDGE_SOCKET','/run/connector-edge/edge.sock');
 env('CONNECTOR_EDGE_CONTROL','/run/connector-edge-control');
 env('CONNECTOR_EDGE_CORE_SOCKET','/run/ai-office-edge-link/core.sock');
 env('CONNECTOR_EDGE_DUET_OAUTH','true');
 env('CONNECTOR_EDGE_DOT_DIRECT','true');
 env('CONNECTOR_EDGE_MEETING','true');
 const control=mount(edge,'/run/connector-edge-control','bind',false);
 assert.ok([config.edgeControlDir,'/host_mnt'+config.edgeControlDir].includes(control.Source));
 const prefix='CONNECTOR_EDGE_DOT_DIRECT_SOCKET=';
 const sockets=edge.Config.Env.filter(entry=>entry.startsWith(prefix));
 assert.equal(sockets.length,1);
 const directPath=dirname(sockets[0].slice(prefix.length));
 const direct=mount(edge,directPath,'volume',true);
 const edgeLink=mount(edge,'/run/ai-office-edge-link','volume',false);
 assert.match(edgeLink.Name,/^ai-office-edge-link-[a-z0-9][a-z0-9-]{7,47}$/);
 env('CONNECTOR_EDGE_CORE_VOLUME',edgeLink.Name);
 assert.equal(new Set([direct.Name,edgeLink.Name,config.edgeSocketVolume]).size,3);
 assert.equal(core.Id,config.coreContainerId);
 assert.equal(core.Image,DUET_TEST.core);
 assert.equal(core.State.Running,true);
 assert.equal(core.Path,'/usr/local/bin/node');
 assert.deepEqual(core.Args,['/runner/ops/seat-test-runtime/role.mjs','core']);
 assert.equal(mount(core,'/edge-link','volume',true).Name,edgeLink.Name);
}
