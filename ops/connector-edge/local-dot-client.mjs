// One-shot, local-only Dot MCP client. No TCP fallback; no credential in argv/env/logs or response printing.
import { request } from "node:http";
import fs from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const HOST=/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const TOKEN=/^aot_[A-Za-z0-9_-]{43}\n$/;
const MAX=16384, MAX_RESPONSE=262144;
const fail=(code,outcome="not_sent")=>Object.assign(new Error(code),{code,outcome});
const obj=x=>x&&Object.getPrototypeOf(x)===Object.prototype;
const keys=(x,k)=>obj(x)&&Object.keys(x).sort().join()===k.split(",").sort().join();
function credential(path){
 let fd;
 try{
  fd=fs.openSync(path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  const s=fs.fstatSync(fd);
  if(!s.isFile()||s.uid!==process.getuid()||s.nlink!==1||(s.mode&0o777)!==0o600||s.size!==48)throw fail("E_BEARER_FILE");
  const b=Buffer.alloc(49);const n=fs.readSync(fd,b,0,b.length);const text=b.subarray(0,n).toString("utf8");b.fill(0);
  if(!TOKEN.test(text))throw fail("E_BEARER_FILE");return text.trimEnd();
 }catch{throw fail("E_BEARER_FILE");}finally{if(fd!==undefined)fs.closeSync(fd);}
}
function socket(path){
 try{
  if(resolve(path)!==path)throw Error();
  const d=fs.lstatSync(dirname(path)),s=fs.lstatSync(path);
  if(!d.isDirectory()||d.uid!==process.getuid()||(d.mode&0o777)!==0o700||!s.isSocket()||s.uid!==process.getuid()||(s.mode&0o777)!==0o600)throw Error();
 }catch{throw fail("E_DIRECT_SOCKET");}
}
function readInput(){
 const b=Buffer.alloc(MAX+1);let n=0;
 while(n<b.length){const read=fs.readSync(0,b,n,b.length-n);if(!read)break;n+=read;}
 if(n>MAX)throw fail("E_INPUT");try{return JSON.parse(b.subarray(0,n).toString("utf8"));}catch{throw fail("E_INPUT");}
}
export async function runLocalDot({socketPath,bearerPath,host,input}){
 if(typeof host!=="string"||host.length>253||!HOST.test(host))throw fail("E_HOST");
 if(!(keys(input,"method")&&input.method==="tools/list")&&!(keys(input,"method,name,arguments")&&input.method==="tools/call"&&
   /^office_[a-z0-9_]{1,64}$/.test(input.name)&&obj(input.arguments)))throw fail("E_INPUT");
 const raw=JSON.stringify(input);if(Buffer.byteLength(raw)>MAX||/aot_[A-Za-z0-9_-]{43}/.test(raw))throw fail("E_INPUT");
 socket(socketPath);const bearer=credential(bearerPath);
 let session,version,stage="initialize",answer,cleanup="not_opened",error;
 const send=(method,message)=>new Promise((ok,reject)=>{
  try{socket(socketPath);}catch(e){reject(e);return;}
  const body=message===undefined?undefined:Buffer.from(JSON.stringify(message));
  if(body&&body.length>MAX){reject(fail("E_INPUT"));return;}
  let timer;const finish=(result,e)=>{clearTimeout(timer);e?reject(e):ok(result);};
  const req=request({socketPath,agent:false,method,path:"/mcp",headers:{host,"x-forwarded-proto":"https",authorization:"Bearer "+bearer,
    accept:"application/json, text/event-stream",...(body?{"content-type":"application/json","content-length":String(body.length)}:{}),
    ...(session?{"mcp-session-id":session,"mcp-protocol-version":version}:{})}},res=>{
   const chunks=[];let size=0;
   res.on("data",c=>{size+=c.length;if(size>MAX_RESPONSE){res.destroy();finish(null,fail("E_RESPONSE"));}else chunks.push(c);});
   res.on("error",()=>finish(null,fail("E_TRANSPORT")));
   res.on("end",()=>{try{const text=Buffer.concat(chunks).toString("utf8");if(/aot_[A-Za-z0-9_-]{43}/.test(text))throw fail("E_SENSITIVE_RESPONSE");const parsed=text?JSON.parse(text):null;if(/aot_[A-Za-z0-9_-]{43}/.test(JSON.stringify(parsed)))throw fail("E_SENSITIVE_RESPONSE");finish({status:res.statusCode,headers:res.headers,body:parsed});}catch{finish(null,fail("E_RESPONSE"));}});
  });
  req.on("error",()=>finish(null,fail("E_TRANSPORT")));timer=setTimeout(()=>{req.destroy();finish(null,fail("E_TIMEOUT"));},8000);req.end(body);
 });
 try{
  let r=await send("POST",{jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2025-11-25",capabilities:{},clientInfo:{name:"ai-office-local-dot",version:"1"}}});
  if(r.status!==200||!r.body?.result||!/^[A-Za-z0-9_-]{22}$/.test(r.headers["mcp-session-id"]??"")||
     !["2025-06-18","2025-11-25"].includes(r.body.result.protocolVersion))throw fail("E_INITIALIZE");
  session=r.headers["mcp-session-id"];version=r.body.result.protocolVersion;
  r=await send("POST",{jsonrpc:"2.0",method:"notifications/initialized"});if(r.status!==202)throw fail("E_INITIALIZE");
  stage="call";
  r=await send("POST",input.method==="tools/list"?{jsonrpc:"2.0",id:2,method:"tools/list",params:{}}:
   {jsonrpc:"2.0",id:2,method:"tools/call",params:{name:input.name,arguments:input.arguments}});
  answer={httpStatus:r.status,reply:r.body};
 }catch(e){error=fail(e?.code&&/^E_[A-Z_]+$/.test(e.code)?e.code:"E_LOCAL_DOT",stage==="call"?"unknown":"not_sent");}
 finally{if(session){try{cleanup=(await send("DELETE")).status===204?"closed":"unknown";}catch{cleanup="unknown";}}}
 if(error)throw Object.assign(error,{sessionCleanup:cleanup});
 return {...answer,sessionCleanup:cleanup};
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1])){
 try{
  if(process.argv.length!==2)throw fail("E_INPUT");
  const result=await runLocalDot({socketPath:"/run/direct-dot/dot.sock",bearerPath:"/run/dot-bearer",host:process.env.DOT_DIRECT_HOST,input:readInput()});
  process.stdout.write(JSON.stringify(result)+"\n");
 }catch(e){process.stderr.write(JSON.stringify({error:/^E_[A-Z_]+$/.test(e?.code??"")?e.code:"E_LOCAL_DOT",outcome:e.outcome??"not_sent",sessionCleanup:e.sessionCleanup??"not_opened"})+"\n");process.exitCode=1;}
}
