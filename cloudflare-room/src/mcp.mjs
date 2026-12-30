import {OAuthResourceServer,insufficientScope} from "@cloudflare/workers-oauth-provider";
import {McpServer} from "@modelcontextprotocol/server";
import {createMcpHandler} from "agents/mcp/server";
import {env,DurableObject} from "cloudflare:workers";
import {z} from "zod";
import {humanOperate} from "./human.mjs";
import {deploymentEnvironment,environmentView,compatiblePrincipal} from "./environment.mjs";
import {newState,createRoom,catalogEntry,validRoom,execute,operator,RoomError,ROOM_ID,PHASES} from "./core.mjs";

function json(body,status=200){return Response.json(body,{status,headers:{"Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});}
export class Room extends DurableObject{
 async state(tx,id){
  if(!validRoom(id))throw new RoomError("Invalid room",400);
  const key=id===ROOM_ID?"state":"room:"+id;
  const s=await tx.get(key)||(id===ROOM_ID?newState():null);
  if(!s)throw new RoomError("Unknown room",404);
  return {key,s};
 }
 async execute(action,principal,args,now){
  return this.ctx.storage.transaction(async tx=>{
   const {s,key}=await this.state(tx,args.roomId??ROOM_ID),result=execute(s,action,principal,args,now);
   await tx.put(key,s);return result;
  });
 }
 async operate(action,args,now){
  return this.ctx.storage.transaction(async tx=>{
   const ids=await tx.get("room-index-v2")||[];
   if(action==="list_rooms"){
    const rooms=[];for(const id of [ROOM_ID,...ids]){const {s}=await this.state(tx,id);rooms.push(catalogEntry(s));}
    return {rooms};
   }
   if(action==="create_room"){
    if(ids.length>=24)throw new RoomError("Test room limit reached",409);
    const s=createRoom(args,now);await tx.put("room:"+s.id,s);await tx.put("room-index-v2",[...ids,s.id]);return catalogEntry(s);
   }
   if(["human_get","human_write","human_migrate"].includes(action)){
    const {s}=await this.state(tx,args.roomId);return humanOperate(tx,s,action,args,now);
   }
   const {s,key}=await this.state(tx,args.roomId??ROOM_ID),result=operator(s,action,args,now);
   if(!["status","export"].includes(action))await tx.put(key,s);
   return result;
  });
 }
}
const room=(e)=>e.ROOM.get(e.ROOM.idFromName(ROOM_ID));
function createServer(principal){
 const server=new McpServer({name:"tri-agent-synthetic-room",version:"0.3.0"});
 const roomId=z.string().refine(validRoom);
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
  server.registerTool("request_access",{description:"Request separate operator approval for an explicit synthetic room. Omit roomId for legacy synthetic-v1 only.",inputSchema:{roomId:roomId.optional()}},args=>invoke("request_access",args)());
  server.registerTool("get_packet",{description:"Read only the explicitly requested, operator-approved room and current phase. Omit roomId for legacy synthetic-v1 only.",inputSchema:{roomId:roomId.optional()}},args=>invoke("get_packet",args)());
 }
 if(scope.includes("room:submit")){
  server.registerTool("submit",{description:"Submit the authenticated seat's current-phase response. No real company/private data.",inputSchema:{roomId:roomId,phase:z.enum(PHASES),text:z.string().min(1).max(6000)}},args=>invoke("submit",args)());
 }
 return server;
}
const protectedServer=new OAuthResourceServer({
 resourceMetadata:{resource:env.MCP_SERVER_URL,authorization_servers:[env.AUTH_SERVER_URL]},
 requiredScopes:["room:read","room:submit"],
 validateToken:e=>e.AUTH_SERVER.validateToken,
 handler:{fetch(req,e,ctx){
  if(!ctx.auth.scope.includes("room:read"))return insufficientScope(ctx.auth,["room:read"]);
  if(!compatiblePrincipal(e,ctx.props))return json({error:"Environment mismatch"},403);
  const principal={...ctx.props,scopes:[...ctx.auth.scope]};
  const handler=createMcpHandler(()=>createServer(principal),{corsOptions:false});
  return handler(req,e,ctx);
 }}
});
const secureEqual=(a,b)=>{if(typeof a!=="string"||typeof b!=="string"||a.length!==b.length||b.length<32)return false;let n=0;for(let i=0;i<a.length;i++)n|=a.charCodeAt(i)^b.charCodeAt(i);return n===0;};
async function operatorEndpoint(req,e){
 if(req.method!=="POST")return json({error:"Method not allowed"},405);
 const profile=deploymentEnvironment(e),requested=req.headers.get("X-Tri-Room-Environment");
 if((profile==="production"&&requested!==profile)||(requested&&requested!==profile))return json({error:"Environment mismatch"},403);
 const token=req.headers.get("Authorization")?.match(/^Bearer (.+)$/)?.[1];
 if(!secureEqual(token,profile==="production"?e.PROD_OPERATOR_SECRET:e.OPERATOR_SECRET)||req.headers.get("Content-Type")!=="application/json")return json({error:"Denied"},403);
 if(req.headers.has("Origin"))return json({error:"Operator CLI only"},403);
 try{
   const raw=await req.text();if(raw.length>85000)return json({error:"Too large"},413);
   const d=JSON.parse(raw);
   const fields={status:["roomId"],export:["roomId"],open:["roomId","confirm"],close:["roomId"],approve:["roomId","grantId","confirm"],revoke:["roomId","grantId","confirm"],list_rooms:[],create_room:["title","context","tasks","confirm","synthetic"],human_get:["roomId"],human_write:["roomId","kind","text","opId","expectedRevision","confirm","synthetic"],human_migrate:["roomId","record","expectedRevision","confirm","synthetic"]};
   if(!d||typeof d!=="object"||!Object.hasOwn(fields,d.action)||Object.keys(d).some(k=>k!=="action"&&!fields[d.action].includes(k)))return json({error:"Invalid operator fields"},400);
   if(d.action!=="human_migrate"&&raw.length>30000)return json({error:"Too large"},413);
   const {action,...args}=d;const result=await room(e).operate(action,args,Date.now());return json(profile==="production"?{...result,environment:profile}:result);
 }catch(e){return json({error:"Operator action rejected"},400);}
}
export default {fetch(req,e,ctx){
 const u=new URL(req.url);if(u.origin!==new URL(e.MCP_SERVER_URL).origin)return json({error:"Incorrect host"},400);
 try{deploymentEnvironment(e)}catch{return json({error:"Invalid environment"},503)}
 if(u.pathname==="/environment"&&req.method==="GET")return json(environmentView(e,"resource"));
 if(u.pathname==="/operator")return operatorEndpoint(req,e);
 return protectedServer.fetch(req,e,ctx);
}};
