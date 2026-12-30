// Synthetic authorization isolation fixture for docs/ai-office-next-spec.md
// sections 4.2, 4.5 and 4.6. In-memory, default off, imported by no Worker.
// It issues no token or OAuth scope. It only decides whether a synthetic
// principal may attempt an operation; task state stays with the task model.
// Identity comes from a server-held context object, never from caller JSON.

const HOSTS=Object.freeze(["operator","dot"]),LEADS=Object.freeze(["grok","claude"]),ALL=Object.freeze([...HOSTS,...LEADS]);
export const EVENT_ROLES=Object.freeze({
 "task.created":HOSTS,"task.verified":HOSTS,"task.needs_work":HOSTS,"task.closed":HOSTS,"task.cancelled":HOSTS,
 "task.acknowledged":LEADS,"task.started":LEADS,"task.blocked":LEADS,"task.unblocked":LEADS,"task.reported":LEADS,
 "progress.posted":LEADS,"handoff.proposed":LEADS,
 "question.asked":ALL,"question.answered":ALL,"next_step.set":ALL,"event.corrected":ALL
});

const SAFE_ID=/^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SERVER_FIELDS=["actor","seq","version","committedAt"];
const PARTITION=["environment","officeId","roomId"];
const DESCRIPTOR=[...PARTITION,"grantRef","kind","seat"];
const GRANT=[...DESCRIPTOR,"expiresAt"];

export class OfficeAuthError extends Error{
 constructor(code,status){super(code);this.name="OfficeAuthError";this.code=code;this.status=status}
}
const fail=(code="E_FORBIDDEN",status=403)=>{throw new OfficeAuthError(code,status)};
const invalid=()=>fail("E_INVALID_REQUEST",400);

const id=v=>typeof v==="string"&&SAFE_ID.test(v);
// The type and length are checked before the pattern, so nothing is coerced.
const isGrantRef=v=>typeof v==="string"&&v.length<=128&&/^grant-syn-[A-Za-z0-9._-]+$/.test(v);
const requireGrantRef=v=>isGrantRef(v)||fail();
const count=(v,min)=>Number.isSafeInteger(v)&&v>=min;
const object=v=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const exact=(v,keys)=>object(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));

/** Copy plain data once, so getters, prototypes and hidden keys cannot change a decision. */
function plain(value,reject,depth=0){
 if(value===null||["string","boolean"].includes(typeof value)||Number.isFinite(value))return value;
 const array=Array.isArray(value);
 if(depth>12||typeof value!=="object"||!(array||[Object.prototype,null].includes(Object.getPrototypeOf(value))))reject();
 const keys=Reflect.ownKeys(value).filter(k=>!(array&&k==="length"));
 if(array&&keys.length!==value.length)reject();
 const copy=array?[]:{};
 for(const key of keys){
  const property=Object.getOwnPropertyDescriptor(value,key);
  if(typeof key!=="string"||key==="__proto__"||!property.enumerable||!Object.hasOwn(property,"value"))reject();
  copy[key]=plain(property.value,reject,depth+1);
 }
 return copy;
}
const serverField=v=>v!==null&&typeof v==="object"&&Object.entries(v).some(([k,x])=>SERVER_FIELDS.includes(k)||serverField(x));

/** Test setup only. Grants cannot be replaced, so revocation and expiry are never undone. */
export function createSyntheticGrantRegistry(){
 const grants=new Map();
 return Object.freeze({
  add(input){
   const g=plain(input,()=>{throw new TypeError("Invalid synthetic grant")});
   if(!exact(g,GRANT)||!["test","production"].includes(g.environment)||!id(g.officeId)||!id(g.roomId)
    ||!isGrantRef(g.grantRef)||grants.has(g.grantRef)
    ||!(g.kind==="operator"?g.seat===null:g.kind==="agent"&&["dot",...LEADS].includes(g.seat))
    ||!Number.isFinite(g.expiresAt))throw new TypeError("Invalid synthetic grant");
   grants.set(g.grantRef,{...g,revoked:false});
   return Object.freeze(Object.fromEntries(DESCRIPTOR.map(k=>[k,g[k]])));
  },
  revoke(grantRef){const g=grants.get(grantRef);if(g)g.revoked=true},
  get(grantRef){requireGrantRef(grantRef);const g=grants.get(grantRef);return g&&{...g}}
 });
}

/**
 * The trusted synthetic source of identity: stands in for a server that has already
 * authenticated a session. Only the exact object returned by bind() resolves.
 */
export function createSyntheticContextSource(){
 const bound=new WeakMap();
 return Object.freeze({
  bind(grantRef){
   requireGrantRef(grantRef);
   const context=Object.freeze(Object.create(null));
   bound.set(context,grantRef);
   return context;
  },
  resolve(context){return bound.get(context)}
 });
}

// Request shapes match the S1 model methods. The last three are operator decisions.
const REQUESTS={
 write:{schema:v=>v==="ai-office.write.v1",synthetic:v=>v===true,taskId:id,attempt:v=>count(v,1),eventId:id,
  expectedVersion:v=>count(v,0),type:v=>typeof v==="string"&&Object.hasOwn(EVENT_ROLES,v),payload:object},
 readTask:{taskId:id},
 readEvent:{taskId:id,attempt:v=>count(v,1),eventId:id},
 readInbox:{cursor:v=>v===null||typeof v==="string",limit:v=>count(v,1)},
 ackInbox:{ackCursor:v=>typeof v==="string"},
 approveScope:{subjectRef:id},
 decidePurchase:{subjectRef:id},
 revokeGrant:{grantRef:requireGrantRef}
};
const OPERATOR_ONLY=["approveScope","decidePurchase","revokeGrant"];

export function createOfficeAuthFixture({environment,officeId,roomId,registry,contexts,now,enabled=false}={}){
 if(!["test","production"].includes(environment)||!id(officeId)||!id(roomId)||typeof registry?.get!=="function"||typeof contexts?.resolve!=="function"||typeof now!=="function")
  throw new TypeError("Explicit environment, office, room, registry, contexts and clock required");
 const here={environment,officeId,roomId},cursors=new Map();

 /** The context names a grant; the registry decides what that grant may be. */
 function authenticate(context){
  if(enabled!==true)fail("E_FEATURE_DISABLED",403);
  const ref=contexts.resolve(context);
  requireGrantRef(ref);
  const grant=registry.get(ref),time=now();
  if(!grant||grant.grantRef!==ref||grant.revoked!==false||!Number.isFinite(time)||!(time<grant.expiresAt)
   ||PARTITION.some(k=>grant[k]!==here[k]))fail();
  const {kind,seat,grantRef}=grant;
  return {actor:Object.freeze({kind,seat,grantRef}),recipient:kind==="operator"?"operator":seat};
 }
 // A cursor is a position bound to one recipient, checked only after the grant.
 function checkCursor(cursor,kind,recipient){
  const found=cursors.get(cursor);
  if(found?.kind!==kind||found.recipient!==recipient)fail("E_CURSOR_REJECTED",403);
 }
 /** Every check except cursor ownership, which belongs to whoever issued the cursor. */
 function admit(context,operation,input){
  const identity=authenticate(context),me=identity.recipient;
  if(typeof operation!=="string"||!Object.hasOwn(REQUESTS,operation))invalid();
  if(OPERATOR_ONLY.includes(operation)&&me!=="operator")fail();
  const request=plain(input,invalid),shape=REQUESTS[operation];
  if(serverField(request)||!exact(request,Object.keys(shape))||Object.entries(shape).some(([k,check])=>!check(request[k])))invalid();
  if(operation==="write"&&!EVENT_ROLES[request.type].includes(me))fail();
  return Object.freeze({...identity,request});
 }
 function authorize(context,operation,input){
  const {actor,recipient,request}=admit(context,operation,input);
  if(operation==="readInbox"&&request.cursor!==null)checkCursor(request.cursor,"page",recipient);
  if(operation==="ackInbox")checkCursor(request.ackCursor,"ack",recipient);
  return Object.freeze({actor,recipient});
 }
 /** Stands in for the server issuing an opaque cursor to the caller's own inbox. */
 function issueCursor(context,kind){
  const {recipient}=authenticate(context);
  if(!["ack","page"].includes(kind))invalid();
  const cursor=kind+"_"+crypto.randomUUID();
  cursors.set(cursor,{kind,recipient});
  return cursor;
 }
 return Object.freeze({admit,authorize,issueCursor});
}
