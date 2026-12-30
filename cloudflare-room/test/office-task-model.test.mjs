import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createMemoryTransactionFixture,createOfficeTaskModel,putSyntheticGrant,AGENTS,EVENT_TYPES,LEADS,LIMIT_NAMES,TERMINAL} from "../src/office-task-model.mjs";

// Synthetic test values only; none of these is an approved product limit.
const LIMITS={maxIdLength:64,maxTextLength:400,maxListItems:8,maxRequestLength:4000,maxPageSize:50,maxAuditEntries:5000};
const START=Date.parse("2030-01-01T00:00:00Z"),HOUR=3600000;
const ROOT="office:v1:test:office-syn:";
const SEATS={operator:null,dot:"dot",grok:"grok",claude:"claude"};

async function setup({store=createMemoryTransactionFixture(),environment="test",officeId="office-syn",...options}={}){
 const clock={value:START},who={};
 for(const [name,seat] of Object.entries(SEATS))who[name]=await putSyntheticGrant(store,{environment,officeId,grantRef:"grant-syn-"+name,kind:seat?"agent":"operator",seat,expiresAt:START+HOUR});
 const model=createOfficeTaskModel({environment,officeId,store,now:()=>clock.value,limits:LIMITS,rateGate:null,staleAfterMs:null,enabled:true,...options});
 return {store,clock,who,model};
}
const rejects=(promise,code,status)=>assert.rejects(promise,error=>{assert.equal(error.code,code);if(status)assert.equal(error.status,status);return true});
const request=(taskId,type,expectedVersion,eventId,payload,attempt=1)=>({schema:"ai-office.write.v1",synthetic:true,taskId,attempt,eventId,expectedVersion,type,payload});
const created=(assignee="grok",extra={})=>({title:"Synthetic menu",assignee,acceptance:[{id:"ac-1",check:"Three columns",evidence:"Inline list"}],dependsOn:[],...extra});
const report=(inlineEvidence="name, price, allergen")=>({checklist:[{criterionId:"ac-1",selfReported:"pass",inlineEvidence}],limitations:[]});
const verified=(reportEventId,result="pass")=>({schema:"ai-office.verification.v1",synthetic:true,reportEventId,checks:[{criterionId:"ac-1",result,method:"Compare inline columns"}]});
const mainState=store=>Object.fromEntries(Object.entries(store.snapshot()).filter(([key])=>!key.startsWith(ROOT+"audit")));
const records=(store,part)=>Object.entries(store.snapshot()).filter(([key])=>new RegExp("^"+ROOT+part+"$").test(key)).map(([,value])=>value);

/** Drive a task along the shortest valid path to a state. */
async function reach(env,taskId,state,assignee="grok"){
 const {model,who}=env,paths={assigned:0,acknowledged:1,in_progress:2,blocked:3,reported:3,verified:4,needs_work:4,closed:5,cancelled:1};
 const steps=[["dot","task.created",created(assignee)],[assignee,"task.acknowledged",{}],[assignee,"task.started",{}],[assignee,"task.reported",report()],["dot","task.verified",verified(taskId+"-e3")],["dot","task.closed",{}]];
 if(state==="blocked")steps[3]=[assignee,"task.blocked",{reason:"Synthetic",needs:"Dot"}];
 if(state==="needs_work")steps[4]=["dot","task.needs_work",{reason:"Synthetic",reportEventId:taskId+"-e3"}];
 if(state==="cancelled")steps[1]=["dot","task.cancelled",{reason:"Synthetic"}];
 let result;
 for(let i=0;i<=paths[state];i++){const [name,type,payload]=steps[i];result=await model.write(who[name],request(taskId,type,i,taskId+"-e"+i,payload))}
 assert.equal(result.task.state,state);
 return result.task;
}

test("exported lists cannot be changed, so Dot never becomes an assignee",async()=>{
 const lists={LEADS,AGENTS,TERMINAL,LIMIT_NAMES,EVENT_TYPES};
 for(const [name,list] of Object.entries(lists)){
  const before=[...list];
  for(const change of [()=>list.push("dot"),()=>list.splice(0,1),()=>list.pop(),()=>{list[0]="dot"},()=>{list.length=0}])
   assert.throws(change,TypeError,name);
  assert.deepEqual([...list],before,name);
 }
 const env=await setup(),{model,who,store}=env;
 await rejects(model.write(who.dot,request("t","task.created",0,"e",created("dot"))),"E_INVALID_ASSIGNEE",400);
 assert.equal(records(store,"task:t").length,0);
 await reach(env,"done","closed");
 await rejects(model.write(who.dot,request("done","task.cancelled",6,"late",{reason:"x"})),"E_TASK_TERMINAL",409);
});

test("feature flag defaults off and undecided limits are never filled in",async()=>{
 const store={transaction(){throw Error("Disabled model touched storage")}};
 const base={environment:"test",officeId:"office-syn",store,now:()=>START,limits:LIMITS,rateGate:null,staleAfterMs:null};
 for(const options of [{},{enabled:"true"},{enabled:1}]){
  const model=createOfficeTaskModel({...base,...options});
  for(const method of Object.keys(model))await rejects(model[method]({}, {}),"E_FEATURE_DISABLED",403);
 }
 for(const name of LIMIT_NAMES)assert.throws(()=>createOfficeTaskModel({...base,limits:{...LIMITS,[name]:undefined}}),/Undecided limit/);
 assert.throws(()=>createOfficeTaskModel({...base,rateGate:undefined}),/Undecided rate gate/);
 assert.throws(()=>createOfficeTaskModel({...base,staleAfterMs:undefined}),/Undecided stale/);
 const env=await setup();await reach(env,"t",'assigned');env.clock.value+=HOUR-1;
 assert.equal((await env.model.readTask(env.who.dot,{taskId:"t"})).stale,null);
});

test("one event resent 100 times has one logical effect, also after the task is closed",async()=>{
 const env=await setup(),{model,who,store}=env;
 await reach(env,"t","in_progress");
 const input=request("t","task.reported",3,"stable-report",report());
 const results=await Promise.all(Array.from({length:50},()=>model.write(who.grok,structuredClone(input))));
 await model.write(who.dot,request("t","task.verified",4,"verify",verified("stable-report")));
 await model.write(who.dot,request("t","task.closed",5,"close",{}));
 const before=store.snapshot();
 // Key order and the CAS hint are not part of the logical content.
 for(let i=0;i<50;i++)results.push(await model.write(who.grok,{...input,expectedVersion:i,payload:{limitations:[],checklist:input.payload.checklist}}));
 for(const result of results)assert.deepEqual(result,results[0]);
 assert.deepEqual(store.snapshot(),before);
 assert.equal(records(store,"event:\\d+").filter(event=>event.eventId==="stable-report").length,1);
 assert.equal(records(store,"inbox:dot:\\d+").filter(item=>item.eventRef.eventId==="stable-report").length,1);
 assert.equal(records(store,"outbox:4:.*").length,1);
 await rejects(model.write(who.grok,{...input,payload:report("changed")}),"E_IDEMPOTENCY_MISMATCH",409);
 await rejects(model.write(who.dot,input),"E_IDEMPOTENCY_MISMATCH",409);
});

test("1000 invalid requests leave the main stream unchanged and only touch audit",async()=>{
 const env=await setup(),{model,who,store}=env;
 await reach(env,"live","in_progress");await reach(env,"done","closed");await reach(env,"other","in_progress","claude");
 const good=()=>request("live","progress.posted",3,"bad",{done:"a",current:"b",nextCheckpoint:"c"});
 const cases=[
  ["grok",()=>null,"E_INVALID_REQUEST"],
  ["grok",()=>({...good(),seq:99}),"E_INVALID_REQUEST"],
  ["grok",()=>({...good(),actor:{seat:"dot"}}),"E_INVALID_REQUEST"],
  ["grok",()=>({...good(),synthetic:false}),"E_INVALID_REQUEST"],
  ["grok",()=>({...good(),type:"constructor"}),"E_INVALID_REQUEST"],
  ["grok",()=>({...good(),payload:{...good().payload,extra:1}}),"E_INVALID_REQUEST"],
  ["grok",()=>({...good(),taskId:"live:1:forged"}),"E_INVALID_REQUEST"],
  ["grok",()=>({...good(),payload:{done:"x".repeat(5000)}}),"E_REQUEST_TOO_LARGE"],
  ["grok",()=>({...good(),attempt:2}),"E_STALE_ATTEMPT"],
  ["grok",()=>({...good(),expectedVersion:1}),"E_VERSION_CONFLICT"],
  ["grok",()=>({...good(),type:"task.unblocked",payload:{}}),"E_INVALID_TRANSITION"],
  ["grok",()=>({...good(),type:"task.cancelled",payload:{reason:"x"}}),"E_FORBIDDEN"],
  ["grok",()=>({...good(),taskId:"done",attempt:1}),"E_TASK_TERMINAL"],
  ["grok",()=>({...good(),taskId:"other"}),"E_FORBIDDEN"],
  ["grok",()=>({...good(),taskId:"missing"}),"E_FORBIDDEN"],
  ["dot",()=>request("new","task.created",0,"bad",created("dot")),"E_INVALID_ASSIGNEE"],
  ["dot",()=>request("missing","task.closed",0,"bad",{}),"E_TASK_NOT_FOUND"],
  ["grok",()=>({...good(),payload:{...good().payload,done:"Bearer abcdefghijklmnopqrstuv"}}),"E_CREDENTIAL_CONTENT"],
  ["grok",()=>{const value=good();Object.defineProperty(value,"payload",{enumerable:true,get(){throw Error("Accessor ran")}});return value},"E_INVALID_REQUEST"],
  ["nobody",good,"E_FORBIDDEN"]
 ];
 const before=mainState(store);
 for(let i=0;i<1000;i++){const [name,make,code]=cases[i%cases.length];await rejects(model.write(who[name],make()),code)}
 assert.deepEqual(mainState(store),before);
 const audit=records(store,"audit:\\d+");
 assert.equal(audit.length,950);assert.deepEqual(records(store,"audit-count:unauthenticated"),[50]);
 for(const entry of audit)assert.deepEqual(Object.keys(entry).sort(),["at","auditSeq","code","contentHash","key","principal"]);
 assert(!JSON.stringify(audit).includes("abcdefghijklmnopqrstuv"));
 const result=await model.write(who.grok,good());
 assert.equal(result.event.version,4);assert.equal(result.event.seq,before[ROOT+"seq"]+1,"rejections consumed no main sequence");
});

test("1000 interleaved events per direction reach only the right seat, once, across partial pages",async()=>{
 const env=await setup(),{model,who,store}=env,leads=["grok","claude"];
 for(const seat of leads)await reach(env,"task-"+seat,"in_progress",seat);
 const drained=new Map(["dot",...leads].map(name=>[name,[]]));
 async function drain(name,limit,ackCount){
  const first=await model.readInbox(who[name],{cursor:null,limit});
  assert.deepEqual(await model.readInbox(who[name],{cursor:null,limit}),first,"an unacknowledged page is delivered again");
  let page=first;const seen=[...page.items];
  if(page.hasMore){page=await model.readInbox(who[name],{cursor:page.nextCursor,limit});seen.push(...page.items)}
  const accepted=seen.slice(0,ackCount);
  if(accepted.length){await model.ackInbox(who[name],{ackCursor:accepted.at(-1).ackCursor});drained.get(name).push(...accepted)}
  return seen.length;
 }
 for(const name of drained.keys())while(await drain(name,50,100));
 for(const list of drained.values())list.length=0;
 for(let round=0;round<500;round++){
  // The two seats write concurrently; each seat's own versions stay ordered.
  await Promise.all(leads.map(async(seat,offset)=>{
   const taskId="task-"+seat,i=2*round+offset,version=3+2*round;
   await model.write(who[seat],request(taskId,"progress.posted",version,"up-"+i,{done:"a",current:"b",nextCheckpoint:"c"}));
   await model.write(who.dot,request(taskId,"next_step.set",version+1,"down-"+i,{action:"a",owner:seat,trigger:"t"}));
  }));
  if(round%19===0)for(const name of drained.keys())await drain(name,7,9);
 }
 for(const name of drained.keys())while(await drain(name,50,63));
 const ids=name=>drained.get(name).map(item=>item.eventRef.eventId);
 assert.equal(ids("dot").length,1000);assert.equal(new Set(ids("dot")).size,1000);
 for(const [offset,seat] of leads.entries()){
  assert.deepEqual(ids(seat),Array.from({length:500},(_,i)=>"down-"+(2*i+offset)));
  assert.deepEqual(drained.get("dot").filter(item=>item.eventRef.taskId==="task-"+seat).map(item=>item.eventRef.eventId),Array.from({length:500},(_,i)=>"up-"+(2*i+offset)));
  assert(drained.get(seat).every(item=>item.eventRef.taskId==="task-"+seat));
  await rejects(model.readEvent(who[seat],{taskId:"task-"+leads[1-offset],attempt:1,eventId:"down-"+(1-offset)}),"E_FORBIDDEN",403);
 }
 const events=records(store,"event:\\d+");
 assert.equal(events.length,2006);assert.equal(new Set(events.map(event=>event.seq)).size,2006);
 assert.equal((await model.readInbox(who.operator,{cursor:null,limit:50})).items.length,0);
});

test("every state, event and actor combination follows the transition table",async()=>{
 const env=await setup(),{model,who}=env;
 const states=["assigned","acknowledged","in_progress","blocked","reported","verified","needs_work","closed","cancelled"];
 const allowed={"assigned task.acknowledged":"acknowledged","needs_work task.acknowledged":"acknowledged","acknowledged task.started":"in_progress","in_progress task.blocked":"blocked","blocked task.unblocked":"in_progress","in_progress task.reported":"reported","reported task.verified":"verified","reported task.needs_work":"needs_work","verified task.closed":"closed"};
 for(const state of states.slice(0,7))allowed[state+" task.cancelled"]="cancelled";
 const hostTypes=["task.created","task.verified","task.needs_work","task.closed","task.cancelled"];
 let serial=0,accepted=0;
 for(const state of states)for(const type of EVENT_TYPES.filter(name=>name.startsWith("task.")))for(const actor of Object.keys(SEATS)){
  const taskId="m"+serial++,task=await reach(env,taskId,state);
  const payload={"task.created":created(),"task.blocked":{reason:"r",needs:"n"},"task.reported":report(),"task.verified":verified(taskId+"-e3"),"task.needs_work":{reason:"r",reportEventId:taskId+"-e3"},"task.cancelled":{reason:"r"}}[type]??{};
  const attempt=model.write(who[actor],request(taskId,type,task.version,"probe",payload,task.attempt));
  const permitted=hostTypes.includes(type)?["operator","dot"].includes(actor):actor==="grok",to=allowed[state+" "+type];
  if(actor==="claude")await rejects(attempt,"E_FORBIDDEN",403);
  else if(["closed","cancelled"].includes(state))await rejects(attempt,"E_TASK_TERMINAL",409);
  else if(!permitted)await rejects(attempt,"E_FORBIDDEN",403);
  else if(!to)await rejects(attempt,"E_INVALID_TRANSITION",409);
  else{const result=await attempt;assert.equal(result.task.state,to);assert.equal(result.event.actor.kind,actor==="operator"?"operator":"agent");accepted++}
 }
 // Six assignee transitions; three host transitions and seven cancellations for two hosts.
 assert.equal(accepted,6+2*(3+7));
});

test("rejection raises attempt once; late and cancelled reports never revive a task",async()=>{
 const env=await setup(),{model,who,store}=env;
 await reach(env,"t","needs_work");
 const task=await model.readTask(who.grok,{taskId:"t"});assert.equal(task.attempt,2);assert.equal(task.version,5);
 await model.write(who.dot,request("t","task.needs_work",4,"t-e4",{reason:"Synthetic",reportEventId:"t-e3"}));
 assert.equal((await model.readTask(who.grok,{taskId:"t"})).attempt,2,"a replay does not raise it again");
 await rejects(model.write(who.grok,request("t","task.reported",5,"late",report())),"E_STALE_ATTEMPT",409);
 await rejects(model.write(who.grok,request("t","task.started",5,"skip",{},2)),"E_INVALID_TRANSITION",409);
 await model.write(who.grok,request("t","task.acknowledged",5,"again",{},2));
 await model.write(who.grok,request("t","task.started",6,"start-2",{},2));
 await model.write(who.grok,request("t","task.reported",7,"report-2",report(),2));
 await rejects(model.write(who.dot,request("t","task.verified",8,"wrong",verified("t-e3"),2)),"E_REPORT_MISMATCH",409);
 for(const result of ["fail","unknown"])await rejects(model.write(who.dot,request("t","task.verified",8,"no-"+result,verified("report-2",result),2)),"E_VERIFICATION_INCOMPLETE",409);
 await rejects(model.write(who.grok,request("t","task.verified",8,"self",verified("report-2"),2)),"E_FORBIDDEN",403);
 await model.write(who.operator,request("t","task.cancelled",8,"cancel",{reason:"Synthetic"},2));
 const before=mainState(store);
 await rejects(model.write(who.grok,request("t","task.reported",9,"after-cancel",report(),2)),"E_TASK_TERMINAL",409);
 assert.deepEqual(mainState(store),before);
 assert.equal(records(store,"audit:\\d+").at(-1).code,"E_TASK_TERMINAL");
 assert.equal((await model.write(who.dot,request("t2","task.created",0,"new",created("claude",{supersedes:"t"})))).task.state,"assigned");
});

test("stale is only a read-time hint and a current late report is still accepted",async()=>{
 const env=await setup({staleAfterMs:1000}),{model,who,store,clock}=env;
 await reach(env,"t","in_progress");
 clock.value+=1000;assert.equal((await model.readTask(who.dot,{taskId:"t"})).stale,false);
 clock.value++;const before=store.snapshot();
 const task=await model.readTask(who.dot,{taskId:"t"});
 assert.equal(task.stale,true);assert.equal(task.state,"in_progress");assert.deepEqual(store.snapshot(),before);
 assert.equal((await model.write(who.grok,request("t","task.reported",3,"late-ok",report()))).task.state,"reported");
});

test("expired, revoked, foreign and altered principals are denied for every operation",async()=>{
 const env=await setup(),{model,who,store,clock}=env;await reach(env,"t","in_progress");
 const committed=request("t","task.started",2,"t-e2",{});
 const [item]=(await model.readInbox(who.grok,{cursor:null,limit:1})).items;
 const operations=[principal=>model.write(principal,committed),principal=>model.readInbox(principal,{cursor:null,limit:1}),principal=>model.ackInbox(principal,{ackCursor:item.ackCursor}),
  principal=>model.readTask(principal,{taskId:"t"}),principal=>model.readEvent(principal,item.eventRef)];
 const denied=async principal=>{for(const operation of operations)await rejects(operation(principal),"E_FORBIDDEN",403)};
 const before=mainState(store);
 const bad=[null,{...who.grok,seat:"dot"},{...who.dot,kind:"operator",seat:null},{...who.grok,officeId:"office-other"},{...who.grok,environment:"production"},
  {...who.grok,grantRef:"grant-syn-missing"},{...who.grok,scopes:["room:read","room:submit"]},{seat:"grok",scopes:["room:read","room:submit"]}];
 for(const principal of bad)await denied(principal);
 const foreign=await setup({store,officeId:"office-other"});
 await denied(foreign.who.grok);
 assert.deepEqual(Object.fromEntries(Object.entries(mainState(store)).filter(([key])=>key.startsWith(ROOT))),before);
 clock.value=START+HOUR;
 await denied(who.grok);
 clock.value=START;
 await putSyntheticGrant(store,{...who.grok,expiresAt:START+HOUR,revoked:true});
 await denied(who.grok);
 // A separately issued grant for the same seat keeps the same logical retry identity.
 const renewed=await putSyntheticGrant(store,{...who.grok,grantRef:"grant-syn-grok-2",expiresAt:START+HOUR});
 assert.equal((await model.write(renewed,committed)).event.actor.grantRef,"grant-syn-grok");
});

test("a fault at any write rolls back event, state, inbox, outbox and idempotency together",async()=>{
 let left=Infinity,puts=0;
 const store=createMemoryTransactionFixture({beforePut(){puts++;if(left--===0)throw Error("Injected storage fault")}});
 const env=await setup({store}),{model,who}=env;await reach(env,"t","in_progress");
 // An operator event writes both the assignee and Dot inboxes.
 const input=request("t","task.cancelled",3,"atomic",{reason:"Synthetic"}),before=store.snapshot();
 for(let at=0;at<10;at++){left=at;await assert.rejects(model.write(who.operator,input),/Injected/);assert.deepEqual(store.snapshot(),before)}
 left=Infinity;puts=0;await model.write(who.operator,input);
 assert.equal(puts,10,"every write position was exercised");
 assert.equal(records(store,"outbox:4:.*").length,2);
 const copies=[...records(store,"inbox:grok:\\d+"),...records(store,"inbox:dot:\\d+")].filter(item=>item.eventRef.eventId==="atomic");
 assert.deepEqual(copies.map(item=>item.requires),["attention",null]);
});

test("CAS admits exactly one of two concurrent writers and reports the current version",async()=>{
 const env=await setup(),{model,who}=env;await reach(env,"t","reported");
 const results=await Promise.allSettled([
  model.write(who.dot,request("t","task.verified",4,"dot",verified("t-e3"))),
  model.write(who.operator,request("t","task.needs_work",4,"operator",{reason:"r",reportEventId:"t-e3"}))
 ]);
 assert.deepEqual(results.map(result=>result.status).sort(),["fulfilled","rejected"]);
 const {reason}=results.find(result=>result.status==="rejected");
 assert.equal(reason.currentVersion,5);assert(["E_VERSION_CONFLICT","E_STALE_ATTEMPT"].includes(reason.code));
});

test("opaque cursors are scoped, purpose-bound and advance only on ACK",async()=>{
 const env=await setup(),{model,who,store}=env;await reach(env,"g","in_progress");await reach(env,"c","in_progress","claude");
 // A main-sequence hole has no meaning to an inbox.
 await store.transaction(async tx=>tx.put(ROOT+"seq",await tx.get(ROOT+"seq")+40));
 await model.write(who.grok,request("g","task.reported",3,"after-gap",report()));
 const page=await model.readInbox(who.dot,{cursor:null,limit:2});
 assert(page.hasMore);assert.deepEqual(Object.keys(page),["schema","synthetic","recipient","items","nextCursor","hasMore"]);
 const second=await model.readInbox(who.dot,{cursor:page.nextCursor,limit:50});
 assert.deepEqual([...page.items,...second.items].map(item=>item.eventRef.eventId),["g-e1","g-e2","c-e1","c-e2","after-gap"]);
 const [first,next]=page.items,before=mainState(store);
 for(const ackCursor of [page.nextCursor,first.ackCursor.replace(/.$/,char=>char==="0"?"1":"0"),String(first.seq),"ack_"+crypto.randomUUID(),null])
  await rejects(model.ackInbox(who.dot,{ackCursor}),"E_CURSOR_REJECTED",403);
 for(const name of ["grok","claude","operator"]){
  await rejects(model.ackInbox(who[name],{ackCursor:first.ackCursor}),"E_CURSOR_REJECTED",403);
  await rejects(model.readInbox(who[name],{cursor:page.nextCursor,limit:1}),"E_CURSOR_REJECTED",403);
 }
 await rejects(model.readInbox(who.dot,{cursor:first.ackCursor,limit:1}),"E_CURSOR_REJECTED",403);
 for(const limit of [0,51,undefined])await rejects(model.readInbox(who.dot,{cursor:null,limit}),"E_INVALID_REQUEST",400);
 assert.deepEqual(mainState(store),before);
 for(const scope of [{officeId:"office-other"},{environment:"production"}]){
  const other=await setup({store,...scope});await reach(other,"g","acknowledged");await other.model.readInbox(other.who.dot,{cursor:null,limit:1});
  await rejects(other.model.ackInbox(other.who.dot,{ackCursor:first.ackCursor}),"E_CURSOR_REJECTED",403);
 }
 const ack=await model.ackInbox(who.dot,{ackCursor:next.ackCursor});
 assert.equal(ack.advanced,true);assert.equal(ack.pending,3);
 const settled=mainState(store);
 for(const ackCursor of [next.ackCursor,first.ackCursor])assert.deepEqual(await model.ackInbox(who.dot,{ackCursor}),{...ack,advanced:false});
 assert.deepEqual(mainState(store),settled,"duplicate and older ACKs create nothing");
 assert.equal((await model.readInbox(who.dot,{cursor:null,limit:1})).items[0].eventRef.eventId,"c-e1");
 assert.equal((await model.readTask(who.dot,{taskId:"g"})).state,"reported","delivery ACK is not a task transition");
});

test("evidence URLs stay inert text and the model has no fetch or import path",async t=>{
 const calls=[],original=globalThis.fetch;globalThis.fetch=(...args)=>{calls.push(args);throw Error("Network forbidden")};
 t.after(()=>{globalThis.fetch=original});
 const env=await setup(),{model,who}=env;await reach(env,"t","in_progress");
 const url="https://example.invalid/evidence?x=<script>";
 await model.write(who.grok,request("t","task.reported",3,"url",report(url)));
 const event=await model.readEvent(who.dot,{taskId:"t",attempt:1,eventId:"url"});
 assert.equal(event.payload.checklist[0].inlineEvidence,url);
 const forged=report();forged.checklist[0].result="pass";
 await rejects(model.write(who.grok,request("t","task.reported",4,"forged",forged)),"E_INVALID_REQUEST",400);
 await model.write(who.dot,request("t","task.verified",4,"check",verified("url")));
 assert.deepEqual(await model.readEvent(who.dot,{taskId:"t",attempt:1,eventId:"url"}),event,"verification does not overwrite the self-report");
 assert.deepEqual(calls,[]);
 const source=await readFile(new URL("../src/office-task-model.mjs",import.meta.url),"utf8");
 assert.doesNotMatch(source,/^\s*import\b|\bimport\s*\(|\bfetch\s*\(|\bWebSocket\b|\bprocess\b|\brequire\s*\(/m);
});

test("dependencies, checklist and messages stay within the task contract",async()=>{
 const env=await setup(),{model,who,store}=env;await reach(env,"base","reported");
 await rejects(model.write(who.dot,request("x","task.created",0,"x",created("claude",{dependsOn:[{taskId:"x",needs:"self"}]}))),"E_DEPENDENCY_NOT_FOUND",409);
 await rejects(model.write(who.dot,request("x","task.created",0,"x",created("claude",{supersedes:"base"}))),"E_SUPERSEDES_NOT_TERMINAL",409);
 await model.write(who.dot,request("next","task.created",0,"n0",created("claude",{dependsOn:[{taskId:"base",needs:"list"}]})));
 await model.write(who.claude,request("next","task.acknowledged",1,"n1",{subAgentLabel:"Synthetic checker"}));
 await rejects(model.write(who.claude,request("next","task.started",2,"n2",{})),"E_DEPENDENCY_NOT_READY",409);
 await model.write(who.dot,request("base","task.verified",4,"ok",verified("base-e3")));
 await model.write(who.claude,request("next","task.started",2,"n2",{}));
 const wrong=report();wrong.checklist[0].criterionId="ac-2";
 await rejects(model.write(who.claude,request("next","task.reported",3,"n3",wrong)),"E_CHECKLIST_MISMATCH",409);
 await rejects(model.write(who.claude,request("next","question.asked",3,"q0",{to:"grok",text:"?",blocking:false})),"E_FORBIDDEN",403);
 await model.write(who.claude,request("next","question.asked",3,"q1",{to:"operator",text:"?",blocking:true}));
 const answer={question:{attempt:1,eventId:"q1"},text:"Synthetic"};
 await rejects(model.write(who.dot,request("next","question.answered",4,"a1",answer)),"E_FORBIDDEN",403);
 assert.equal((await model.readInbox(who.operator,{cursor:null,limit:5})).items[0].requires,"answer");
 await model.write(who.operator,request("next","question.answered",4,"a1",answer));
 const correction={corrects:{attempt:1,eventId:"q1"},text:"Synthetic"};
 await rejects(model.write(who.dot,request("next","event.corrected",5,"fix",correction)),"E_FORBIDDEN",403);
 assert.equal((await model.write(who.claude,request("next","event.corrected",5,"fix",correction))).task.state,"in_progress");
 assert.equal(records(store,"event:\\d+").filter(event=>event.eventId==="q1").length,1);
});

test("explicit rate and audit-capacity fixtures stay outside the main stream",async()=>{
 let open=true;
 const env=await setup({rateGate:()=>open,limits:{...LIMITS,maxAuditEntries:2}}),{model,who,store}=env;await reach(env,"t","assigned");
 open=false;const before=mainState(store);
 for(let i=0;i<5;i++)await rejects(model.write(who.grok,request("t","task.acknowledged",1,"ack",{})),"E_RATE_LIMITED",429);
 assert.deepEqual(mainState(store),before);
 assert.deepEqual(records(store,"audit:\\d+").map(entry=>entry.code),["E_RATE_LIMITED","E_RATE_LIMITED"]);
 assert.deepEqual(records(store,"audit-count:overflow"),[3]);
 open=true;assert.equal((await model.write(who.grok,request("t","task.acknowledged",1,"ack",{}))).event.version,2);
});
