"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const M=require("./office_motion");
const route=[[3.47,3.39],[3.47,4.46],[2.80,5.12],[2.78,6.56],[3.21,6.97]];
const step=(track,start,count)=>{for(let i=0;i<count;i++)track.advance(.016,start+i*16);return start+count*16};
test("actual phases map explicitly to destinations, never presence",()=>{
 assert.equal(M.phaseDestination("proposal"),"desk");
 assert.equal(M.phaseDestination("review"),"conference");
 assert.equal(M.phaseDestination("revision"),"desk");
 for(const phase of ["idle","closed","awaiting_human","decision"])assert.equal(M.phaseDestination(phase),"lounge");
 for(const phase of [null,"unknown","unavailable"])assert.equal(M.phaseDestination(phase),null);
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

const lounge=[[3.47,4.46],[4.10,4.76],[12.42,4.76],[12.42,7.98],[11.92,7.98],[11.92,9.77],[9.65,9.77],[8.94,9.64]];
test("verified idle enters lounge through the aisle, repeated poll unchanged, unknown freezes",()=>{
 const t=new M.Track(route,0,lounge);t.setPhase("review",0,true);
 const conference=t.current();t.setPhase("idle",0,false);assert.deepEqual(t.current(),conference);
 let now=step(t,0,60);assert.equal(t.location,"aisle");
 const p=t.current(),delay=t.delayUntil;t.setPhase("awaiting_human",now,false);assert.deepEqual(t.current(),p);assert.equal(t.delayUntil,delay);
 now=step(t,now,1600);assert.equal(t.location,"lounge");assert.equal(t.behavior,"idle");assert(!t.needsMotion);assert.deepEqual(t.current(),M.project(lounge.at(-1)));
 t.setPhase("proposal",now,false);now=step(t,now,60);assert.equal(t.location,"aisle");
 const moving=t.current();t.setPhase(null,now,false);now=step(t,now,100);assert.deepEqual(t.current(),moving);assert.equal(t.behavior,"idle");
 t.setPhase("revision",now,false);now=step(t,now,1600);assert.equal(t.location,"desk");assert.equal(t.behavior,"desk");
 t.setPhase("closed",now,true);assert.equal(t.location,"lounge");assert(!t.needsMotion);
 t.setPhase("review",now,true);assert.equal(t.location,"conference");assert(!t.needsMotion);
});
test("lounge route can reverse or switch at fork without jumping, with stagger",()=>{
 const t=new M.Track(route,2,lounge);t.setPhase("idle",0,false);step(t,0,100);assert.equal(t.location,"desk");
 let now=step(t,6700,90),prior=t.current();assert.equal(t.location,"aisle");
 t.setPhase("review",now,false);assert.deepEqual(t.current(),prior);
 now=step(t,now,1600);assert.equal(t.location,"conference");
 t.setPhase("idle",now,false);now=step(t,now+6700,80);prior=t.current();t.setPhase("proposal",now,false);assert.deepEqual(t.current(),prior);
 now=step(t,now,1600);assert.equal(t.location,"desk");assert(!t.needsMotion);
});
