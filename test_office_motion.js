"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const M=require("./office_motion");
const route=[[3.47,3.39],[3.47,4.46],[2.80,5.12],[2.78,6.56],[3.21,6.97]];
const step=(track,start,count)=>{for(let i=0;i<count;i++)track.advance(.016,start+i*16);return start+count*16};
test("actual phases map explicitly to destinations, never presence",()=>{
 assert.equal(M.phaseDestination("proposal"),"desk");
 assert.equal(M.phaseDestination("review"),"conference");
 assert.equal(M.phaseDestination("revision"),"desk");
 for(const phase of ["closed","awaiting_human","decision",null,"unknown"])assert.equal(M.phaseDestination(phase),null);
});
test("walk travels intermediate route, no teleport, repeat poll unchanged",()=>{
 const t=new M.Track(route,0),start=t.current();
 t.setPhase("review",0,false);assert.equal(t.location,"desk");assert(t.needsMotion);
 let now=step(t,0,45);
 assert.equal(t.location,"aisle");assert(t.progress>0);assert.notDeepEqual(t.current(),start);
 const progress=t.progress,delay=t.delayUntil;
 t.setPhase("review",now,false);assert.equal(t.progress,progress);assert.equal(t.delayUntil,delay);
 now=step(t,now,500);
 assert.equal(t.location,"conference");assert(!t.needsMotion);assert.equal(t.behavior,"discussion");
 assert.deepEqual(t.current(),M.project(route[route.length-1]));
 t.setPhase("revision",now,false);assert.equal(t.location,"conference");
 now=step(t,now,30);assert.equal(t.location,"aisle");
 step(t,now,500);assert.equal(t.location,"desk");assert.equal(t.behavior,"desk");
});
test("stagger, reversals, unknown freeze and accessibility",()=>{
 const t=new M.Track(route,2);t.setPhase("review",0,false);
 step(t,0,25);assert.equal(t.progress,0);
 let now=step(t,450,40);assert(t.progress>0);
 let prior=t.current();t.setPhase("proposal",now,false);assert.deepEqual(t.current(),prior);
 now=step(t,now,10);assert(t.needsMotion);
 t.setPhase(null,now,false);prior=t.current();step(t,now,100);
 assert.deepEqual(t.current(),prior);assert.equal(t.behavior,"idle");
 t.setPhase("review",now,true);assert.equal(t.location,"conference");assert(!t.needsMotion);
 t.setPhase("revision",now,true);assert.equal(t.location,"desk");assert(!t.needsMotion);
});
