import test from "node:test";
import assert from "node:assert/strict";
import {newState,execute,operator,PHASES,SEATS,ROOM_ID} from "../src/core.mjs";
const NOW=Date.now();
const p=(seat,index)=>({seat,grantId:`00000000-0000-0000-0000-${String(index).padStart(12,"0")}`,userId:"12345",approvedAt:NOW,scopes:["room:read","room:submit"]});
function fixture(){
 const s=newState();operator(s,"open",{},NOW);
 const subjects=SEATS.map((a,i)=>p(a,i+1));
 for(const q of subjects){execute(s,"request_access",q,{},NOW);operator(s,"approve",{grantId:q.grantId},NOW);}
 return {s,subjects};
}
test("closed by default, pending not allowed, operator approval + scope",()=>{
 const s=newState(),a=p("dot",1);
 assert.throws(()=>execute(s,"request_access",a,{},NOW),/not open/);
 operator(s,"open",{},NOW);
 assert.equal(execute(s,"request_access",a,{},NOW).status,"pending");
 assert.throws(()=>execute(s,"get_packet",a,{},NOW),/not operator-approved/);
 operator(s,"approve",{grantId:a.grantId},NOW);
 assert.equal(execute(s,"get_packet",a,{},NOW).seat,"dot");
 assert.throws(()=>execute(s,"submit",{...a,scopes:["room:read"]},{roomId:ROOM_ID,phase:"proposal",text:"fake"},NOW),/Missing scope/);
});
test("nine submissions; no same-round visibility; no human approval tool",()=>{
 const {s,subjects}=fixture();
 for(let i=0;i<PHASES.length;i++){
  const phase=PHASES[i];for(const q of subjects){
   const packet=execute(s,"get_packet",q,{},NOW);
   assert.equal(packet.phase,phase);
   assert.equal(Object.keys(packet.previousRounds).length,i);
   assert.equal(packet.previousRounds[phase],undefined);
   execute(s,"submit",q,{roomId:ROOM_ID,phase,text:phase+" "+q.seat},NOW);
  }
 }
 assert.equal(s.phase,"awaiting_human");assert.throws(()=>execute(s,"approve",subjects[0],{},NOW));
 assert.throws(()=>execute(s,"get_packet",subjects[0],{},NOW),/not active/);
 assert.equal(Object.values(s.rounds).flatMap(Object.values).length,9);
});
test("impostor, extra identity field, wrong room, stale phase, duplicate denied",()=>{
 const {s,subjects:[a]}=fixture();
 assert.throws(()=>execute(s,"get_packet",{...a,seat:"grok"}, {},NOW),/not operator-approved/);
 assert.throws(()=>execute(s,"submit",a,{roomId:ROOM_ID,phase:"proposal",text:"x",seat:"grok"},NOW),/Invalid fields/);
 assert.throws(()=>execute(s,"submit",a,{roomId:"elsewhere",phase:"proposal",text:"x"},NOW),/Stale/);
 assert.throws(()=>execute(s,"submit",a,{roomId:ROOM_ID,phase:"review",text:"x"},NOW),/Stale/);
 execute(s,"submit",a,{roomId:ROOM_ID,phase:"proposal",text:"x"},NOW);
 assert.throws(()=>execute(s,"submit",a,{roomId:ROOM_ID,phase:"proposal",text:"y"},NOW),/already submitted/);
});
test("expiry, audit, revoke and replacement, close terminal",()=>{
 const {s,subjects:[a]}=fixture();const b=p("dot",4);
 execute(s,"request_access",b,{},NOW);
 assert.throws(()=>operator(s,"approve",{grantId:b.grantId},NOW),/already approved/);
 assert.throws(()=>execute(s,"get_packet",a,{},NOW+12*60*60*1000),/expired/);
 operator(s,"revoke",{grantId:a.grantId},NOW);
 assert.throws(()=>execute(s,"get_packet",a,{},NOW));
 operator(s,"approve",{grantId:b.grantId},NOW);
 assert.equal(execute(s,"get_packet",b,{},NOW).seat,"dot");
 assert.ok(operator(s,"export",{},NOW).audit.some(x=>x.action==="revoke"));
 operator(s,"close",{},NOW);assert.throws(()=>operator(s,"open",{},NOW));
 assert.throws(()=>execute(s,"get_packet",b,{},NOW));
});
