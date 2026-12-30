import {OAuthResourceServer,insufficientScope} from "@cloudflare/workers-oauth-provider";
import {McpServer} from "@modelcontextprotocol/server";
import {createMcpHandler} from "agents/mcp/server";
import {env,DurableObject} from "cloudflare:workers";
import {z} from "zod";
import {newState,execute,operator,RoomError,ROOM_ID,PHASES} from "./core.mjs";

function json(body,status=200){return Response.json(body,{status,headers:{"Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});}
export class Room extends DurableObject{
 async execute(action,principal,args,now){
  return this.ctx.storage.transaction(async tx=>{
   const s=await tx.get("state")||newState();const result=execute(s,action,principal,args,now);
   await tx.put("state",s);return result;
  });
 }
 async operate(action,args,now){
  return this.ctx.storage.transaction(async tx=>{
   const s=await tx.get("state")||newState();const result=operator(s,action,args,now);
   await tx.put("state",s);return result;
  });
 }
}
const room=(e)=>e.ROOM.get(e.ROOM.idFromName(ROOM_ID));
function createServer(principal){
 const server=new McpServer({name:"tri-agent-synthetic-room",version:"0.2.0"});
 // Only the verified OAuth scope and server-issued grant are accepted.
 const scope=principal.scopes;
 const invoke=(name,args)=>async()=>{
  try{
   const result=await room(env).execute(name,principal,args,Date.now());
   return {content:[{type:"text",text:JSON.stringify(result)}]};
  }catch(e){
   // DO RPC may not preserve custom Error fields; no private error internals are sent.
   const expected=e instanceof RoomError?e.message:"Request denied or invalid state; ask operator to check the session.";
   return {isError:true,content:[{type:"text",text:expected}]};
  }
 };
 if(scope.includes("room:read")){
  server.registerTool("request_access",{description:"Request operator approval for this authenticated synthetic-room session.",inputSchema:{}},invoke("request_access",{}));
  server.registerTool("get_packet",{description:"Read only the current phase packet after operator approval.",inputSchema:{}},invoke("get_packet",{}));
 }
 if(scope.includes("room:submit")){
  server.registerTool("submit",{description:"Submit the authenticated seat's current-phase response. No real company/private data.",inputSchema:{roomId:z.literal(ROOM_ID),phase:z.enum(PHASES),text:z.string().min(1).max(6000)}},args=>invoke("submit",args)());
 }
 return server;
}
const protectedServer=new OAuthResourceServer({
 resourceMetadata:{resource:env.MCP_SERVER_URL,authorization_servers:[env.AUTH_SERVER_URL]},
 requiredScopes:["room:read","room:submit"],
 validateToken:e=>e.AUTH_SERVER.validateToken,
 handler:{fetch(req,e,ctx){
  if(!ctx.auth.scope.includes("room:read"))return insufficientScope(ctx.auth,["room:read"]);
  const principal={...ctx.props,scopes:[...ctx.auth.scope]};
  const handler=createMcpHandler(()=>createServer(principal),{corsOptions:false});
  return handler(req,e,ctx);
 }}
});
const secureEqual=(a,b)=>{if(typeof a!=="string"||typeof b!=="string"||a.length!==b.length||b.length<32)return false;let n=0;for(let i=0;i<a.length;i++)n|=a.charCodeAt(i)^b.charCodeAt(i);return n===0;};
async function operatorEndpoint(req,e){
 if(req.method!=="POST")return json({error:"Method not allowed"},405);
 const token=req.headers.get("Authorization")?.match(/^Bearer (.+)$/)?.[1];
 if(!secureEqual(token,e.OPERATOR_SECRET)||req.headers.get("Content-Type")!=="application/json")return json({error:"Denied"},403);
 if(req.headers.has("Origin"))return json({error:"Operator CLI only"},403);
 try{
   const raw=await req.text();if(raw.length>2048)return json({error:"Too large"},413);
   const d=JSON.parse(raw);
   return json(await room(e).operate(d.action,{grantId:d.grantId},Date.now()));
 }catch(e){return json({error:"Operator action rejected"},400);}
}
export default {fetch(req,e,ctx){
 const u=new URL(req.url);if(u.origin!==new URL(e.MCP_SERVER_URL).origin)return json({error:"Incorrect host"},400);
 if(u.pathname==="/operator")return operatorEndpoint(req,e);
 return protectedServer.fetch(req,e,ctx);
}};
