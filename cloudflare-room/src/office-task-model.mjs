// S1 contract prototype for docs/ai-office-next-spec.md sections 4 and 10.
// Synthetic and local only: nothing here is imported by a Worker, and this file
// has no imports, network access, real credentials, scopes or notifications.

// Exported lists are frozen: the role, state and limit checks below read them.
export const LEADS=Object.freeze(["grok","claude"]);
export const AGENTS=Object.freeze(["dot",...LEADS]);
export const TERMINAL=Object.freeze(["closed","cancelled"]);
export const LIMIT_NAMES=Object.freeze(["maxIdLength","maxTextLength","maxListItems","maxRequestLength","maxPageSize","maxAuditEntries"]);
const ENVIRONMENTS=["test","production"]; // Partition labels only.
const MAX_DEPTH=12; // Structural recursion guard; every contract below is shallower.
const CREDENTIAL=/(?:\bBearer\s+[A-Za-z0-9._-]{16,}|\b(?:sk-|xai-|gh[pousr]_)[A-Za-z0-9_-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i;

export class OfficeTaskError extends Error{
 constructor(code,status,details={}){super(code);this.name="OfficeTaskError";this.code=code;this.status=status;Object.assign(this,details)}
}
const fail=(code,status,details)=>{throw new OfficeTaskError(code,status,details)};
const need=(condition,code="E_INVALID_REQUEST",status=400,details)=>{if(!condition)fail(code,status,details)};
const isObject=value=>value!==null&&typeof value==="object"&&!Array.isArray(value);
const integer=(value,min)=>Number.isSafeInteger(value)&&value>=min;

// from:null means no state change; messages are allowed in any non-terminal state.
const RULES={
 "task.created":{by:"host",from:[],to:"assigned",requires:"acknowledgement"},
 "task.acknowledged":{by:"assignee",from:["assigned","needs_work"],to:"acknowledged"},
 "task.started":{by:"assignee",from:["acknowledged"],to:"in_progress"},
 "task.blocked":{by:"assignee",from:["in_progress"],to:"blocked",requires:"attention"},
 "task.unblocked":{by:"assignee",from:["blocked"],to:"in_progress"},
 "task.reported":{by:"assignee",from:["in_progress"],to:"reported",requires:"verification"},
 "task.verified":{by:"host",from:["reported"],to:"verified"},
 "task.needs_work":{by:"host",from:["reported"],to:"needs_work",requires:"acknowledgement"},
 "task.closed":{by:"host",from:["verified"],to:"closed"},
 "task.cancelled":{by:"host",from:["assigned","acknowledged","in_progress","blocked","reported","verified","needs_work"],to:"cancelled",requires:"attention"},
 "question.asked":{by:"participant",from:null,requires:"answer"},
 "question.answered":{by:"participant",from:null},
 "progress.posted":{by:"assignee",from:null},
 "handoff.proposed":{by:"assignee",from:null,requires:"attention"},
 "next_step.set":{by:"participant",from:null,requires:"attention"},
 "event.corrected":{by:"participant",from:null}
};
export const EVENT_TYPES=Object.freeze(Object.keys(RULES));
// Opt-in, room-v2 Test only: a manual handoff that Dot or the operator saw in the agent's own app.
// Written by a host only, the observed lead is payload data and never the actor. Neither type moves
// the task or queues a recipient, so an observed report cannot close, verify or notify anything.
const OBSERVED_RULES={
 "handoff.observed":{by:"host",from:null},
 "handoff.accepted":{by:"host",from:null}
};
export const OBSERVED_HANDOFF_TYPES=Object.freeze(Object.keys(OBSERVED_RULES));
const RECEIPT_ID=/^rcpt-[A-Za-z0-9][A-Za-z0-9._-]*$/,SHA256=/^[0-9a-f]{64}$/;
// handoff.accepted uses "acc-" + receiptId as its event ID, so a receipt leaves room for it.
const ACCEPTANCE_PREFIX="acc-";
// With observed handoffs on, new ordinary events may not take these event IDs. Records already
// stored under them keep their exact replay; only the host learns that its receipt ID is taken.
const RESERVED_EVENT_ID=/^(?:acc-)?rcpt-/;
// Internal N7 creation owns this namespace only for NEW strict-mode task creation;
// historical ordinary v1 IDs and exact replays are never rewritten.
const MEETING_REQUEST=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MEETING_TASK_ID=/^tr-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-[1-3]$/;
const MEETING_CREATED_EVENT="tr-created";
export const MEETING_EXECUTION_LIMIT=3;
const meetingTaskId=(requestId,ordinal)=>"tr-"+requestId+"-"+ordinal;
// The single server-generated creation envelope, shared by meeting admission and
// actual task creation. Length is the existing JSON.stringify(...).length
// (UTF-16 code units, including JSON escaping), not a new UTF-8 byte limit.
export const serializedTaskRequestLength=request=>JSON.stringify(request).length;
export function meetingTaskWriteRequest({requestId,ordinal,decisionVersion,workstream}){
 const payload={title:workstream.title,assignee:workstream.owner,acceptance:workstream.acceptance,dependsOn:[],
  meeting:{requestId,workstreamId:workstream.id,ordinal,decisionVersion,
   verifier:workstream.verifier,...(workstream.delegate===undefined?{}:{delegate:workstream.delegate})}};
 return {schema:"ai-office.write.v1",synthetic:true,taskId:meetingTaskId(requestId,ordinal),
  attempt:1,eventId:MEETING_CREATED_EVENT,expectedVersion:0,type:"task.created",payload};
}
const linkedTask=task=>task?.schema==="ai-office.task.v2";

/** Copy plain JSON data only, so accessors, prototypes and exotic values never enter the model. */
function plain(value,depth=0){
 need(depth<=MAX_DEPTH);
 if(value===null||typeof value==="string"||typeof value==="boolean")return value;
 if(typeof value==="number"){need(Number.isFinite(value));return value}
 need(typeof value==="object");
 if(Array.isArray(value))return Array.from(value,item=>plain(item,depth+1));
 need([Object.prototype,null].includes(Object.getPrototypeOf(value)));
 const copy={};
 for(const key of Reflect.ownKeys(value)){
  const property=Object.getOwnPropertyDescriptor(value,key);
  need(typeof key==="string"&&key!=="__proto__"&&property.enumerable&&Object.hasOwn(property,"value"));
  copy[key]=plain(property.value,depth+1);
 }
 return copy;
}
function canonical(value){
 if(Array.isArray(value))return "["+value.map(canonical).join(",")+"]";
 if(isObject(value))return "{"+Object.keys(value).sort().map(key=>JSON.stringify(key)+":"+canonical(value[key])).join(",")+"}";
 return JSON.stringify(value);
}
async function digest(value){
 const bytes=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(canonical(value))));
 return Array.from(bytes,byte=>byte.toString(16).padStart(2,"0")).join("");
}

/** Explicit in-memory stand-in for one serialized Durable Object. Not durable storage. */
export function createMemoryTransactionFixture({beforePut}={}){
 let committed=new Map(),tail=Promise.resolve();
 return {
  transaction(work){
   const run=tail.then(async()=>{
    const staged=new Map();
    const result=await work({
     async get(key){return structuredClone(staged.has(key)?staged.get(key):committed.get(key))},
     async put(key,value){beforePut?.(key);staged.set(key,structuredClone(value))}
    });
    // One synchronous swap: a throw above leaves every committed key untouched.
    committed=new Map([...committed,...staged]);
    return structuredClone(result);
   });
   tail=run.then(()=>{},()=>{});
   return run;
  },
  snapshot(){return structuredClone(Object.fromEntries(committed))}
 };
}

const prefixOf=(environment,officeId)=>`office:v1:${environment}:${officeId}:`;
const SAFE_ID=/^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// Only the opt-in room-v2 contract uses these. Its partition is chosen by the server.
const ROOM_OFFICE_ID=/^office-syn-[A-Za-z0-9._-]+$/,ROOM_ID=/^room-syn-[A-Za-z0-9._-]+$/,ROOM_GRANT_REF=/^grant-syn-[A-Za-z0-9._-]+$/;
// room-v2 partitions and grant names per namespace. "test-seat" is the real-seat Test class: its grants
// come only from the seat operator (office-room-seat-authority.mjs), never from a synthetic fixture.
const NAMESPACES=Object.freeze({
 synthetic:Object.freeze({office:ROOM_OFFICE_ID,room:ROOM_ID,grant:ROOM_GRANT_REF}),
 "test-seat":Object.freeze({office:/^office-test-[A-Za-z0-9][A-Za-z0-9._-]*$/,room:/^room-test-[A-Za-z0-9][A-Za-z0-9._-]*$/,grant:/^grant-seat-[A-Za-z0-9][A-Za-z0-9._-]*$/})
});
const synthetic=(pattern,value)=>typeof value==="string"&&value.length<=128&&pattern.test(value);
const CURSOR=/^(?:ack|page)_[0-9a-f-]{36}$/,ROOM_CURSOR=/^(?:ack|page)_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const recipientOf=principal=>principal.kind==="operator"?"operator":principal.seat;
const isHost=principal=>["operator","dot"].includes(recipientOf(principal));

/** Test setup only. This records synthetic data; it does not issue a token or a real grant. */
export async function putSyntheticGrant(store,grant){
 const {environment,officeId,grantRef,kind,seat,expiresAt,revoked=false}=grant;
 if(!ENVIRONMENTS.includes(environment)||!SAFE_ID.test(officeId)||!/^grant-syn-[A-Za-z0-9._-]+$/.test(grantRef)
  ||!(kind==="operator"?seat===null:kind==="agent"&&AGENTS.includes(seat))||!Number.isFinite(expiresAt)||typeof revoked!=="boolean")
  throw new TypeError("Synthetic grant requires explicit, valid fields");
 await store.transaction(tx=>tx.put(prefixOf(environment,officeId)+"grant:"+grantRef,{kind,seat,expiresAt,revoked}));
 return {environment,officeId,grantRef,kind,seat};
}

function payloadValidators(limits){
 const text=value=>need(typeof value==="string"&&value.trim()&&value.length<=limits.maxTextLength);
 const id=value=>need(typeof value==="string"&&value.length<=limits.maxIdLength&&SAFE_ID.test(value));
 const oneOf=(...values)=>value=>need(values.includes(value));
 const list=(check,min=0)=>value=>{need(Array.isArray(value)&&value.length>=min&&value.length<=limits.maxListItems);value.forEach(check)};
 const shape=(required,optional={})=>value=>{
  need(isObject(value)&&Object.keys(required).every(key=>Object.hasOwn(value,key)));
  for(const key of Object.keys(value)){
   const check=Object.hasOwn(required,key)?required[key]:Object.hasOwn(optional,key)?optional[key]:null;
   need(check);check(value[key]);
  }
 };
 const unique=(check,key)=>value=>{check(value);need(new Set(value.map(item=>item[key])).size===value.length)};
 const label={subAgentLabel:text},note={note:text};
 const checks=unique(list(shape({criterionId:id,result:oneOf("pass","fail","unknown"),method:text},note),1),"criterionId");
 const sha256=value=>need(typeof value==="string"&&SHA256.test(value));
 const ref=shape({attempt:value=>need(integer(value,1)),eventId:id});
 const acceptance=unique(list(shape({id,check:text,evidence:text}),1),"id");
 const linkedCreation=shape({title:text,assignee:oneOf(...AGENTS),acceptance,dependsOn:value=>need(Array.isArray(value)&&value.length===0),
  meeting:shape({requestId:value=>need(typeof value==="string"&&MEETING_REQUEST.test(value)),
   workstreamId:id,ordinal:value=>need(integer(value,1)&&value<=MEETING_EXECUTION_LIMIT),decisionVersion:value=>need(integer(value,1)),
   verifier:oneOf(...AGENTS)},{delegate:oneOf("codex")})});
 return {id,linkedCreation,types:{
  "task.created":shape({title:text,assignee:value=>need(LEADS.includes(value),"E_INVALID_ASSIGNEE"),
   acceptance:unique(list(shape({id,check:text,evidence:text}),1),"id"),
   dependsOn:unique(list(shape({taskId:id,needs:text})),"taskId")},{supersedes:id}),
  "task.acknowledged":shape({},{...note,...label}),
  "task.started":shape({},{...note,...label}),
  "task.blocked":shape({reason:text,needs:text},label),
  "task.unblocked":shape({},{...note,...label}),
  "task.reported":shape({checklist:unique(list(shape({criterionId:id,selfReported:oneOf("pass","fail","unknown"),inlineEvidence:text}),1),"criterionId"),limitations:list(text)},label),
  "task.verified":shape({schema:oneOf("ai-office.verification.v1"),synthetic:oneOf(true),reportEventId:id,checks}),
  "task.needs_work":shape({reason:text,reportEventId:id},{checks}),
  "task.closed":shape({},note),
  "task.cancelled":shape({reason:text}),
  "question.asked":shape({to:oneOf("operator",...AGENTS),text,blocking:oneOf(true,false)},label),
  "question.answered":shape({question:shape({attempt:value=>need(integer(value,1)),eventId:id}),text},label),
  "progress.posted":shape({done:text,current:text,nextCheckpoint:text},label),
  "handoff.proposed":shape({done:text,remaining:text,output:text,risks:text,suggestedAssignee:oneOf(...LEADS)},label),
  "next_step.set":shape({action:text,owner:oneOf("operator",...AGENTS),trigger:text},label),
  "event.corrected":shape({corrects:shape({attempt:value=>need(integer(value,1)),eventId:id}),text},label),
  // The provenance literals are fixed: an observation is never an authenticated seat.
  "handoff.observed":shape({schema:oneOf("ai-office.observed-handoff.v1"),receiptId:value=>{id(value);need(RECEIPT_ID.test(value)&&value.length<=limits.maxIdLength-ACCEPTANCE_PREFIX.length)},
   provenance:shape({method:oneOf("operator_observed"),channel:oneOf("agent_app"),authenticated:oneOf(false),observer:oneOf("operator","dot")}),
   reportedBy:oneOf(...LEADS),role:oneOf("delivery","review"),reportedStatus:oneOf("completed","pass","fail","blocked"),
   reportedAt:text,artifact:shape({sha256,description:text}),summary:text,limitations:list(text)}),
  "handoff.accepted":shape({schema:oneOf("ai-office.observed-acceptance.v1"),observation:ref,artifactSha256:sha256,
   decision:oneOf("accepted","rejected"),checks},note)
 }};
}

/**
 * All policy values are explicit. Missing limits are an error, never an approved default.
 * rateGate is null or (principal)=>boolean; staleAfterMs is null while undecided.
 * contract "v1" (default) writes office:v1 keys. "room-v2" names logical records only, for a store that
 * is already bound to one server-chosen test room; it never reads or writes a v1 key.
 * observedHandoffs (room-v2 only, default false) adds the two host-only observed handoff types.
 */
export function createOfficeTaskModel({environment,officeId,store,now,limits,rateGate,staleAfterMs,contract="v1",roomId,enabled=false,observedHandoffs=false,namespace="synthetic",meetingTasks=false,meetingDecisionReader,meetingOnlyCreation=false}){
 if(!ENVIRONMENTS.includes(environment)||typeof officeId!=="string"||!SAFE_ID.test(officeId)||typeof now!=="function"||typeof store?.transaction!=="function")throw new TypeError("Explicit environment, office, clock and store required");
 if(!isObject(limits)||LIMIT_NAMES.some(name=>!integer(limits[name],1)))throw new TypeError("Undecided limit: provide every limit explicitly");
 if(rateGate!==null&&typeof rateGate!=="function")throw new TypeError("Undecided rate gate: provide a function or null");
 if(staleAfterMs!==null&&!integer(staleAfterMs,1))throw new TypeError("Undecided stale period: provide a number or null");
 const scoped=contract==="room-v2";
 if(!scoped&&(contract!=="v1"||roomId!==undefined))throw new TypeError("A room needs the explicit room-v2 contract");
 if(namespace!=="synthetic"&&!(scoped&&Object.hasOwn(NAMESPACES,namespace)))throw new TypeError("A room namespace needs the explicit room-v2 contract");
 const space=NAMESPACES[namespace];
 if(scoped&&!(environment==="test"&&synthetic(space.office,officeId)&&synthetic(space.room,roomId)))throw new TypeError("room-v2 requires an explicit test office and room of its namespace");
 if(observedHandoffs!==false&&!(observedHandoffs===true&&scoped))throw new TypeError("Observed handoffs need the explicit room-v2 test contract");
 if(typeof meetingTasks!=="boolean"||typeof meetingOnlyCreation!=="boolean"||meetingOnlyCreation&&!meetingTasks||
   (meetingTasks&&!(scoped&&namespace==="test-seat"&&environment==="test"))||
   (meetingDecisionReader!==undefined&&!(meetingTasks&&typeof meetingDecisionReader==="function")))
  throw new TypeError("Meeting tasks require explicit real-seat Test storage and an internal decision reader");
 const rules=observedHandoffs?Object.freeze({...RULES,...OBSERVED_RULES}):RULES;
 limits=Object.freeze({...limits});
 const root=scoped?"":prefixOf(environment,officeId),validators=payloadValidators(limits);
 const keyOf=ref=>`${root}idem:${ref.taskId}:${ref.attempt}:${ref.eventId}`;
 const mint=kind=>kind+"_"+crypto.randomUUID();

 async function authorize(tx,principal){
  const fields=["environment","officeId",...(scoped?["roomId"]:[]),"grantRef","kind","seat"];
  if(!isObject(principal)||Object.keys(principal).length!==fields.length||fields.some(key=>!Object.hasOwn(principal,key))
   ||principal.environment!==environment||principal.officeId!==officeId||typeof principal.grantRef!=="string")return false;
  // A grant name the room store cannot hold is refused here, not reported as a storage fault.
  if(scoped&&(principal.roomId!==roomId||!synthetic(space.grant,principal.grantRef)))return false;
  const grant=await tx.get(root+"grant:"+principal.grantRef);
  return !!grant&&!grant.revoked&&now()<grant.expiresAt&&grant.kind===principal.kind&&grant.seat===principal.seat;
 }
 async function count(tx,name){const key=root+"audit-count:"+name;await tx.put(key,(await tx.get(key)??0)+1)}
 async function audit(tx,principal,key,code,contentHash){
  const last=await tx.get(root+"audit-seq")??0;
  if(last>=limits.maxAuditEntries)return count(tx,"overflow");
  await tx.put(root+"audit-seq",last+1);
  await tx.put(root+"audit:"+(last+1),{auditSeq:last+1,at:new Date(now()).toISOString(),principal:{kind:principal.kind,seat:principal.seat,grantRef:principal.grantRef},key,code,contentHash});
 }
 /** Shared boundary: domain rejections commit only audit data; storage faults commit nothing. */
 async function perform(principal,input,work){
  if(enabled!==true)fail("E_FEATURE_DISABLED",403);
  let request,malformed=null,contentHash=null;
  try{
   principal=plain(principal);
  }catch(error){if(!(error instanceof OfficeTaskError))throw error;principal=null}
  try{
   request=plain(input);
   need(serializedTaskRequestLength(request)<=limits.maxRequestLength,"E_REQUEST_TOO_LARGE",413);
   contentHash=await digest(isObject(request)&&Object.hasOwn(request,"type")
    ?{principal:{kind:principal?.kind,seat:principal?.seat},type:request.type,payload:request.payload??null}:request);
  }catch(error){if(!(error instanceof OfficeTaskError))throw error;malformed=error}
  const outcome=await store.transaction(async tx=>{
   if(!await authorize(tx,principal)){await count(tx,"unauthenticated");return {rejected:{code:"E_FORBIDDEN",status:403}}}
   let eventKey=null;
   try{
    if(rateGate&&rateGate(structuredClone(principal))!==true)fail("E_RATE_LIMITED",429);
    if(malformed)throw malformed;
    return {result:await work(tx,principal,request,contentHash,key=>{eventKey=key})};
   }catch(error){
    if(!(error instanceof OfficeTaskError))throw error;
    await audit(tx,principal,eventKey,error.code,contentHash);
    const {code,status,currentVersion}=error;
    return {rejected:{code,status,...(currentVersion===undefined?{}:{currentVersion})}};
   }
  });
  if(outcome.rejected){const {code,status,...details}=outcome.rejected;fail(code,status,details)}
  return outcome.result;
 }

 function validateWrite(request){
  const fields=["schema","synthetic","taskId","attempt","eventId","expectedVersion","type","payload"];
  need(isObject(request)&&Object.keys(request).length===fields.length&&fields.every(key=>Object.hasOwn(request,key)));
  need(request.schema==="ai-office.write.v1"&&request.synthetic===true);
  validators.id(request.taskId);validators.id(request.eventId);
  need(integer(request.attempt,1)&&integer(request.expectedVersion,0)&&Object.hasOwn(rules,request.type));
 }
 /** Leads learn nothing about tasks that are missing or assigned to somebody else. */
 function visibleTo(task,principal){
  if(linkedTask(task))need(meetingTasks,"E_FEATURE_DISABLED",403);
  if(isHost(principal)){need(task,"E_TASK_NOT_FOUND",404);return}
  need(task?.assignee===principal.seat || linkedTask(task)&&task.meeting.verifier===principal.seat,"E_FORBIDDEN",403);
 }
 async function relatedEvent(tx,taskId,ref){
  const found=await tx.get(keyOf({taskId,...ref}));need(found,"E_EVENT_NOT_FOUND",409);
  return found.result.event;
 }
 const covers=(task,items)=>items.length===task.acceptance.length&&task.acceptance.every(({id})=>items.some(item=>item.criterionId===id));

 /** Stateful checks that a payload schema cannot express. */
 async function checkReferences(tx,task,request,principal){
  const {type,payload}=request,me=recipientOf(principal);
  if(type==="task.created"){
   // Dependencies must already exist and never change, so the graph cannot contain a cycle.
   for(const dependency of payload.dependsOn)need(await tx.get(root+"task:"+dependency.taskId),"E_DEPENDENCY_NOT_FOUND",409);
   if(payload.supersedes)need(TERMINAL.includes((await tx.get(root+"task:"+payload.supersedes))?.state),"E_SUPERSEDES_NOT_TERMINAL",409);
  }
  if(type==="task.started")for(const dependency of task.dependsOn)
   need(["verified","closed"].includes((await tx.get(root+"task:"+dependency.taskId)).state),"E_DEPENDENCY_NOT_READY",409);
  if(type==="task.reported")need(covers(task,payload.checklist),"E_CHECKLIST_MISMATCH",409);
  if(["task.verified","task.needs_work"].includes(type)){
   need(payload.reportEventId===task.reportEventId,"E_REPORT_MISMATCH",409);
   if(payload.checks)need(payload.checks.every(item=>task.acceptance.some(({id})=>id===item.criterionId)),"E_CHECKLIST_MISMATCH",409);
   if(linkedTask(task)){
    const report=await relatedEvent(tx,task.taskId,{attempt:request.attempt,eventId:task.reportEventId});
    need(report.type==="task.reported"&&report.taskId===task.taskId&&report.attempt===task.attempt&&
      report.eventId===task.reportEventId&&integer(report.version,1)&&report.version<=task.version&&report.actor?.kind==="agent"&&report.actor.seat===task.assignee&&covers(task,report.payload.checklist),"E_REPORT_MISMATCH",409);
    if(type==="task.needs_work")need(Array.isArray(payload.checks)&&payload.checks.some(item=>item.result!=="pass"),"E_VERIFICATION_INCOMPLETE",409);
   }
  }
  if(linkedTask(task)&&type==="task.closed"){
   need(typeof task.verificationEventId==="string"&&typeof task.reportEventId==="string","E_VERIFICATION_INCOMPLETE",409);
   const verification=await relatedEvent(tx,task.taskId,{attempt:task.attempt,eventId:task.verificationEventId});
   need(verification.type==="task.verified"&&verification.taskId===task.taskId&&verification.attempt===task.attempt&&
     verification.eventId===task.verificationEventId&&integer(verification.version,1)&&verification.version<=task.version&&verification.actor?.kind==="agent"&&verification.actor.seat===task.meeting.verifier&&verification.actor.seat!==task.assignee&&
     verification.payload.reportEventId===task.reportEventId&&covers(task,verification.payload.checks)&&
     verification.payload.checks.every(item=>item.result==="pass"),"E_VERIFICATION_INCOMPLETE",409);
   const report=await relatedEvent(tx,task.taskId,{attempt:task.attempt,eventId:task.reportEventId});
   need(report.type==="task.reported"&&report.taskId===task.taskId&&report.attempt===task.attempt&&
     report.eventId===task.reportEventId&&integer(report.version,1)&&report.version<verification.version&&report.actor?.kind==="agent"&&report.actor.seat===task.assignee&&covers(task,report.payload.checklist),"E_REPORT_MISMATCH",409);
  }
  // A Dot workstream's implementation delegate is fixed by the meeting, never
  // an actor or a user-supplied replacement identity.
  if(linkedTask(task)&&task.assignee==="dot"&&me==="dot"&&Object.hasOwn(payload,"subAgentLabel"))
   need(task.meeting.delegate==="codex"&&payload.subAgentLabel==="codex","E_FORBIDDEN",403);
  if(type==="task.verified")need(covers(task,payload.checks)&&payload.checks.every(item=>item.result==="pass"),"E_VERIFICATION_INCOMPLETE",409);
  const target=type==="question.asked"?payload.to:type==="next_step.set"?payload.owner:null;
  if(target)need(["dot","operator",task.assignee,...(linkedTask(task)?[task.meeting.verifier]:[])].includes(target)&&(type!=="question.asked"||target!==me),"E_FORBIDDEN",403);
  if(type==="question.answered"){
   const question=await relatedEvent(tx,request.taskId,payload.question);
   need(question.type==="question.asked"&&question.payload.to===me,"E_FORBIDDEN",403);
  }
  if(type==="event.corrected"){
   const original=await relatedEvent(tx,request.taskId,payload.corrects);
   need(recipientOf(original.actor)===me,"E_FORBIDDEN",403);
  }
  if(type==="handoff.observed"){
   need(request.eventId===payload.receiptId,"E_RECEIPT_MISMATCH",409);
   need(payload.provenance.observer===me,"E_FORBIDDEN",403);
   // The same key was answered by the idempotency record above, so any entry here is another task or attempt.
   need(!await tx.get(root+"observed-receipt:"+payload.receiptId),"E_RECEIPT_SCOPE",409);
  }
  if(type==="handoff.accepted"){
   // One decision per observation, in the observation's own attempt.
   need(request.eventId===ACCEPTANCE_PREFIX+payload.observation.eventId,"E_RECEIPT_MISMATCH",409);
   need(payload.observation.attempt===request.attempt,"E_RECEIPT_SCOPE",409);
   const observed=await relatedEvent(tx,request.taskId,payload.observation);
   need(observed.type==="handoff.observed"&&observed.payload.artifact.sha256===payload.artifactSha256,"E_RECEIPT_MISMATCH",409);
   need(covers(task,payload.checks),"E_CHECKLIST_MISMATCH",409);
   const passed=payload.checks.every(item=>item.result==="pass");
   need(payload.decision==="accepted"?passed:!passed,"E_VERIFICATION_INCOMPLETE",409);
  }
 }
 async function recipientsFor(tx,task,request,principal){
  const {type,payload}=request,me=recipientOf(principal);
  if(Object.hasOwn(OBSERVED_RULES,type))return [];
  let recipients;
  if(type==="question.asked")recipients=[payload.to];
  else if(type==="next_step.set")recipients=[payload.owner];
  else if(type==="question.answered")recipients=[recipientOf((await relatedEvent(tx,request.taskId,payload.question)).actor)];
  else if(linkedTask(task)){
   if(type==="task.created")recipients=[task.assignee,task.meeting.verifier];
   else if(type==="task.reported")recipients=[task.meeting.verifier,"dot"];
   else if(type==="task.verified"||type==="task.needs_work")recipients=[task.assignee,"dot"];
   else if(type==="task.closed"||type==="task.cancelled")recipients=[task.assignee,task.meeting.verifier];
   else recipients=[task.assignee,"dot"];
  }
  else recipients=me===task.assignee?["dot"]:me==="dot"?[task.assignee]:[task.assignee,"dot"];
  return [...new Set(recipients)].filter(recipient=>recipient!==me);
 }

 async function applyWrite(tx,actor,request,contentHash,setKey,internalCreation=false){
  validateWrite(request);
  const {taskId,attempt,eventId,type,payload}=request,ref={taskId,attempt,eventId};
  setKey(ref);
  const taskKey=root+"task:"+taskId,task=await tx.get(taskKey),creating=type==="task.created"&&!task;
  if(creating)need(isHost(actor),"E_FORBIDDEN",403);else visibleTo(task,actor);
  // Never use the ordinary write path to create/replay a linked task's creation.
  if(type==="task.created"&&linkedTask(task)&&!internalCreation)fail("E_FORBIDDEN",403);
  if(internalCreation&&task)need(linkedTask(task)&&canonical(task.meeting)===canonical(payload.meeting)&&
    task.title===payload.title&&task.assignee===payload.assignee&&canonical(task.acceptance)===canonical(payload.acceptance),
    "E_MEETING_TASK_CONFLICT",409);
  const previous=await tx.get(keyOf(ref));
  const observed=Object.hasOwn(OBSERVED_RULES,type);
  if(previous){
   if(observed&&isHost(actor)&&previous.result.event.type!==type)fail("E_RECEIPT_ID_TAKEN",409);
   need(previous.contentHash===contentHash,"E_IDEMPOTENCY_MISMATCH",409);return previous.result;
  }
  if(observedHandoffs&&!observed)need(!RESERVED_EVENT_ID.test(eventId),"E_RESERVED_EVENT_ID");
  // Exact historical replay above stays valid, regardless of its old ID. In
  // meeting-only mode any NEW ordinary creation event is denied, not just a
  // particular namespace or a Dot assignee. Domain rejection may be audited.
  if(type==="task.created"&&meetingOnlyCreation&&!internalCreation)fail("E_MEETING_ONLY_CREATION",409);
  if(creating&&meetingTasks&&!internalCreation)need(!MEETING_TASK_ID.test(taskId),"E_MEETING_TASK_ID_RESERVED",409);
  if(internalCreation){
   need(meetingTasks&&actor.kind==="agent"&&actor.seat==="dot"&&type==="task.created"&&eventId===MEETING_CREATED_EVENT,"E_FORBIDDEN",403);
   validators.linkedCreation(payload);
   need(taskId===meetingTaskId(payload.meeting.requestId,payload.meeting.ordinal)&&payload.meeting.verifier!==payload.assignee&&
     (payload.meeting.delegate===undefined||payload.assignee==="dot"),"E_INVALID_REQUEST");
  }else validators.types[type](payload);
  need(!CREDENTIAL.test(JSON.stringify(payload)),"E_CREDENTIAL_CONTENT");
  need(!task||!TERMINAL.includes(task.state),"E_TASK_TERMINAL",409);
  need(attempt===(task?.attempt??1),"E_STALE_ATTEMPT",409);
  const currentVersion=task?.version??0;
  need(request.expectedVersion===currentVersion,"E_VERSION_CONFLICT",409,{currentVersion});
  const rule=rules[type],me=recipientOf(actor);
  const linked=linkedTask(task);
  let permitted=rule.by==="host"?isHost(actor):rule.by==="assignee"?me===task.assignee:true;
  if(linked&&(type==="task.verified"||type==="task.needs_work"))
   permitted=actor.kind==="agent"&&me===task.meeting.verifier&&me!==task.assignee;
  if(linked&&(type==="task.closed"||type==="task.cancelled"))permitted=actor.kind==="agent"&&me==="dot";
  need(permitted,"E_FORBIDDEN",403);
  need(creating||rule.from===null||rule.from.includes(task.state),"E_INVALID_TRANSITION",409);
  await checkReferences(tx,task,request,actor);

  const committedAt=new Date(now()).toISOString(),seq=(await tx.get(root+"seq")??0)+1;
  const next=creating?{schema:internalCreation?"ai-office.task.v2":"ai-office.task.v1",synthetic:true,taskId,attempt:1,...payload,reportEventId:null,
    ...(internalCreation?{verificationEventId:null}:{})}:{...task};
  next.version=currentVersion+1;next.lastEventAt=committedAt;
  if(rule.to)next.state=rule.to;
  if(type==="task.reported")next.reportEventId=eventId;
  if(linked&&type==="task.verified")next.verificationEventId=eventId;
  if(type==="task.needs_work"){next.attempt++;next.reportEventId=null;if(linked)next.verificationEventId=null}
  const event={schema:"ai-office.event.v1",synthetic:true,seq,...ref,version:next.version,type,
   actor:{kind:actor.kind,seat:actor.seat,grantRef:actor.grantRef},committedAt,payload};
  const result={event,task:{taskId,state:next.state,attempt:next.attempt,version:next.version}};
  if(type==="handoff.observed"){
   const payloadHash=await digest(payload);
   result.receipt={receiptId:payload.receiptId,payloadHash};
   await tx.put(root+"observed-receipt:"+payload.receiptId,{taskId,attempt,eventId,payloadHash});
  }
  await tx.put(root+"seq",seq);
  await tx.put(root+"event:"+seq,event);
  await tx.put(taskKey,next);
  await tx.put(keyOf(ref),{contentHash,result});
  for(const recipient of await recipientsFor(tx,next,request,actor)){
   const boxKey=root+"inbox:"+recipient,box=await tx.get(boxKey)??{last:0,delivered:0,highWater:0};
   box.last++;
   await tx.put(boxKey,box);
   // Dot's copy of an operator decision is for information; only the assignee must respond.
   const requires=linkedTask(next)&&["task.created","task.needs_work"].includes(type)?(recipient===next.assignee?"acknowledgement":null):
    linkedTask(next)&&type==="task.reported"?(recipient===next.meeting.verifier?"verification":null):
    recipient==="dot"&&rule.by==="host"?null:rule.requires??null;
   await tx.put(boxKey+":"+box.last,{eventRef:ref,seq,requires});
   // A future wake transport may see only this opaque reference and recipient.
   await tx.put(root+"outbox:"+seq+":"+recipient,{outboxRef:mint("out"),recipient,status:"pending"});
  }
  return result;
 }
 function write(principal,input){return perform(principal,input,(tx,actor,request,contentHash,setKey)=>applyWrite(tx,actor,request,contentHash,setKey))}

 // Internal-only factory method. The server-provided reader must return the
 // current durable meeting proof from THIS transaction; request supplies only
 // UUID and ordinal. No assignee, verifier, title or task ID can be chosen.
 function createMeetingTask(principal,input){return perform(principal,input,async(tx,actor,request,_hash,setKey)=>{
  need(meetingTasks&&typeof meetingDecisionReader==="function"&&actor.kind==="agent"&&actor.seat==="dot","E_FORBIDDEN",403);
  need(isObject(request)&&Object.keys(request).length===2&&typeof request.requestId==="string"&&
    MEETING_REQUEST.test(request.requestId)&&integer(request.ordinal,1)&&request.ordinal<=MEETING_EXECUTION_LIMIT);
  const proof=await meetingDecisionReader(tx,request.requestId);
  need(proof?.requestId===request.requestId&&integer(proof.version,1)&&Array.isArray(proof.decision?.workstreams),"E_MEETING_TASK_CONFLICT",409);
  const streams=proof.decision.workstreams;
  need(streams.length>=1&&streams.length<=MEETING_EXECUTION_LIMIT&&request.ordinal<=streams.length,"E_MEETING_PLAN_LIMIT",409);
  const workstream=streams[request.ordinal-1];
  need(isObject(workstream),"E_MEETING_TASK_CONFLICT",409);
  const writeRequest=meetingTaskWriteRequest({requestId:request.requestId,ordinal:request.ordinal,decisionVersion:proof.version,workstream});
  need(serializedTaskRequestLength(writeRequest)<=limits.maxRequestLength,"E_REQUEST_TOO_LARGE",413);
  const contentHash=await digest({principal:{kind:actor.kind,seat:actor.seat},type:writeRequest.type,payload:writeRequest.payload});
  return applyWrite(tx,actor,writeRequest,contentHash,setKey,true);
 })}

 async function resolveCursor(tx,recipient,cursor,kind){
  need(typeof cursor==="string"&&(scoped?ROOM_CURSOR:CURSOR).test(cursor),"E_CURSOR_REJECTED",403);
  const found=await tx.get(root+"cursor:"+cursor);
  // Unknown, altered, wrong-purpose and out-of-scope values are deliberately indistinguishable.
  need(found?.recipient===recipient&&found.kind===kind,"E_CURSOR_REJECTED",403);
  return found.position;
 }
 async function cursorFor(tx,recipient,position,kind){
  const itemKey=root+"inbox:"+recipient+":"+position,item=await tx.get(itemKey);
  if(!item[kind]){
   item[kind]=mint(kind);await tx.put(itemKey,item);
   await tx.put(root+"cursor:"+item[kind],{recipient,position,kind});
  }
  return item[kind];
 }
 function readInbox(principal,input){return perform(principal,input,async(tx,actor,request)=>{
  need(isObject(request)&&Object.keys(request).length===2&&Object.hasOwn(request,"cursor")&&integer(request.limit,1)&&request.limit<=limits.maxPageSize);
  const recipient=recipientOf(actor),boxKey=root+"inbox:"+recipient,box=await tx.get(boxKey)??{last:0,delivered:0,highWater:0};
  const requested=request.cursor===null?0:await resolveCursor(tx,recipient,request.cursor,"page");
  const start=Math.max(requested,box.highWater),end=Math.min(box.last,start+request.limit),items=[];
  for(let position=start+1;position<=end;position++){
   const ackCursor=await cursorFor(tx,recipient,position,"ack"),{eventRef,seq,requires}=await tx.get(boxKey+":"+position);
   items.push({eventRef,seq,requires,ackCursor});
  }
  const hasMore=end<box.last,nextCursor=hasMore?await cursorFor(tx,recipient,end,"page"):null;
  if(end>box.delivered)await tx.put(boxKey,{...box,delivered:end});
  return {schema:"ai-office.inbox-page.v1",synthetic:true,recipient,items,nextCursor,hasMore};
 })}
 function ackInbox(principal,input){return perform(principal,input,async(tx,actor,request)=>{
  need(isObject(request)&&Object.keys(request).length===1&&Object.hasOwn(request,"ackCursor"));
  const recipient=recipientOf(actor),position=await resolveCursor(tx,recipient,request.ackCursor,"ack");
  const boxKey=root+"inbox:"+recipient,box=await tx.get(boxKey);
  need(position<=box.delivered,"E_CURSOR_REJECTED",403);
  const advanced=position>box.highWater;
  if(advanced){box.highWater=position;await tx.put(boxKey,box)}
  return {schema:"ai-office.inbox-ack.v1",synthetic:true,recipient,advanced,
   progressCursor:await cursorFor(tx,recipient,box.highWater,"ack"),pending:box.last-box.highWater};
 })}
 function readTask(principal,input){return perform(principal,input,async(tx,actor,request)=>{
  need(isObject(request)&&Object.keys(request).length===1);validators.id(request.taskId);
  const task=await tx.get(root+"task:"+request.taskId);visibleTo(task,actor);
  // A read-time hint only. It is null while the period is undecided and is never stored.
  const stale=staleAfterMs===null?null:!TERMINAL.includes(task.state)&&now()-Date.parse(task.lastEventAt)>staleAfterMs;
  return {...task,stale};
 })}
 function readEvent(principal,input){return perform(principal,input,async(tx,actor,request)=>{
  need(isObject(request)&&Object.keys(request).length===3&&integer(request.attempt,1));
  validators.id(request.taskId);validators.id(request.eventId);
  visibleTo(await tx.get(root+"task:"+request.taskId),actor);
  const {taskId,...ref}=request;return relatedEvent(tx,taskId,ref);
 })}
 return Object.freeze({write,readInbox,ackInbox,readTask,readEvent,...(meetingTasks&&meetingDecisionReader?{createMeetingTask}:{})});
}
