import {Miniflare,convertV4MiniflareOptions} from "miniflare";
import assert from "node:assert/strict";
import {dirname} from "node:path";
const bundle=process.env.TEST_MCP_BUNDLE||"/tmp/tri-mcp-check/mcp.js";
const mcpUrl="http://localhost/mcp", admin="mock-admin-secret-not-a-real-secret-123";
const mockAuth=`import {WorkerEntrypoint} from "cloudflare:workers";
export default class MockAuth extends WorkerEntrypoint {
 async validateToken(resource,token){
  const seat={dot:"dot",claude:"claude",grok:"grok",read:"dot",wrong:"dot"}[token];
  if(!seat) return null;
  const id={dot:"1",claude:"2",grok:"3",read:"4",wrong:"5"}[token];
  return { audience: token==="wrong"?"http://localhost/other":resource, scope:token==="read"?["room:read"]:["room:read","room:submit"], clientId:"synthetic-mock-client",userId:"123",expiresAt:Math.floor(Date.now()/1000)+900,props:{seat,userId:"123",grantId:"00000000-0000-0000-0000-00000000000"+id,approvedAt:1700000000000+Date.now()-1700000000000} };
 }
}`;
// A stable fixture timestamp per identity; not regenerated for each use.
const fixtureTime=Date.now();const mock=mockAuth.replace("1700000000000+Date.now()-1700000000000",String(fixtureTime));
const mf=new Miniflare(convertV4MiniflareOptions({workers:[
 {name:"mcp",modules:true,rootPath:dirname(bundle),scriptPath:bundle,compatibilityDate:"2026-12-30",compatibilityFlags:["nodejs_compat"],
  bindings:{MCP_SERVER_URL:mcpUrl,AUTH_SERVER_URL:"http://localhost:8799",OPERATOR_SECRET:admin},
  serviceBindings:{AUTH_SERVER:"auth"},durableObjects:{ROOM:{className:"Room",useSQLite:true}}},
 {name:"auth",modules:true,script:mock,compatibilityDate:"2026-12-30"}
]}));
let n=0;
async function rpc(token,method,params={}){
 const headers={"Content-Type":"application/json","Accept":"application/json, text/event-stream"};
 if(token)headers.Authorization="Bearer "+token;
 const response=await mf.dispatchFetch(mcpUrl,{method:"POST",headers,body:JSON.stringify({jsonrpc:"2.0",id:++n,method,params})});
 const raw=await response.text();let j;try{j=JSON.parse(raw)}catch{const data=raw.split("\n").find(x=>x.startsWith("data: "));if(data)j=JSON.parse(data.slice(6))}
 return {status:response.status,j,raw,headers:response.headers};
}
async function tool(token,name,args={}){
 const r=await rpc(token,"tools/call",{name,arguments:args});
 assert.equal(r.status,200,r.raw);
 assert.ok(r.j?.result,r.raw);return r.j.result;
}
async function op(action,grantId,credential=admin){
 const r=await mf.dispatchFetch("http://localhost/operator",{method:"POST",headers:{Authorization:"Bearer "+credential,"Content-Type":"application/json"},body:JSON.stringify({action,...(grantId&&typeof grantId==="object"?grantId:{grantId})})});
 return {status:r.status,body:await r.json()};
}
const body=r=>JSON.parse(r.content[0].text);
try {
 let r=await rpc(null,"initialize",{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"smoke",version:"1"}});
 assert.equal(r.status,401);assert.ok(r.headers.get("WWW-Authenticate")?.includes("resource_metadata"));assert.equal((await rpc("wrong","tools/list")).status,401);
 const metadata=await mf.dispatchFetch("http://localhost/.well-known/oauth-protected-resource/mcp");assert.equal(metadata.status,200);assert.equal((await metadata.json()).resource,mcpUrl);
 r=await rpc("dot","initialize",{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"smoke",version:"1"}});
 assert.equal(r.status,200,r.raw);assert.ok(r.j?.result?.serverInfo,r.raw);
 const notification=await mf.dispatchFetch(mcpUrl,{method:"POST",headers:{Authorization:"Bearer dot","Content-Type":"application/json",Accept:"application/json, text/event-stream"},body:JSON.stringify({jsonrpc:"2.0",method:"notifications/initialized"})});assert.equal(notification.status,202);
 r=await rpc("dot","tools/list");assert.equal(r.status,200,r.raw);assert.deepEqual(r.j.result.tools.map(x=>x.name).sort(),["get_packet","request_access","submit"]);
 r=await rpc("read","tools/list");assert.deepEqual(r.j.result.tools.map(x=>x.name).sort(),["get_packet","request_access"]);
 assert.equal((await op("status",null,"not-authorized")).status,403);
 assert.equal((await op("open")).status,200);
 for(const token of ["dot","claude","grok"]){
  const pending=body(await tool(token,"request_access"));assert.equal(pending.status,"pending");
  assert.equal((await tool(token,"get_packet")).isError,true);
  assert.equal((await op("approve",pending.session)).status,200);
 }
 for(const phase of ["proposal","review","revision"]){
  for(const token of ["dot","claude","grok"]){
   const packet=body(await tool(token,"get_packet"));assert.equal(packet.phase,phase);assert.equal(packet.previousRounds[phase],undefined);
  }
  const attempts=await Promise.all(["dot","dot","claude","grok"].map(token=>tool(token,"submit",{roomId:"synthetic-v1",phase,text:token+" synthetic "+phase})));
  assert.equal(attempts.filter(x=>!x.isError&&body(x).accepted).length,3);
  assert.equal(attempts.filter(x=>x.isError).length,1);
 }
 const result=await op("export");assert.equal(result.body.phase,"awaiting_human");
 assert.equal(Object.values(result.body.rounds).flatMap(Object.values).length,9);
 // Existing synthetic-v1 must keep its nine responses byte-for-byte through new rooms.
 const legacy=JSON.stringify(result.body);
 // Human notebook is operator-only, independently versioned and never in legacy export or MCP.
 const noteId="10000000-0000-0000-0000-000000000001",backupId="10000000000000000000000000000002";
 const h0=await op("human_get",{roomId:"synthetic-v1"});assert.equal(h0.body.revision,0);
 assert.equal((await op("human_get",{roomId:"synthetic-v1"},"dot")).status,403);
 assert.equal((await op("human_get",{roomId:"synthetic-v1",ownerId:"other"})).status,400);
 const imported={synthesis:{text:"Synthetic former local synthesis",at:new Date(fixtureTime).toISOString()},notes:[{id:backupId,kind:"decision",text:"Synthetic human opinion; not approval",at:new Date(fixtureTime).toISOString()}]};
 const migrate={roomId:"synthetic-v1",record:imported,expectedRevision:0,confirm:true,synthetic:true};
 assert.equal((await op("human_migrate",{...migrate,confirm:false})).status,400);
 assert.equal((await op("human_migrate",migrate)).body.revision,1);assert.equal((await op("human_migrate",migrate)).body.revision,1);
 const write={roomId:"synthetic-v1",kind:"question",text:"Synthetic human-only question",opId:noteId,expectedRevision:1,confirm:true,synthetic:true};
 assert.equal((await op("human_write",{...write,confirm:false})).status,400);assert.equal((await op("human_write",write)).body.revision,2);
 assert.equal((await op("human_write",write)).body.revision,2);assert.equal((await op("human_write",{...write,text:"different ID payload"})).status,400);
 assert.equal((await op("human_write",{...write,opId:crypto.randomUUID(),expectedRevision:1})).status,400);
 assert.equal((await op("human_migrate",{...migrate,expectedRevision:2,record:{...imported,synthesis:{...imported.synthesis,text:"conflicting synthesis"}}})).status,400);
 const h2=(await op("human_get",{roomId:"synthetic-v1"})).body;assert.equal(h2.notes.length,2);assert.equal(h2.ownerMode,"single_operator");
 assert.equal(JSON.stringify((await op("export")).body),legacy);assert.equal((await tool("dot","get_packet")).isError,true);
 console.log("Human notebook: operator-only, separate key, migration idempotent, CAS and duplicate safe, legacy export untouched PASS");
const draft={title:"Second synthetic room",context:"Fictional test task",tasks:{dot:"Dot only",claude:"Claude only",grok:"Grok only"},synthetic:true,confirm:true};
 assert.equal((await op("create_room",{...draft,confirm:false})).status,400);
 const created=await op("create_room",draft);assert.equal(created.status,200);const roomId=created.body.id;assert.notEqual(roomId,"synthetic-v1");assert.equal(created.body.open,false);
 const other=(await op("create_room",{...draft,title:"Third separate synthetic room"})).body.id;
 const catalog=(await op("list_rooms")).body.rooms;assert.deepEqual(catalog.map(x=>x.id),["synthetic-v1",roomId,other]);assert.equal(catalog[0].counts.revision,3);
 assert.equal((await tool("dot","request_access",{roomId})).isError,true);assert.equal((await op("open",{roomId})).status,400);assert.equal((await op("open",{roomId,confirm:true})).status,200);
 assert.equal((await tool("dot","get_packet",{roomId})).isError,true);assert.equal((await tool("dot","get_packet",{roomId:other})).isError,true);
 for(const token of ["dot","claude","grok"]){const request=body(await tool(token,"request_access",{roomId}));assert.equal(request.status,"pending");assert.equal((await tool(token,"get_packet",{roomId})).isError,true);assert.equal((await op("approve",{roomId,grantId:request.session})).status,400);assert.equal((await op("approve",{roomId,grantId:request.session,confirm:true})).status,200);}
 for(const phase of ["proposal","review","revision"]){for(const token of ["dot","claude","grok"]){const packet=body(await tool(token,"get_packet",{roomId}));assert.equal(packet.roomId,roomId);assert.equal(packet.seatTask,draft.tasks[token]);assert.equal(packet.previousRounds[phase],undefined);assert.ok(!JSON.stringify(packet).includes(draft.tasks[Object.keys(draft.tasks).find(x=>x!==token)]));assert.equal((await tool(token,"submit",{roomId:other,phase,text:"not this room"})).isError,true);}
 const attempts=await Promise.all(["dot","dot","claude","grok"].map(token=>tool(token,"submit",{roomId,phase,text:"new room "+token+phase})));assert.equal(attempts.filter(x=>!x.isError).length,3);}
 assert.equal((await op("export",{roomId})).body.phase,"awaiting_human");assert.equal((await op("export",{roomId:other})).body.phase,"proposal");assert.equal(JSON.stringify((await op("export")).body),legacy);
 const emptyNew=(await op("human_get",{roomId})).body;assert.equal(emptyNew.revision,0);assert.equal(emptyNew.notes.length,0);assert.equal((await op("human_get",{roomId:other})).status,400);assert.ok(!JSON.stringify((await op("export",{roomId})).body).includes("Synthetic human-only question"));
 assert.equal((await tool("dot","get_packet")).isError,true); // Omitted roomId never switches to a new room.
 console.log("Multi-room: explicit creation/open/room approvals, seat directions, deny cross-room, new 9/9, legacy unchanged PASS");
 assert.equal((await op("close")).status,200);
 assert.equal((await tool("dot","get_packet")).isError,true);
 console.log("Real Workers SDK OAuthResourceServer + MCP transport + SQLite DO: auth challenge, metadata, wrong audience, initialize, notification, tools/list, tool calls, concurrent duplicate rejection, 9 submissions, protected operator approval, and close PASS (mock authorization service only).");
} finally {await mf.dispose();}
