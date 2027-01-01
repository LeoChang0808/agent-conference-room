import assert from "node:assert/strict";
import test from "node:test";
import {mkdir,mkdtemp,realpath,rm,writeFile,stat,symlink,chmod} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {request} from "node:http";
import {loadEdgeConfig,startConnectorEdge} from "./edge.mjs";
import {runLocalDot} from "./local-dot-client.mjs";
import {GATEWAY_PROTOCOL_VERSIONS} from "../../cloudflare-room/src/office-mcp-gateway.mjs";
const HOST="office-test.example.invalid";
const creds={dot:"aot_"+"d".repeat(43),claude:"aot_"+"c".repeat(43),grok:"aot_"+"g".repeat(43)};
async function fixture(){
 const root=await realpath(await mkdtemp(join(tmpdir(),"direct-dot-")));
 const dirs={};for(const n of ["public","local","control","key","core","pair"]) {dirs[n]=join(root,n);await mkdir(dirs[n],{mode:0o700});}
 const env={CONNECTOR_EDGE_ENABLED:"true",CONNECTOR_EDGE_PUBLIC_HOST:HOST,CONNECTOR_EDGE_SOCKET:join(dirs.public,"edge.sock"),
 CONNECTOR_EDGE_CONTROL:dirs.control,CONNECTOR_EDGE_CORE_SOCKET:join(dirs.core,"core.sock"),CONNECTOR_EDGE_CORE_UID:"999",CONNECTOR_EDGE_CORE_GID:"64532",
 CONNECTOR_EDGE_CORE_VOLUME:"ai-office-edge-link-fictional-test",CONNECTOR_EDGE_SERVICE_KEY:join(dirs.key,"key.json"),
 CONNECTOR_EDGE_DOT_DIRECT:"true",CONNECTOR_EDGE_DOT_DIRECT_SOCKET:join(dirs.local,"dot.sock"),CONNECTOR_EDGE_TENANT:"tenant-fictional",
 CONNECTOR_EDGE_OFFICE_ID:"office-test-fictional",CONNECTOR_EDGE_ROOM_ID:"room-test-fictional"};
 return{root,dirs,env,close:()=>rm(root,{recursive:true,force:true})};
}
const scopes=["office.task:read","office.task:write","office.inbox:read","office.inbox:ack"];
const gate={inspect:async bearer=>({seat:Object.keys(creds).find(k=>creds[k]===bearer),scopes,expiresAt:Date.now()+60000})};
for(const name of ["write","readTask","readEvent","readInbox","ackInbox"])gate[name]=async()=>({});
const call=(sock,bearer,path="/mcp",method="POST")=>new Promise((ok,fail)=>{
 const body=method==="POST"?JSON.stringify({jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:GATEWAY_PROTOCOL_VERSIONS.at(-1),capabilities:{},clientInfo:{name:"direct-test",version:"1"}}}):undefined;
 const req=request({socketPath:sock,method,path,headers:{host:HOST,"x-forwarded-proto":"https",...(body?{"content-type":"application/json","content-length":Buffer.byteLength(body),accept:"application/json,text/event-stream"}:{}),...(bearer?{authorization:"Bearer "+bearer}:{})}},r=>{r.resume();r.on("end",()=>ok(r.statusCode));});req.on("error",fail);req.end(body);
});
test("strict direct mode config, no placeholder OAuth, exact Test room and separate socket",async()=>{
 const w=await fixture();try{
  assert.deepEqual(loadEdgeConfig({...w.env,CONNECTOR_EDGE_ENABLED:"false"}),{enabled:false});
  const c=loadEdgeConfig({...w.env,CONNECTOR_EDGE_TASK_TRIAGE:"true",CONNECTOR_EDGE_MEETING:"true",CONNECTOR_EDGE_MEETING_DISPATCH:"true"});
  assert.equal(c.dot,null);assert.equal(c.direct.room.roomId,"room-test-fictional");assert.equal(c.meetingDispatch,true);
  for(const [change,reason] of [
    [{CONNECTOR_EDGE_DOT_DIRECT:"false"},"dot_direct"],[{CONNECTOR_EDGE_DOT_OAUTH:"true"},"dot_direct"],
    [{CONNECTOR_EDGE_DOT_CLIENT_ID:"fake-client"},"dot_direct"],[{CONNECTOR_EDGE_DOT_REDIRECT_URI:"https://chatgpt.com/cb"},"dot_direct"],
    [{CONNECTOR_EDGE_DOT_DIRECT_SOCKET:"relative.sock"},"dot_direct"],[{CONNECTOR_EDGE_OFFICE_ID:"office-company"},"dot_room"],
    [{CONNECTOR_EDGE_DOT_DIRECT_SOCKET:join(w.dirs.public,"other.sock")},"direct_socket_shared"],
    [{CONNECTOR_EDGE_DOT_DIRECT_SOCKET:join(w.dirs.control,"other.sock")},"direct_socket_shared"],
    [{CONNECTOR_EDGE_DOT_DIRECT_SOCKET:join(w.dirs.core,"other.sock")},"direct_socket_shared"]])
   assert.throws(()=>loadEdgeConfig({...w.env,...change}),{reason});
 }finally{await w.close();}
});
test("dedicated direct socket authorizes only Dot, relay socket refuses Dot, kill/anonymous/default OAuth fail closed",async()=>{
 const w=await fixture();let run;
 try{
  run=await startConnectorEdge(loadEdgeConfig(w.env),{gate});
  const a=w.env.CONNECTOR_EDGE_SOCKET,b=w.env.CONNECTOR_EDGE_DOT_DIRECT_SOCKET;
  assert.equal((await stat(a)).mode&0o777,0o600);assert.equal((await stat(b)).mode&0o777,0o600);
  assert.equal(await call(a,creds.grok),503);assert.equal(await call(b,creds.dot),503);
  await writeFile(join(w.dirs.control,"run"),"");
  for(const [socket,bearer,status] of [[a,creds.dot,401],[a,creds.claude,200],[a,creds.grok,200],[b,creds.dot,200],[b,creds.claude,401],[b,creds.grok,401],[b,null,401]])
   assert.equal(await call(socket,bearer),status);
  assert.equal(await call(b,null,"/.well-known/oauth-authorization-server","GET"),404);
  await writeFile(join(w.dirs.control,"kill"),"");assert.equal(await call(b,creds.dot),503);assert.equal(await call(a,creds.grok),503);
 }finally{await run?.close();await w.close();}
});
test("direct socket alias or unsafe owner directory refuses before public listener",async()=>{
 const w=await fixture();try{
  await chmod(w.dirs.local,0o755);
  await assert.rejects(startConnectorEdge(loadEdgeConfig(w.env),{gate}),{reason:"direct_socket_dir"});
  await assert.rejects(stat(w.env.CONNECTOR_EDGE_SOCKET),{code:"ENOENT"});
  await chmod(w.dirs.local,0o700);
  const alias=join(w.root,"alias");await symlink(w.dirs.public,alias);
  await assert.rejects(startConnectorEdge(loadEdgeConfig({...w.env,CONNECTOR_EDGE_DOT_DIRECT_SOCKET:join(alias,"dot.sock")}),{gate}));
  await assert.rejects(stat(w.env.CONNECTOR_EDGE_SOCKET),{code:"ENOENT"});
 }finally{await w.close();}
});

test("local one-shot CLI uses only owner file, lists/calls, closes every session; no token returned",async()=>{
 const w=await fixture();let run;
 try{
  run=await startConnectorEdge(loadEdgeConfig(w.env),{gate});await writeFile(join(w.dirs.control,"run"),"");
  const bearerPath=join(w.root,"bearer");await writeFile(bearerPath,creds.dot+"\n",{mode:0o600});
  const args={socketPath:w.env.CONNECTOR_EDGE_DOT_DIRECT_SOCKET,bearerPath,host:HOST};
  for(let i=0;i<3;i++){
   const result=await runLocalDot({...args,input:{method:"tools/list"}});
   assert.equal(result.httpStatus,200);assert.equal(result.sessionCleanup,"closed");assert.ok(result.reply.result.tools.some(x=>x.name==="office_task_read"));assert.doesNotMatch(JSON.stringify(result),/aot_/);
  }
  const called=await runLocalDot({...args,input:{method:"tools/call",name:"office_task_read",arguments:{taskId:"fictional"}}});
  assert.equal(called.httpStatus,200);assert.equal(called.sessionCleanup,"closed");
  await assert.rejects(runLocalDot({...args,input:{method:"tools/call",name:"office_task_read",arguments:{taskId:creds.dot}}}),{code:"E_INPUT"});
  await chmod(bearerPath,0o644);await assert.rejects(runLocalDot({...args,input:{method:"tools/list"}}),{code:"E_BEARER_FILE"});
  await chmod(bearerPath,0o600);await writeFile(bearerPath,creds.grok+"\n");
  await assert.rejects(runLocalDot({...args,input:{method:"tools/list"}}),{code:"E_INITIALIZE"});
 }finally{await run?.close();await w.close();}
});
