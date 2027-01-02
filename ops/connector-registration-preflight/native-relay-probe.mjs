// Run only in the verified holder network namespace. No DNS or external socket.
// Input files are mounted read-only and the only output is a fixed status.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {request} from 'node:https';

async function probe(){
 const {NATIVE_HOST:host,NATIVE_REQUEST_ID:requestId}=process.env;
 assert.match(host,/^[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/);
 assert.match(requestId,/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
 const tls={ca:readFileSync('/probe/ca.pem'),cert:readFileSync('/probe/client.pem'),key:readFileSync('/probe/client.key')};
 const bearer=readFileSync('/probe/bearer','utf8').trim();
 assert.match(bearer,/^aot_[A-Za-z0-9_-]{43}$/);
 const body=JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'office_meeting_read',arguments:{requestId}}});
 const send=auth=>new Promise((done,fail)=>{
  const req=request({...tls,host:'127.0.0.1',port:8443,servername:host,agent:false,path:'/mcp',method:'POST',
   signal:AbortSignal.timeout(3500),headers:{host,accept:'application/json, text/event-stream',
    'content-type':'application/json','content-length':Buffer.byteLength(body),'mcp-protocol-version':'2025-11-25',
    ...(auth?{authorization:'Bearer '+bearer}:{})}},res=>{
   const chunks=[];let size=0;
   res.on('error',fail);
   res.on('data',chunk=>{size+=chunk.length;if(size>262144)req.destroy(Error('probe size'));else chunks.push(chunk);});
   res.on('end',()=>done({status:res.statusCode,type:res.headers['content-type']?.split(';')[0],body:Buffer.concat(chunks).toString('utf8')}));
  });
  req.on('error',fail);req.end(body);
 });
 assert.equal((await send(false)).status,401);
 const reply=await send(true);
 assert.equal(reply.status,200);
 assert.ok(['application/json','text/event-stream'].includes(reply.type));
 const payloads=reply.type==='application/json'?[reply.body]:reply.body.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5));
 assert.equal(payloads.length,1);
 const rpc=JSON.parse(payloads[0]);
 assert.equal(rpc.id,1);
 assert.equal(rpc.jsonrpc,'2.0');
 assert.ok(!rpc.error&&!rpc.result.isError);
 const meeting=JSON.parse(rpc.result.content[0].text);
 assert.equal(meeting.requestId,requestId);
 assert.equal(meeting.authorityStatus,'current');
}
try{await probe();console.log('native_relay_authenticated');}
catch{console.error('native_relay_probe_refused');process.exitCode=1;}
