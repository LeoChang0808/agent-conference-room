// Actual Worker admission/forwarding + HTTPS relay + Unix origin; only VPC binding is locally emulated.
import assert from 'node:assert/strict';
import {readFile,mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {request as httpsRequest} from 'node:https';
import {join} from 'node:path';
import {startSyntheticOrigin} from './synthetic-origin.mjs';
import {startRelay,loadRelayConfig} from '/app/ops/connector-edge/https-relay.mjs';
import {handleIngress} from './worker.mjs';
const HOST='office-test.example.invalid',root=await mkdtemp('/tmp/vpc-'),tls='/fixture/tls';
const marker=randomBytes(16).toString('hex'),body=JSON.stringify({canary:marker}),edgeDir=join(root,'edge'),control=join(root,'control');
let origin,relay;
try{
 await mkdir(edgeDir,{mode:0o700});await mkdir(control,{mode:0o700});await writeFile(join(control,'run'),'');
 origin=await startSyntheticOrigin({socketPath:join(edgeDir,'edge.sock'),marker});
 relay=await startRelay(loadRelayConfig({CONNECTOR_RELAY_ENABLED:'true',CONNECTOR_RELAY_LISTEN:'127.0.0.1:8443',CONNECTOR_RELAY_TLS_CERT:join(tls,'server.pem'),CONNECTOR_RELAY_TLS_KEY:join(tls,'server.key'),CONNECTOR_RELAY_EDGE_SOCKET:join(edgeDir,'edge.sock'),CONNECTOR_RELAY_PUBLIC_HOST:HOST,CONNECTOR_RELAY_CONTROL:control,CONNECTOR_RELAY_CLIENT_CA:join(tls,'client-ca.pem')}));
 const ca=await readFile(join(tls,'server-ca.pem')),cert=await readFile(join(tls,'client.pem')),key=await readFile(join(tls,'client.key'));
 let calls=0;
 const binding=(opts={})=>({fetch:async request=>{
  calls++;const url=new URL(request.url),payload=Buffer.from(await request.arrayBuffer());
  return new Promise((ok,fail)=>{
   const req=httpsRequest({host:'127.0.0.1',port:8443,servername:HOST,ca,cert,key,agent:false,setHost:false,method:request.method,path:url.pathname,headers:{...Object.fromEntries(request.headers),host:url.host},...opts}, res=>{
    const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>ok(new Response(Buffer.concat(chunks),{status:res.statusCode,headers:res.headers})));});
   req.on('error',fail);req.end(payload);
  });
 }});
 const env={INGRESS_ENABLED:'true',INGRESS_PUBLIC_HOST:HOST,EDGE:binding()};
 const req=(path='/mcp',method='POST',content=body)=>new Request('https://'+HOST+path,{method,...(method==='POST'?{headers:{'content-type':'application/json','content-length':String(Buffer.byteLength(content))},body:content}:{})});
 assert.equal((await handleIngress(req(),{...env,INGRESS_ENABLED:'false'})).status,503);assert.equal(calls,0);
 for(const path of ['/not-found','/authorize','/token','/.well-known/oauth-authorization-server'])assert.equal((await handleIngress(req(path),env)).status,404);
 assert.equal(calls,0);assert.equal((await handleIngress(req('/mcp','GET'),env)).status,405);assert.equal(calls,0);
 const ok=await handleIngress(req(),env);assert.equal(ok.status,200);assert.deepEqual(await ok.json(),{synthetic:true,canary:marker});assert.equal(origin.accepted(),1);
 assert.equal((await handleIngress(req(),env)).status,409);assert.equal(origin.accepted(),1);
 for(const tlsOptions of [{cert:undefined,key:undefined},{servername:'wrong.invalid'},{ca:undefined}])assert.equal((await handleIngress(req(),{...env,EDGE:binding(tlsOptions)})).status,502);
 assert.equal(origin.accepted(),1);
 const mismatch=await handleIngress(req('/mcp','POST',JSON.stringify({canary:'0'.repeat(32)})),env);assert.equal(mismatch.status,400);assert.equal(origin.accepted(),1);
 await writeFile(join(control,'kill'),'');
 assert.equal((await handleIngress(req(),env)).status,503);assert.equal(origin.accepted(),1);
 console.log('PASS actual Worker handler -> emulated single VPC binding -> real verified TLS1.3/mTLS -> actual relay -> exact Unix synthetic origin; default-off, OAuth routes refused, no-client/wrong-SNI/untrusted-server/mismatched marker/kill denied; only one accepted request.');
}finally{await relay?.close();await origin?.close();await rm(root,{recursive:true,force:true});}
