import test from "node:test";
import assert from "node:assert/strict";
import {createOfficeAuthFixture,createSyntheticGrantRegistry,createSyntheticContextSource,EVENT_ROLES} from "../src/office-auth-fixture.mjs";
import {EVENT_TYPES} from "../src/office-task-model.mjs";
import {SCOPES,newState,execute,operator} from "../src/core.mjs";

// Synthetic values only.
const NOW=Date.parse("2030-01-01T00:00:00Z"),HOUR=3600000;
const HERE={environment:"test",officeId:"office-syn-a",roomId:"room-syn-a"};
const SEATS={operator:null,dot:"dot",grok:"grok",claude:"claude"};
const grant=(name,extra={})=>({...HERE,grantRef:"grant-syn-"+name,kind:SEATS[name]?"agent":"operator",seat:SEATS[name],expiresAt:NOW+HOUR,...extra});

function setup(options={}){
 const clock={value:NOW},registry=createSyntheticGrantRegistry(),contexts=createSyntheticContextSource(),known={},who={};
 for(const name of Object.keys(SEATS)){known[name]=registry.add(grant(name));who[name]=contexts.bind(known[name].grantRef)}
 const gate=createOfficeAuthFixture({...HERE,registry,contexts,now:()=>clock.value,enabled:true,...options});
 return {clock,registry,contexts,known,who,gate};
}
const denies=(work,code="E_FORBIDDEN",status=403)=>assert.throws(work,{name:"OfficeAuthError",code,status});
const write=(type="progress.posted",extra={})=>({schema:"ai-office.write.v1",synthetic:true,taskId:"task-syn-1",attempt:1,eventId:"evt-syn-1",expectedVersion:0,type,payload:{},...extra});
const VALID={write:write(),readTask:{taskId:"task-syn-1"},readEvent:{taskId:"task-syn-1",attempt:1,eventId:"evt-syn-1"},readInbox:{cursor:null,limit:1}};
/** Every operation a principal could try, including a cursor it did not earn. */
const attempts=(gate,principal)=>[
 ...Object.entries(VALID).map(([operation,request])=>()=>gate.authorize(principal,operation,request)),
 ()=>gate.authorize(principal,"ackInbox",{ackCursor:"ack_unknown"}),
 ()=>gate.issueCursor(principal,"ack")
];

test("feature flag is off unless it is exactly true",()=>{
 const registry={get(){throw Error("Disabled gate read a grant")}},now=()=>{throw Error("Disabled gate read the clock")};
 const contexts={resolve(){throw Error("Disabled gate read a context")}};
 for(const options of [{},{enabled:false},{enabled:"true"},{enabled:1}]){
  const gate=createOfficeAuthFixture({...HERE,registry,contexts,now,...options});
  for(const work of attempts(gate,{}))denies(work,"E_FEATURE_DISABLED");
 }
});

test("legacy room:read and room:submit grants get 403 and are never upgraded",()=>{
 const {gate,registry,contexts,known}=setup();
 // A real, operator-approved meeting grant for a seat that also has an office grant.
 const legacy={userId:"1",seat:"claude",grantId:"00000000-0000-4000-8000-000000000001",approvedAt:NOW,scopes:[...SCOPES]};
 const state=newState();
 operator(state,"open",{},NOW);execute(state,"request_access",legacy,{},NOW);operator(state,"approve",{grantId:legacy.grantId},NOW);
 execute(state,"get_packet",legacy,{},NOW);
 const cases=[legacy,{...legacy,scopes:["room:read"]},{...legacy,scopes:["room:submit"]},
  {...HERE,grantRef:legacy.grantId,kind:"agent",seat:"claude"},
  {...known.claude,scopes:[...SCOPES]},{...legacy,...known.claude}];
 for(const principal of cases)for(const work of attempts(gate,principal))denies(work);
 denies(()=>contexts.bind(legacy.grantId));
 assert.throws(()=>registry.add(legacy),TypeError);
 assert.throws(()=>registry.add({...grant("claude",{grantRef:"grant-syn-old"}),scopes:[...SCOPES]}),TypeError);
});

test("knowing another seat's grant reference and fields gives no identity",()=>{
 const {gate,who,known}=setup(),elsewhere=createSyntheticContextSource();
 for(const [name,descriptor] of Object.entries(known)){
  const context=who[name];
  assert(Object.isFrozen(context));assert.deepEqual(Reflect.ownKeys(context),[]);
  const forged=[undefined,null,descriptor.grantRef,descriptor,JSON.parse(JSON.stringify(descriptor)),{},{...context},
   structuredClone({...context}),Object.create(context),new Proxy(context,{}),elsewhere.bind(descriptor.grantRef),
   {context},{...descriptor,context}];
  for(const value of forged)for(const work of attempts(gate,value))denies(work);
 }
 // Request JSON cannot name an identity either.
 for(const extra of [{grantRef:known.operator.grantRef},{kind:"operator"},{seat:"claude"},{context:{}}])
  denies(()=>gate.authorize(who.dot,"readTask",{...VALID.readTask,...extra}),"E_INVALID_REQUEST",400);
});

test("a malformed grant reference is refused before the registry is read",()=>{
 const {contexts,registry,who,gate}=setup();
 let reads=0;
 const spy={get(ref){reads++;return registry.get(ref)}};
 const coercible={toString:()=>"grant-syn-claude"};
 for(const ref of [undefined,null,7,"","grant-syn-","claude","grant-syn-a:b","grant-syn-a/b","grant-syn-a\n"," grant-syn-claude",
  "grant-syn-"+"a".repeat(200),["grant-syn-claude"],coercible]){
  denies(()=>contexts.bind(ref));denies(()=>registry.get(ref));
  const bad=createOfficeAuthFixture({...HERE,registry:spy,contexts:{resolve:()=>ref},now:()=>NOW,enabled:true});
  for(const work of attempts(bad,{}))denies(work);
  const revoke=()=>gate.authorize(who.operator,"revokeGrant",{grantRef:ref});
  // Values JSON cannot carry are refused earlier, as an invalid request.
  if(ref===undefined||ref===coercible)denies(revoke,"E_INVALID_REQUEST",400);else denies(revoke);
 }
 assert.equal(reads,0);
});

test("role lists cannot be changed by a caller",()=>{
 const {gate,who}=setup();
 assert(Object.isFrozen(EVENT_ROLES));
 for(const roles of Object.values(EVENT_ROLES)){
  for(const change of [()=>roles.push("grok"),()=>roles.splice(0,1),()=>{roles[0]="claude"},()=>{roles.length=0}])assert.throws(change,TypeError);
 }
 assert.throws(()=>{EVENT_ROLES["task.verified"]=["claude"]},TypeError);
 denies(()=>gate.authorize(who.claude,"write",write("task.verified")));
});

test("grants cannot cross environment, office or room",()=>{
 const {gate,registry,contexts,who}=setup();
 for(const [field,other] of [["environment","production"],["officeId","office-syn-b"],["roomId","room-syn-b"]]){
  const foreign=contexts.bind(registry.add(grant("dot",{grantRef:"grant-syn-other-"+field,[field]:other})).grantRef);
  const elsewhere=createOfficeAuthFixture({...HERE,[field]:other,registry,contexts,now:()=>NOW,enabled:true});
  assert.equal(elsewhere.authorize(foreign,"readTask",VALID.readTask).recipient,"dot");
  for(const work of attempts(gate,foreign))denies(work);
  for(const work of attempts(elsewhere,who.dot))denies(work);
  denies(()=>gate.authorize(who.dot,"readTask",{...VALID.readTask,[field]:other}),"E_INVALID_REQUEST",400);
 }
});

test("revoked and expired grants lose read, write and ACK at once",()=>{
 const {gate,registry,known,who,clock}=setup();
 const cursor=gate.issueCursor(who.grok,"ack");
 gate.authorize(who.grok,"ackInbox",{ackCursor:cursor});
 registry.revoke(known.grok.grantRef);
 for(const work of attempts(gate,who.grok))denies(work);
 denies(()=>gate.authorize(who.grok,"ackInbox",{ackCursor:cursor}));
 // A grant reference cannot be re-added to undo revocation or extend its expiry.
 assert.throws(()=>registry.add(grant("grok",{expiresAt:NOW+2*HOUR})),TypeError);
 clock.value=NOW+HOUR-1;gate.authorize(who.claude,"readTask",VALID.readTask);
 for(const time of [NOW+HOUR,NOW+HOUR+1,NaN,undefined]){
  clock.value=time;
  for(const work of attempts(gate,who.claude))denies(work);
 }
});

test("operator, Dot and lead principals stay separate",()=>{
 const {gate,known,who}=setup();
 for(const [name,principal] of Object.entries(who)){
  const identity=gate.authorize(principal,"readTask",VALID.readTask);
  assert.deepEqual(identity.actor,{kind:known[name].kind,seat:known[name].seat,grantRef:known[name].grantRef});
  assert.equal(identity.recipient,name);
 }
 for(const [operation,request] of [["approveScope",{subjectRef:"plan-syn-1"}],["decidePurchase",{subjectRef:"buy-syn-1"}],["revokeGrant",{grantRef:"grant-syn-grok"}]]){
  gate.authorize(who.operator,operation,request);
  for(const name of ["dot","grok","claude"])denies(()=>gate.authorize(who[name],operation,request));
 }
 // Neither host can borrow the other's grant or relabel its own.
 for(const principal of [{...known.dot,kind:"operator",seat:null},{...known.operator,kind:"agent",seat:"dot"},
  {...known.dot,grantRef:known.operator.grantRef},{...known.operator,grantRef:known.dot.grantRef}])
  for(const work of attempts(gate,principal))denies(work);
 assert.deepEqual(Object.keys(EVENT_ROLES).sort(),[...EVENT_TYPES].sort());
 for(const [type,roles] of Object.entries(EVENT_ROLES))for(const [name,principal] of Object.entries(who)){
  const work=()=>gate.authorize(principal,"write",write(type));
  if(roles.includes(name))assert.equal(work().recipient,name);else denies(work);
 }
});

test("a cursor never grants access and stays with its recipient",()=>{
 const {gate,who,known,registry}=setup();
 for(const owner of Object.keys(SEATS))for(const [kind,operation,field,extra] of [["ack","ackInbox","ackCursor",{}],["page","readInbox","cursor",{limit:1}]]){
  const cursor=gate.issueCursor(who[owner],kind),request={[field]:cursor,...extra};
  gate.authorize(who[owner],operation,request);
  for(const other of Object.keys(SEATS))if(other!==owner)denies(()=>gate.authorize(who[other],operation,request),"E_CURSOR_REJECTED");
  for(const principal of [cursor,null,{[field]:cursor},{...known[owner],[field]:cursor},{...known[owner],grantRef:cursor}])
   denies(()=>gate.authorize(principal,operation,request));
  denies(()=>gate.authorize(who[owner],operation,{...request,[field]:cursor+"x"}),"E_CURSOR_REJECTED");
  denies(()=>gate.authorize(who[owner],"readTask",{...VALID.readTask,[field]:cursor}),"E_INVALID_REQUEST",400);
 }
 const ack=gate.issueCursor(who.dot,"ack"),page=gate.issueCursor(who.dot,"page");
 denies(()=>gate.authorize(who.dot,"ackInbox",{ackCursor:page}),"E_CURSOR_REJECTED");
 denies(()=>gate.authorize(who.dot,"readInbox",{cursor:ack,limit:1}),"E_CURSOR_REJECTED");
 registry.revoke(known.dot.grantRef);
 denies(()=>gate.authorize(who.dot,"ackInbox",{ackCursor:ack}));
});

test("client supplied actor, seq, version and committedAt are always rejected",()=>{
 const {gate,who}=setup();
 const bad=(operation,request,principal=who.operator)=>denies(()=>gate.authorize(principal,operation,request),"E_INVALID_REQUEST",400);
 for(const field of ["actor","seq","version","committedAt"]){
  for(const value of [1,null,undefined,{kind:"operator"}]){
   for(const [operation,request] of Object.entries(VALID))bad(operation,{...request,[field]:value});
   bad("write",write("next_step.set",{payload:{[field]:value}}));
   bad("write",write("next_step.set",{payload:{items:[{[field]:value}]}}));
  }
  bad("write",Object.defineProperty(write("next_step.set"),field,{value:1}));
 }
 const getter=Object.defineProperty(write("next_step.set"),"payload",{enumerable:true,get(){throw Error("Accessor ran")}});
 for(const request of [getter,write("constructor"),write("next_step.set",{synthetic:false}),null])bad("write",request);
 bad("constructor",{});
});
