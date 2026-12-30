import test from "node:test";
import assert from "node:assert/strict";
import {createSyntheticGrantRegistry,createSyntheticContextSource} from "../src/office-auth-fixture.mjs";
import {createOfficeAuthTaskFixture} from "../src/office-auth-task-fixture.mjs";

// Synthetic values only; the limits are not approved product limits.
const NOW=Date.parse("2030-01-01T00:00:00Z"),HOUR=3600000;
const HERE={environment:"test",officeId:"office-syn-a",roomId:"room-syn-a"};
const LIMITS={maxIdLength:64,maxTextLength:400,maxListItems:8,maxRequestLength:4000,maxPageSize:50,maxAuditEntries:500};
const SEATS={operator:null,dot:"dot",grok:"grok",claude:"claude"};

function setup(){
 const clock={value:NOW},registry=createSyntheticGrantRegistry(),contexts=createSyntheticContextSource(),known={},who={};
 for(const [name,seat] of Object.entries(SEATS)){
  known[name]=registry.add({...HERE,grantRef:"grant-syn-"+name,kind:seat?"agent":"operator",seat,expiresAt:NOW+HOUR});
  who[name]=contexts.bind(known[name].grantRef);
 }
 const options={...HERE,registry,contexts,now:()=>clock.value,limits:LIMITS,enabled:true};
 return {clock,registry,contexts,known,who,options,bridge:createOfficeAuthTaskFixture(options)};
}
const rejects=(promise,code="E_FORBIDDEN",status=403)=>assert.rejects(promise,{code,status});
const write=(type,expectedVersion,payload={},taskId="task-claude")=>({schema:"ai-office.write.v1",synthetic:true,taskId,attempt:1,eventId:`${taskId}-${expectedVersion}`,expectedVersion,type,payload});
const created=assignee=>({title:"Synthetic menu",assignee,acceptance:[{id:"ac-1",check:"Three columns",evidence:"Inline list"}],dependsOn:[]});
const progress={done:"a",current:"b",nextCheckpoint:"c"};
const mainState=bridge=>Object.fromEntries(Object.entries(bridge.snapshot()).filter(([key])=>!key.includes(":audit")));
/** Dot creates a task for claude, who takes it to in_progress. */
async function started({bridge,who}){
 await bridge.write(who.dot,write("task.created",0,created("claude")));
 await bridge.write(who.claude,write("task.acknowledged",1));
 await bridge.write(who.claude,write("task.started",2));
}
const everything=(bridge,context)=>[
 bridge.write(context,write("progress.posted",3,progress)),bridge.readTask(context,{taskId:"task-claude"}),
 bridge.readEvent(context,{taskId:"task-claude",attempt:1,eventId:"task-claude-0"}),
 bridge.readInbox(context,{cursor:null,limit:5}),bridge.ackInbox(context,{ackCursor:"ack_unknown"})
];

test("the bridge is off by default and only accepts a synthetic test room",async()=>{
 const {options,who}=setup();
 const unread={get(){throw Error("Disabled bridge read a grant")}};
 for(const enabled of [undefined,false,"true",1]){
  const bridge=createOfficeAuthTaskFixture({...options,registry:unread,enabled});
  for(const call of everything(bridge,who.claude))await rejects(call,"E_FEATURE_DISABLED");
  assert.deepEqual(bridge.snapshot(),{});
 }
 for(const bad of [{environment:"production"},{officeId:"office-a"},{roomId:"synthetic-v1"},{roomId:undefined}])
  assert.throws(()=>createOfficeAuthTaskFixture({...options,...bad}),TypeError);
});

test("events record the actor of the trusted context",async()=>{
 const env=setup(),{bridge,who}=env;
 await started(env);
 await bridge.write(who.claude,write("task.reported",3,{checklist:[{criterionId:"ac-1",selfReported:"pass",inlineEvidence:"a, b, c"}],limitations:[]}));
 const {event,task}=await bridge.write(who.operator,write("task.verified",4,{schema:"ai-office.verification.v1",synthetic:true,reportEventId:"task-claude-3",checks:[{criterionId:"ac-1",result:"pass",method:"compare"}]}));
 assert.equal(task.state,"verified");
 assert.deepEqual(event.actor,{kind:"operator",seat:null,grantRef:"grant-syn-operator"});
});

test("another seat cannot read, write or ACK a lead's work",async()=>{
 const env=setup(),{bridge,who}=env;
 await started(env);
 const before=mainState(bridge);
 await rejects(bridge.readTask(who.grok,{taskId:"task-claude"}));
 await rejects(bridge.readTask(who.grok,{taskId:"task-missing"}));
 await rejects(bridge.readEvent(who.grok,{taskId:"task-claude",attempt:1,eventId:"task-claude-0"}));
 await rejects(bridge.write(who.grok,write("progress.posted",3,progress)));
 await rejects(bridge.write(who.grok,write("task.blocked",3,{reason:"r",needs:"n"})));
 // Replaying the owner's own request does not return the owner's result.
 await rejects(bridge.write(who.grok,write("task.started",2)));
 assert.deepEqual(mainState(bridge),before);
 assert.deepEqual((await bridge.readInbox(who.grok,{cursor:null,limit:5})).items,[]);
 const {items:[item]}=await bridge.readInbox(who.claude,{cursor:null,limit:5});
 for(const name of ["grok","dot","operator"])await rejects(bridge.ackInbox(who[name],{ackCursor:item.ackCursor}),"E_CURSOR_REJECTED");
 assert.equal((await bridge.ackInbox(who.claude,{ackCursor:item.ackCursor})).advanced,true);
});

test("Dot cannot borrow the operator inbox or identity",async()=>{
 const env=setup(),{bridge,who,known}=env;
 await bridge.write(who.dot,write("task.created",0,created("claude")));
 await bridge.write(who.claude,write("question.asked",1,{to:"operator",text:"Synthetic?",blocking:false}));
 const {items:[item]}=await bridge.readInbox(who.operator,{cursor:null,limit:5});
 await rejects(bridge.ackInbox(who.dot,{ackCursor:item.ackCursor}),"E_CURSOR_REJECTED");
 for(const claim of [known.operator,{...known.dot,kind:"operator",seat:null}])
  await rejects(bridge.ackInbox(claim,{ackCursor:item.ackCursor}));
 const {event}=await bridge.write(who.dot,write("next_step.set",2,{action:"a",owner:"claude",trigger:"t"}));
 assert.equal(event.actor.seat,"dot");
});

test("claims, legacy grants and foreign contexts never reach S1",async()=>{
 const {bridge,who,known,contexts,registry}=setup();
 const legacy={userId:"1",seat:"claude",grantId:"00000000-0000-4000-8000-000000000001",approvedAt:NOW,scopes:["room:read","room:submit"]};
 const other=contexts.bind(registry.add({...known.claude,roomId:"room-syn-b",grantRef:"grant-syn-b",expiresAt:NOW+HOUR}).grantRef);
 for(const context of [undefined,legacy,known.claude,{...who.claude},other,contexts.bind("grant-syn-unknown"),createSyntheticContextSource().bind("grant-syn-claude")])
  for(const call of everything(bridge,context))await rejects(call);
 assert.deepEqual(bridge.snapshot(),{});
});

test("rooms of one office share no tasks or grants",async()=>{
 const env=setup(),{who,options,registry,contexts,known}=env;
 await started(env);
 const second=createOfficeAuthTaskFixture({...options,roomId:"room-syn-b"});
 for(const call of everything(second,who.dot))await rejects(call);
 const dot=contexts.bind(registry.add({...known.dot,roomId:"room-syn-b",grantRef:"grant-syn-b-dot",expiresAt:NOW+HOUR}).grantRef);
 await rejects(second.readTask(dot,{taskId:"task-claude"}),"E_TASK_NOT_FOUND",404);
 await rejects(env.bridge.readTask(dot,{taskId:"task-claude"}));
});

test("revocation and expiry also stop calls that were already admitted",async()=>{
 for(const [name,stop] of [["revoke",env=>env.registry.revoke("grant-syn-claude")],["expire",env=>{env.clock.value=NOW+HOUR}]]){
  const env=setup(),{bridge,who}=env;
  await started(env);
  const before=mainState(bridge);
  // Admitted here; stopped before the S1 transaction runs.
  const pending=everything(bridge,who.claude).map(call=>rejects(call));
  stop(env);
  await Promise.all(pending);
  for(const call of everything(bridge,who.claude))await rejects(call);
  assert.deepEqual(mainState(bridge),before,name);
 }
});

test("forged actor, seq, version and partition fields change nothing",async()=>{
 const env=setup(),{bridge,who}=env;
 await started(env);
 const before=bridge.snapshot();
 for(const field of ["actor","seq","version","committedAt","roomId","officeId","grantRef"]){
  await rejects(bridge.write(who.claude,{...write("progress.posted",3,progress),[field]:1}),"E_INVALID_REQUEST",400);
  await rejects(bridge.readTask(who.claude,{taskId:"task-claude",[field]:1}),"E_INVALID_REQUEST",400);
 }
 for(const field of ["actor","seq","version","committedAt"])
  await rejects(bridge.write(who.claude,write("progress.posted",3,{...progress,[field]:1})),"E_INVALID_REQUEST",400);
 assert.deepEqual(bridge.snapshot(),before);
});
