import {AuthorizationError,OAuthAuthorizationServer} from "@cloudflare/workers-oauth-provider";
import {env,WorkerEntrypoint} from "cloudflare:workers";
import {SEATS,SCOPES} from "./core.mjs";
import {deploymentEnvironment,environmentView,compatiblePrincipal} from "./environment.mjs";

const authServer=new OAuthAuthorizationServer({
 issuer:env.ISSUER,resources:[env.MCP_SERVER_URL],scopesSupported:SCOPES,
 clientIdMetadataDocumentEnabled:true,clientRegistrationEndpoint:"/oauth/register",accessTokenTTL:900,refreshTokenTTL:43200,
});
const esc=value=>String(value??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const fail=(msg,status=403)=>new Response(msg,{status,headers:{"Cache-Control":"no-store","Content-Type":"text/plain; charset=utf-8"}});
const digest=async text=>btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(text))))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
const githubClient=e=>deploymentEnvironment(e)==="production"?e.PROD_GITHUB_CLIENT_ID:e.GITHUB_CLIENT_ID;
const githubSecret=e=>deploymentEnvironment(e)==="production"?e.PROD_GITHUB_CLIENT_SECRET:e.GITHUB_CLIENT_SECRET;
function enabled(e){
 return /^[0-9]+$/.test(e.OWNER_GITHUB_ID||"")&&!!githubClient(e)&&!!githubSecret(e)&&!e.ISSUER.includes("example.invalid")&&!e.MCP_SERVER_URL.includes("example.invalid");
}
function consentHtml(details,handle,profile){
 const heading=profile==="production"?"正式環境授權":"測試授權";
 return `<!doctype html><meta charset="utf-8"><h1>Tri-Agent Room｜${heading}</h1>
 <p>Client: ${esc(details.clientName)} | domain: ${esc(details.clientDomain||"未驗證（DCR）")}</p><p>Redirect host: ${esc(details.redirectHost)}, loopback: ${esc(details.redirectIsLoopback)}</p>
 <p>Requested scopes: ${esc(details.scope?.join(" ")??"")}。僅合成議題讀取和本席提交，無公司資料、無人類決議權。</p>
 <p>只在你認得此客戶端與回呼網址時繼續。選擇明確的席位，GitHub 登入後還須本機操作員核准 session。選擇席位是使用者指定而非客戶端品牌驗證。</p>
 <form method="post"><input type="hidden" name="handle" value="${esc(handle)}"><label>席位<select name="seat" required><option value="">選擇</option>${SEATS.map(x=>`<option value="${x}">${x}</option>`).join("")}</select></label><button name="decision" value="approve">同意並登入 GitHub</button><button name="decision" value="deny" formnovalidate>拒絕</button></form>`;
}
async function authorize(req,e){
 const oauth=authServer.getOAuthApi(e);
 if(req.method==="GET"){
   const ar=await oauth.parseAuthRequest(req);
   if(!ar.scope.includes("room:read"))return fail("Client must request room:read",400);
   const details=await oauth.describeConsent(ar);
   const consent=await oauth.beginConsent(ar);
   consent.headers.set("Content-Type","text/html; charset=utf-8");
   consent.headers.set("Cache-Control","no-store");
   return new Response(consentHtml(details,consent.handle,deploymentEnvironment(e)),{headers:consent.headers});
 }
 if(req.method!=="POST")return fail("Method not allowed",405);
 const form=await req.formData();
 const handle=String(form.get("handle"));
 if(form.get("decision")!=="approve"){
   const denied=await oauth.denyConsent(req,handle);
   return new Response(null,{status:302,headers:denied.headers});
 }
 const seat=String(form.get("seat"));
 if(!SEATS.includes(seat))return fail("Seat required",400);
 const approved=await oauth.approveConsent(req,handle);
 const verifier=crypto.randomUUID()+crypto.randomUUID();
 const {state,headers}=await oauth.beginUpstream(approved.request,{data:{verifier,seat},headers:approved.headers});
 const url=new URL("https://github.com/login/oauth/authorize");
 for(const [k,v] of Object.entries({client_id:githubClient(e),redirect_uri:new URL("/callback",e.ISSUER).href,scope:"read:user",state,code_challenge:await digest(verifier),code_challenge_method:"S256"}))url.searchParams.set(k,v);
 headers.set("Location",url.href);headers.set("Cache-Control","no-store");
 return new Response(null,{status:302,headers});
}
async function callback(req,e){
 if(req.method!=="GET")return fail("Method not allowed",405);
 const oauth=authServer.getOAuthApi(e);
 const {request:original,data,headers}=await oauth.finishUpstream(req);
 const code=new URL(req.url).searchParams.get("code");
 if(!code||!SEATS.includes(data?.seat))return fail("Login cancelled or invalid",400);
 const tokenResponse=await fetch("https://github.com/login/oauth/access_token",{
   method:"POST",redirect:"error",headers:{"Accept":"application/json","Content-Type":"application/json"},
   body:JSON.stringify({client_id:githubClient(e),client_secret:githubSecret(e),code,code_verifier:data.verifier,redirect_uri:new URL("/callback",e.ISSUER).href})});
 if(!tokenResponse.ok)return fail("GitHub login failed");
 const t=await tokenResponse.json();
 if(typeof t.access_token!=="string")return fail("GitHub login failed");
 const userResponse=await fetch("https://api.github.com/user",{redirect:"error",headers:{Authorization:"Bearer "+t.access_token,"User-Agent":"tri-agent-room","Accept":"application/vnd.github+json"}});
 if(!userResponse.ok)return fail("Identity check failed");
 const user=await userResponse.json();
 if(String(user.id)!==e.OWNER_GITHUB_ID)return fail("Account not allowed");
 // No upstream token is retained or exposed. Only authenticated principal and explicit seat approval.
 const props={userId:String(user.id),seat:data.seat,grantId:crypto.randomUUID(),approvedAt:Date.now(),environment:deploymentEnvironment(e)};
 const scope=original.scope.filter(s=>SCOPES.includes(s));
 if(!scope.includes("room:read"))return fail("Missing scope");
 const {redirectTo}=await oauth.completeAuthorization({request:original,userId:props.userId,metadata:{},scope,props});
 headers.set("Location",redirectTo);headers.set("Cache-Control","no-store");
 return new Response(null,{status:302,headers});
}
export default class AuthServer extends WorkerEntrypoint{
 async fetch(req){
  const url=new URL(req.url);
  if(url.origin!==new URL(this.env.ISSUER).origin)return fail("Incorrect host",400);
  try{
   const profile=deploymentEnvironment(this.env);
   if(url.pathname==="/environment"&&req.method==="GET")return Response.json(environmentView(this.env,"auth"),{headers:{"Cache-Control":"no-store"}});
   if(url.pathname==="/authorize"||url.pathname==="/callback"){
    if(!enabled(this.env))return fail("Operator configuration required",503);
    return url.pathname==="/authorize"?await authorize(req,this.env):await callback(req,this.env);
   }
   return await authServer.fetch(req,this.env,this.ctx);
  }catch(e){
   if(e instanceof AuthorizationError){if(e.redirectTo)return Response.redirect(e.redirectTo,302);return fail("Invalid authorization request",400);}
   return fail("Authorization failed",400);
  }
 }
 async validateToken(resource,token){
  if(resource!==this.env.MCP_SERVER_URL)return null;
  const result=await authServer.validateToken(resource,token,this.env);
  if(!result||!compatiblePrincipal(this.env,result.props))return null;
  return result;
 }
}
