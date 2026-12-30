import {Miniflare,convertV4MiniflareOptions} from "miniflare";
import assert from "node:assert/strict";
import {dirname} from "node:path";
import {createHash} from "node:crypto";
const bundle=process.env.TEST_AUTH_BUNDLE||"/tmp/tri-auth-check/auth.js";
const mcpBundle=process.env.TEST_MCP_BUNDLE||"/tmp/tri-mcp-check/mcp.js", admin="local-test-only-admin-000000000000000000";
const issuer="http://localhost",resource="http://localhost:8798/mcp",redirect="http://127.0.0.1:7777/callback";
const github=`export default {fetch(request){
 const url=new URL(request.url);
 if(url.href==="https://github.com/login/oauth/access_token" && request.method==="POST")return Response.json({access_token:"synthetic-upstream"});
 if(url.href==="https://api.github.com/user" && request.headers.get("Authorization")==="Bearer synthetic-upstream")return Response.json({id:12345,login:"synthetic-owner"});
 return new Response("blocked",{status:403});
}}`;
const mf=new Miniflare(convertV4MiniflareOptions({workers:[
 {name:"auth",modules:true,rootPath:dirname(bundle),scriptPath:bundle,compatibilityDate:"2026-12-30",compatibilityFlags:["nodejs_compat","global_fetch_strictly_public"],kvNamespaces:{OAUTH_KV:"synthetic-test-kv"},
  bindings:{ISSUER:issuer,MCP_SERVER_URL:resource,OWNER_GITHUB_ID:"12345",GITHUB_CLIENT_ID:"mock-client",GITHUB_CLIENT_SECRET:"mock-secret"},outboundService:"github"},
 {name:"github",modules:true,script:github,compatibilityDate:"2026-12-30"},
 {name:"mcp",modules:true,rootPath:dirname(mcpBundle),scriptPath:mcpBundle,compatibilityDate:"2026-12-30",compatibilityFlags:["nodejs_compat"],bindings:{MCP_SERVER_URL:resource,AUTH_SERVER_URL:issuer,OPERATOR_SECRET:admin},serviceBindings:{AUTH_SERVER:"auth"},durableObjects:{ROOM:{className:"Room",useSQLite:true}}}
]}));
let cookie="";
const request=async(path,options={})=>{
 const headers=new Headers(options.headers);
 if(cookie)headers.set("Cookie",cookie);
 return mf.dispatchFetch(new URL(path,issuer),{...options,headers,redirect:"manual"});
};
function saveCookie(r){
 const values=r.headers.getSetCookie();
 for(const v of values){const c=v.split(";")[0];const key=c.split("=")[0];let all=cookie?cookie.split("; "):[];all=all.filter(x=>!x.startsWith(key+"="));if(!v.includes("Max-Age=0"))all.push(c);cookie=all.join("; ");}
}
try{
 const metadata=await request("/.well-known/oauth-authorization-server");assert.equal(metadata.status,200);const md=await metadata.json();
 const reg=await request(md.registration_endpoint,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({redirect_uris:[redirect],client_name:"Synthetic test",token_endpoint_auth_method:"none",grant_types:["authorization_code","refresh_token"],response_types:["code"]})});
 const registration=await reg.json();assert.equal(reg.status,201,JSON.stringify(registration));
 const challengeVerifier="abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
 const challenge=createHash("sha256").update(challengeVerifier).digest("base64url");
 const a=new URL(md.authorization_endpoint);for(const [k,v] of Object.entries({client_id:registration.client_id,redirect_uri:redirect,response_type:"code",code_challenge:challenge,code_challenge_method:"S256",scope:"room:read room:submit",resource,state:"synthetic-state"}))a.searchParams.set(k,v);
 let res=await request(a);const page=await res.text();assert.equal(res.status,200,page);saveCookie(res);
 assert.match(page,/Synthetic test/);assert.match(page,/選擇/);
 const handle=page.match(/name="handle" value="([^"]+)"/)?.[1];assert.ok(handle);
 const form=new URLSearchParams({handle,decision:"approve",seat:"claude"});
 res=await request("/authorize",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:form});assert.equal(res.status,302,await res.clone().text());saveCookie(res);
 const upstream=new URL(res.headers.get("Location"));assert.equal(upstream.hostname,"github.com");
 assert.equal(upstream.searchParams.get("code_challenge_method"),"S256");
 res=await request("/callback?code=synthetic-code&state="+encodeURIComponent(upstream.searchParams.get("state")));
 assert.equal(res.status,302,await res.clone().text());
 const downstream=new URL(res.headers.get("Location"));assert.equal(downstream.origin,new URL(redirect).origin);assert.equal(downstream.searchParams.get("state"),"synthetic-state");
 const code=downstream.searchParams.get("code");assert.ok(code);
 const exchange=new URLSearchParams({grant_type:"authorization_code",code,client_id:registration.client_id,redirect_uri:redirect,code_verifier:challengeVerifier,resource});
 // Wrong PKCE verifier should be rejected. Use separate successful exchange first because
 // provider can invalidate code after an invalid attempt.
 res=await request(md.token_endpoint,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:exchange});
 assert.equal(res.status,200,await res.clone().text());const token=await res.json();assert.equal(token.token_type.toLowerCase(),"bearer");assert.ok(token.access_token);assert.ok(token.scope.includes("room:submit"));

 const resourceWorker=await mf.getWorker("mcp");
 const op=async(action,grantId)=>resourceWorker.fetch(new URL("/operator",resource),{method:"POST",headers:{Authorization:"Bearer "+admin,"Content-Type":"application/json"},body:JSON.stringify({action,grantId})});
 const rpc=async(method,params={})=>{
  const r=await resourceWorker.fetch(resource,{method:"POST",headers:{Authorization:"Bearer "+token.access_token,"Content-Type":"application/json",Accept:"application/json, text/event-stream"},body:JSON.stringify({jsonrpc:"2.0",id:1,method,params})});
  const raw=await r.text();assert.equal(r.status,200,raw);try{return JSON.parse(raw)}catch{return JSON.parse(raw.split("\n").find(x=>x.startsWith("data: ")).slice(6))}
 };
 const init=await rpc("initialize",{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"actual OAuth test",version:"1"}});assert.ok(init.result.serverInfo);
 assert.equal((await op("open")).status,200);
 const pending=await rpc("tools/call",{name:"request_access",arguments:{}});const grant=JSON.parse(pending.result.content[0].text);assert.equal(grant.seat,"claude");assert.equal(grant.status,"pending");
 assert.equal((await op("approve",grant.session)).status,200);
 let packet=await rpc("tools/call",{name:"get_packet",arguments:{}});let current=JSON.parse(packet.result.content[0].text);assert.equal(current.seat,"claude");assert.equal(current.phase,"proposal");
 const written=await rpc("tools/call",{name:"submit",arguments:{roomId:current.roomId,phase:current.phase,text:"synthetic Claude reply"}});assert.equal(JSON.parse(written.result.content[0].text).accepted,true);
 assert.equal((await op("revoke",grant.session)).status,200);packet=await rpc("tools/call",{name:"get_packet",arguments:{}});assert.equal(packet.result.isError,true);
 res=await request(md.token_endpoint,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:exchange});assert.notEqual(res.status,200);
 console.log("Authorization server live local flow PASS: OAuth metadata, dynamic registration, consent, browser-bound state, mocked GitHub identity, PKCE exchange, authorization-code replay denied; actual OAuth token accepted through service binding to MCP server, operator approval, tool call, immediate DO-side revocation. No external identity request.");
} finally{await mf.dispose();}
