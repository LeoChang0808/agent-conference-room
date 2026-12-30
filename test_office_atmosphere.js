"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const A=require("./office_motion");
const local=(month,day,hour,minute=0,sec=0)=>new Date(2026,month,day,hour,minute,sec);

test("actual wall clock uses local hours/minutes/seconds, including rollover",()=>{
  assert.deepEqual(A.clockAngles(local(6,15,0)),{hour:0,minute:0,second:0});
  const a=A.clockAngles(local(6,15,13,30,15));
  assert.equal(a.hour,45.125);assert.equal(a.minute,181.5);assert.equal(a.second,90);
  assert(A.clockAngles(local(6,15,23,59,59)).hour>359);
});
test("season and local dawn/day/dusk/night animate continuous skies",()=>{
  assert.deepEqual(Array.from({length:12},(_,i)=>A.seasonOf(i)),[
    "winter","winter","spring","spring","spring","summer","summer","summer","autumn","autumn","autumn","winter"
  ]);
  const day=A.atmosphereAt(local(6,15,12),.1),night=A.atmosphereAt(local(6,15,0),.1);
  assert.equal(day.day,1);assert.equal(night.day,0);
  assert.equal(day.sunOpacity,1);assert.equal(night.sunOpacity,0);
  assert.equal(day.moonOpacity,0);assert.equal(night.moonOpacity,1);
  assert.notDeepEqual(day.sky,night.sky);
  for(const hour of [5.5,19.5]){
    const t=A.atmosphereAt(local(6,15,Math.floor(hour),(hour%1)*60),.1);
    assert(t.day>.4&&t.day<.6);assert.notDeepEqual(t.sky,day.sky);assert.notDeepEqual(t.sky,night.sky);
  }
  assert(A.atmosphereAt(local(6,15,18),.1).day>A.atmosphereAt(local(0,15,18),.1).day);
  assert(day.sunRadius>A.atmosphereAt(local(0,15,12),.1).sunRadius);
});
test("weather is stable within a local slot, sunny is majority, snow winter only",()=>{
  const a=local(6,15,12),b=local(6,15,15,59,59),c=local(6,15,16);
  assert.equal(A.weatherSlot(a),A.weatherSlot(b));
  assert.notEqual(A.weatherSlot(b),A.weatherSlot(c));
  assert.equal(A.atmosphereAt(a).weather,A.atmosphereAt(b).weather);
  assert.equal(A.selectWeather("winter",.99),"snow");
  assert.equal(A.selectWeather("summer",.99),"rain");
  const counts={winter:{},summer:{},spring:{},autumn:{}};
  for(let month=0;month<12;month++)for(let day=1;day<=28;day++)for(let hour=0;hour<24;hour+=4){
    const weather=A.atmosphereAt(local(month,day,hour)),n=counts[weather.season];
    n[weather.weather]=(n[weather.weather]||0)+1;
  }
  for(const [season,n] of Object.entries(counts)){
    const total=Object.values(n).reduce((a,b)=>a+b,0);
    assert(n.clear/total>.55);assert(n.cloudy>0);assert(n.rain>0);
    assert.equal(!!n.snow,season==="winter");
  }
});
test("rain and snow hide sun, attenuate daylight and snow caps differ from sunny",()=>{
  const day=A.atmosphereAt(local(0,15,12),.1),snow=A.atmosphereAt(local(0,15,12),.99);
  assert.equal(snow.weather,"snow");assert.equal(snow.sunOpacity,0);
  assert(snow.cloudOpacity>0);assert(snow.daylight<day.daylight);
  const rain=A.atmosphereAt(local(6,15,12),.99);
  assert.equal(rain.weather,"rain");assert.equal(rain.sunOpacity,0);
  assert.notDeepEqual(rain.sky,snow.sky);
});
function node(dataset={}){
  const attrs={},writes=[];
  return {dataset,attrs,writes,getAttribute:k=>attrs[k],setAttribute(k,v){attrs[k]=v;writes.push([k,v])}};
}
test("controller updates at real second, avoids repeated sky writes, pauses hidden tab and stops",()=>{
  const ids=["clock","sky-top","sky-middle","sky-bottom","stars","sun","sun-core","moon","clouds","rain","snow","clock-title","clock-hour","clock-minute","clock-second"];
  const nodes=Object.fromEntries(ids.map(id=>["#office-"+id,node()]));
  const groups={".office-city-building":[node({cityTone:"0"})],".office-city-light":[node()],".office-daylight":[node({daylight:".1"})],".office-snow-cap":[node()]};
  const svg=node();
  let date=local(6,15,13,30,15),timer=null,visibility=null;
  const doc={hidden:false,documentElement:{lang:"zh-TW"},addEventListener(e,cb){visibility=cb},removeEventListener(e,cb){assert.equal(visibility,cb);visibility=null}};
  Object.assign(svg,{querySelector:sel=>nodes[sel],querySelectorAll:sel=>groups[sel],ownerDocument:doc});
  const api=A.createAtmosphere(svg,{dateNow:()=>date,schedule:fn=>(timer=fn,fn),unschedule:id=>{if(timer===id)timer=null}});
  assert.equal(nodes["#office-clock-second"].attrs.transform,"rotate(90.00)");
  assert(nodes["#office-clock-title"].textContent.startsWith("本機時間"));
  const writes=nodes["#office-sky-top"].writes.length;
  date=local(6,15,13,30,16);timer();
  assert.equal(nodes["#office-clock-second"].attrs.transform,"rotate(96.00)");
  assert.equal(nodes["#office-sky-top"].writes.length,writes);
  doc.hidden=true;visibility();assert.equal(timer,null);
  date=local(0,15,23,10,0);doc.hidden=false;visibility();
  assert.equal(svg.attrs["data-office-season"],"winter");assert.equal(nodes["#office-clock-second"].attrs.transform,"rotate(0.00)");
  api.stop();assert.equal(timer,null);assert.equal(visibility,null);
});
