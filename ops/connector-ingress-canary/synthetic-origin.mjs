// One-shot synthetic transport probe. No MCP tools, credentials, identity, DB, persistent state or network listener.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {lstat, chmod, realpath} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export async function startSyntheticOrigin({socketPath,marker}){
 assert.match(marker,/^[a-f0-9]{32}$/);assert.equal(resolve(socketPath),socketPath);
 const dir=dirname(socketPath),st=await lstat(dir);
 assert.ok(st.isDirectory()&&st.uid===process.getuid()&&(st.mode&0o777)===0o700);assert.equal(await realpath(dir),dir);
 await assert.rejects(lstat(socketPath),{code:'ENOENT'});
 let accepted=0;
 const expected=Buffer.from(JSON.stringify({canary:marker}));
 const server=createServer((req,res)=>{
  const reply=(status,body)=>{if(!res.writableEnded){res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(body));}};
  if(req.method!=='POST'||req.url!=='/mcp'||req.headers['content-type']!=='application/json'||req.headers['content-length']!==String(expected.length)||req.headers.authorization||req.headers.cookie){req.resume();reply(404,{error:'refused'});return;}
  const chunks=[];let size=0;
  req.on('data',chunk=>{size+=chunk.length;if(size>expected.length){req.destroy();return;}chunks.push(chunk);});
  req.on('end',()=>{if(!Buffer.concat(chunks).equals(expected)){reply(400,{error:'refused'});return;}if(accepted){reply(409,{error:'probe_already_seen'});return;}accepted++;reply(200,{synthetic:true,canary:marker});});
 });
 server.requestTimeout=5000;server.headersTimeout=5000;server.maxConnections=4;
 await new Promise((ok,fail)=>server.once('error',fail).listen(socketPath,ok));await chmod(socketPath,0o600);
 return Object.freeze({accepted:()=>accepted,close:()=>new Promise(ok=>{server.close(ok);server.closeAllConnections();})});
}

if(process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1])){
 if(process.env.AI_OFFICE_SYNTHETIC_ORIGIN!=='true'){console.log('synthetic_origin_disabled');process.exit(0);}
 assert.equal(process.argv.length,2);assert.ok(process.getuid()>0);
 const origin=await startSyntheticOrigin({socketPath:'/run/connector-edge/edge.sock',marker:process.env.SYNTHETIC_ORIGIN_MARKER});
 console.log('synthetic_origin_ready');
 for(const signal of ['SIGTERM','SIGINT'])process.once(signal,()=>origin.close().then(()=>process.exit(0)));
}
