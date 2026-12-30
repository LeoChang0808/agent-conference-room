// Private, single-operator notebook. Never imported by MCP packet execution.
import {RoomError,PHASES,SEATS} from './core.mjs';
const guard=(c,m,s=400)=>{if(!c)throw new RoomError(m,s)};
const OWNER_NAMESPACE='owner-v1'; // fixed by the deployment, not request data
const MAX_BYTES=80000, MAX_NOTES=100, MAX_OPS=120;
const idOK=x=>typeof x==='string'&&/^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.test(x);
const timestamp=x=>typeof x==='string'&&x.length<=40&&/^\d{4}-\d\d-\d\dT/.test(x)&&/(?:Z|[+-]\d\d:\d\d)$/.test(x)&&Number.isFinite(Date.parse(x));
const text=(x,limit)=>{guard(typeof x==='string'&&x.trim()&&x.length<=limit,'Invalid human text');guard(!/(?:\bBearer\s+[A-Za-z0-9._-]{16,}|\b(?:sk-|xai-|gh[pousr]_)[A-Za-z0-9_-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i.test(x),'No credentials in synthetic notebook',403);return x.trim()};
const digest=async x=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(x))))).map(v=>v.toString(16).padStart(2,'0')).join('');
const blank=()=>({revision:0,synthesis:null,notes:[],ops:{}});
export const humanKey=id=>`human:${OWNER_NAMESPACE}:${id}`;
const view=(s,id)=>({roomId:id,revision:s.revision,synthesis:s.synthesis,notes:s.notes,ownerMode:'single_operator'});
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const stableNote=n=>({id:n.id,kind:n.kind,text:n.text,at:n.at});
const stableSynthesis=n=>n?{text:n.text,at:n.at}:null;
function validateMigration(record){
 guard(record&&typeof record==='object'&&!Array.isArray(record)&&Object.keys(record).length===2&&Object.hasOwn(record,'synthesis')&&Array.isArray(record.notes)&&record.notes.length<=MAX_NOTES,'Invalid backup');
 const s=record.synthesis;let synthesis=null;if(s!==null){guard(s&&Object.keys(s).length===2&&timestamp(s.at),'Invalid synthesis');synthesis={text:text(s.text,12000),at:s.at}}
 const seen=new Set(),notes=[];for(const n of record.notes){guard(n&&Object.keys(n).length===4&&idOK(n.id)&&!seen.has(n.id)&&['question','decision'].includes(n.kind)&&timestamp(n.at),'Invalid note');seen.add(n.id);notes.push({id:n.id,kind:n.kind,text:text(n.text,6000),at:n.at})}
 return {synthesis,notes};
}
export async function humanOperate(tx,room,action,args,now=Date.now()){
 guard(['human_get','human_write','human_migrate'].includes(action),'Unknown human action');
 guard(args.roomId===room.id&&['awaiting_human','closed'].includes(room.phase)&&PHASES.every(p=>SEATS.every(seat=>!!room.rounds[p][seat])),'Only completed room notebooks',409);
 const key=humanKey(room.id),stored=await tx.get(key)||blank();
 if(action==='human_get')return view(stored,room.id);
 guard(args.confirm===true&&args.synthetic===true,'Explicit synthetic upload consent required',403);
 guard(Number.isInteger(args.expectedRevision)&&args.expectedRevision>=0,'Invalid revision');
 const next=structuredClone(stored);
 if(action==='human_write'){
  guard(idOK(args.opId)&&['synthesis','question','decision'].includes(args.kind),'Invalid human operation');
  const body=text(args.text,args.kind==='synthesis'?12000:6000),hash=await digest([args.kind,body]);
  if(stored.ops[args.opId]){guard(stored.ops[args.opId]===hash,'Conflicting operation ID',409);return {...view(stored,room.id),acceptedOpId:args.opId}}
  guard(stored.revision===args.expectedRevision,'Notebook revision conflict',409);
  guard(Object.keys(stored.ops).length<MAX_OPS,'Notebook write limit reached',409);
  const at=new Date(now).toISOString();
  if(args.kind==='synthesis'){if(stored.synthesis)(next.synthesisHistory??=[]).push(stored.synthesis);next.synthesis={text:body,at}}
  else {guard(!next.notes.some(n=>n.id===args.opId),'Note ID conflict',409);guard(next.notes.length<MAX_NOTES,'Note limit reached');next.notes.push({id:args.opId,kind:args.kind,text:body,at});}
  next.ops[args.opId]=hash;
 }else{
  const backup=validateMigration(args.record);
  let changed=false;
  if(backup.synthesis){guard(!stored.synthesis||same(stableSynthesis(stored.synthesis),backup.synthesis),'Different cloud synthesis; resolve conflict manually',409);if(!stored.synthesis){next.synthesis=backup.synthesis;changed=true}}
  for(const n of backup.notes){const exists=next.notes.find(x=>x.id===n.id);guard(!exists||same(stableNote(exists),n),'Conflicting note ID',409);if(!exists){guard(next.notes.length<MAX_NOTES,'Note limit reached');next.notes.push(n);changed=true;}}
  if(!changed)return view(stored,room.id); // exact duplicate import never writes
  guard(stored.revision===args.expectedRevision,'Notebook revision conflict',409);
 }
 next.revision++;
 guard(new TextEncoder().encode(JSON.stringify(next)).length<=MAX_BYTES,'Notebook storage limit reached',409);
 await tx.put(key,next);return action==='human_write'?{...view(next,room.id),acceptedOpId:args.opId}:view(next,room.id);
}
