// An owner-only Unix socket provides a fresh answer from the live supervisor.
// A leftover socket or historical marker cannot answer after process death.
import assert from 'node:assert/strict';
import {createServer,createConnection} from 'node:net';
import {chmodSync,unlinkSync,lstatSync} from 'node:fs';

const permit='native_live_verified\n';
const refused='native_live_refused\n';

export async function openNativeLiveGate(path,configSha,verify){
 assert.match(configSha,/^[a-f0-9]{64}$/);
 let stopped=false, listening=false;
 const clients=new Set();
 const server=createServer({pauseOnConnect:true},client=>{
  clients.add(client);
  client.once('close',()=>clients.delete(client));
  client.on('error',()=>client.destroy());
  client.setTimeout(1000,()=>client.destroy());
  let request='';
  client.on('data',data=>{
   request+=data.toString('ascii');
   if(request.length>65){client.destroy();return;}
   if(!request.includes('\n'))return;
   client.pause();
   try{
    assert.equal(request,configSha+'\n');
    assert.ok(!stopped);
    // Only one bounded probe can run at a time, in the supervisor itself.
    assert.equal(verify(),true);
    assert.ok(!stopped);
    client.end(permit);
   }catch{client.end(refused);}
  });
  client.resume();
 });
 server.maxConnections=1;
 const close=()=>{
  if(stopped)return;
  stopped=true;
  for(const client of clients)client.destroy();
  if(listening)server.close();
  try{if(listening)unlinkSync(path);}catch{}
 };
 try{
  await new Promise((done,fail)=>{server.once('error',fail);server.listen(path,()=>{listening=true;done();});});
  chmodSync(path,0o600);
  server.on('error',close);
 }catch(error){close();throw error;}
 return close;
}

export async function requireNativeLiveGate(path,configSha){
 const s=lstatSync(path);
 assert.ok(s.isSocket()&&s.uid===process.getuid()&&(s.mode&0o777)===0o600);
 return new Promise((done,fail)=>{
  const client=createConnection(path);let reply='';
  const timer=setTimeout(()=>client.destroy(Error('live check deadline')),20000);
  client.once('close',()=>clearTimeout(timer));
  client.once('error',fail);
  client.once('connect',()=>client.write(configSha+'\n'));
  client.on('data',chunk=>{
   reply+=chunk.toString('ascii');
   if(reply.length>permit.length+10)client.destroy(Error('live check response'));
  });
  client.once('end',()=>reply===permit?done():fail(Error('live check refused')));
 });
}
