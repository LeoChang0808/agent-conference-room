// Install Playwright in the ignored data directory to run these browser tests.
// npm install --prefix data/browser-tools --no-save --package-lock=false playwright
// data/browser-tools/node_modules/.bin/playwright install chromium
// NODE_PATH="$PWD/data/browser-tools/node_modules" node --test test_office_browser.mjs
// Set OFFICE_BROWSER_CHANNEL=chrome to use installed Chrome or set
// OFFICE_SCREENSHOTS to an output directory to save the viewport evidence.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const require=createRequire(import.meta.url);
const {chromium,devices}=require("playwright");
const {atmosphereAt}=require("./office_motion");
const repo=fileURLToPath(new URL(".",import.meta.url));
const screenshots=process.env.OFFICE_SCREENSHOTS;
const scene=".room-scene > svg";
const near="#office-clear-cloud-near";
const far="#office-clear-cloud-far";
const shadow='[filter="url(#softShadow)"]';
const second="#office-clock-second";
const sun="#office-sun";
const avatar="#avatar-GPT";
let browser,server,base,tmp;

process.env.TZ="UTC";
function weatherDate(month,hour,weather){
  for(let day=1;day<=28;day++){
    const date=new Date(2026,month,day,hour);
    if(atmosphereAt(date).weather===weather)return date;
  }
  throw Error("Missing test weather slot");
}
// Sample within the clear slot when both independent cloud paths are in view.
const clearDate=weatherDate(6,12,"clear");
clearDate.setUTCMinutes(4,47);

before(async()=>{
  tmp=await mkdtemp(join(tmpdir(),"tri-agent-office-test-"));
  server=spawn("python3",["app.py","--profile","test","--port","0","--data",join(tmp,"rooms.json")],{cwd:repo,stdio:["ignore","pipe","inherit"],env:{...process.env,PYTHONDONTWRITEBYTECODE:"1"}});
  base=await new Promise((resolve,reject)=>{
    server.once("error",reject);
    server.once("exit",code=>reject(Error("Local server exited: "+code)));
    const lines=createInterface({input:server.stdout});
    lines.on("line",line=>{
      const found=line.match(/http:\/\/127\.0\.0\.1:\d+/);
      if(found)resolve(found[0]);
    });
  });
  browser=await chromium.launch({channel:process.env.OFFICE_BROWSER_CHANNEL});
  if(screenshots)await mkdir(screenshots,{recursive:true});
});
after(async()=>{
  await browser?.close();
  if(server&&server.exitCode===null&&server.signalCode===null){
    await new Promise(resolve=>{server.once("exit",resolve);server.kill()});
  }
  if(tmp)await rm(tmp,{recursive:true,force:true});
});

async function openRoom(t,options={}){
  const context=await browser.newContext({timezoneId:"UTC",...options});
  t.after(()=>context.close());
  const requests={details:0,catalog:0,phase:"proposal",external:[]};
  await context.route("**/*",async route=>{
    const url=new URL(route.request().url());
    if(url.origin!==base){
      requests.external.push(url.origin);
      return route.abort();
    }
    // Use the built-in vector fallback without loading a private local portrait.
    if(url.pathname==="/avatars/dot.png"){
      return route.fulfill({contentType:"image/gif",body:Buffer.from(
        "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7","base64"
      )});
    }
    if(url.pathname==="/connections")return route.fulfill({json:[]});
    if(url.pathname==="/cloud-details"){
      requests.details++;
      return route.fulfill({json:{
        source:"cloudflare",profile:"test",environment:"test",available:true,open:true,
        room:"synthetic-v1",topic:"Synthetic weather verification",phase:requests.phase,
        checked_at:clearDate.toISOString(),total:0,counts:{proposal:0,review:0,revision:0},
        rounds:{proposal:{},review:{},revision:{}},
        seats:{dot:"approved",claude:"pending",grok:"not_requested"}
      }});
    }
    if(url.pathname==="/cloud/catalog"){
      requests.catalog++;
      return route.fulfill({json:{available:true,write_enabled:false,rooms:[
        {room:"synthetic-v1",topic:"Synthetic weather verification",total:0}
      ]}});
    }
    return route.continue();
  });
  const page=await context.newPage();
  const errors=[];
  page.on("pageerror",error=>errors.push(error.message));
  t.after(()=>{assert.deepEqual(errors,[]);assert.deepEqual(requests.external,[])});
  await page.clock.install({time:clearDate});
  await page.clock.pauseAt(new Date(clearDate.getTime()+1000));
  await page.goto(base);
  await ready(page);
  return {page,requests};
}

async function ready(page){
  await page.locator('#meeting-source[data-source="cloud"]').waitFor();
  await page.locator('#cloud-refresh[aria-busy="false"]').waitFor();
}
async function css(page,selector,property){
  return page.locator(selector).first().evaluate((el,name)=>getComputedStyle(el).getPropertyValue(name),property);
}
async function assertSceneControls(page){
  const geometry=await page.locator(".room-scene").evaluate(el=>{
    const scene=el.getBoundingClientRect();
    const lite=el.querySelector("#office-lite").getBoundingClientRect();
    const refresh=el.querySelector("#cloud-refresh").getBoundingClientRect();
    return {fits:lite.left>=scene.left&&refresh.right<=scene.right,distinct:lite.right<refresh.left,visible:lite.width>0&&refresh.width>0};
  });
  assert.deepEqual(geometry,{fits:true,distinct:true,visible:true});
}
async function assertCloudProjection(page,t,mode){
  const samples=await page.locator(".office-clear-cloud").evaluateAll(clouds=>clouds.map(cloud=>{
    const windowPlane=cloud.closest("[clip-path]");
    const path=cloud.querySelector("path");
    const slope=(first,last)=>(last.y-first.y)/(last.x-first.x);
    const windowMatrix=windowPlane.getScreenCTM();
    const windowSlope=slope(
      new DOMPoint(0,0).matrixTransform(windowMatrix),
      new DOMPoint(100,0).matrixTransform(windowMatrix)
    );
    const bounds=path.getBBox();
    const bottom=bounds.y+bounds.height;
    const base=[];
    for(let distance=0;distance<path.getTotalLength();distance++){
      const point=path.getPointAtLength(distance);
      if(Math.abs(point.y-bottom)<.001)base.push(point);
    }
    const left=base.reduce((a,b)=>a.x<b.x?a:b);
    const right=base.reduce((a,b)=>a.x>b.x?a:b);
    const shapeMatrix=path.getScreenCTM();
    const shapeSlope=slope(left.matrixTransform(shapeMatrix),right.matrixTransform(shapeMatrix));
    const animations=cloud.getAnimations();
    let driftSlope=null;
    if(animations.length){
      const animation=animations[0];
      const previous=animation.currentTime;
      const {delay,duration}=animation.effect.getTiming();
      // Sample mid-loop without crossing the loop seam or disturbing its timing.
      animation.effect.updateTiming({delay:0});
      const position=progress=>{
        animation.currentTime=duration*progress;
        const {e:x,f:y}=cloud.getScreenCTM();
        return {x,y};
      };
      driftSlope=slope(position(.30),position(.76));
      animation.effect.updateTiming({delay});
      animation.currentTime=previous;
    }
    return {windowSlope,shapeSlope,driftSlope,width:right.x-left.x,height:bounds.height,animations:animations.length};
  }));
  assert.equal(samples.length,2);
  for(const sample of samples){
    assert(sample.width>=40&&sample.height>=34,"rounded cloud retains a full-height silhouette and visible base");
    assert(Math.abs(sample.windowSlope-.508108)<.0005);
    assert(Math.abs(sample.shapeSlope-sample.windowSlope)<.0005);
    if(mode==="standard"){
      assert.equal(sample.animations,1);
      assert(Math.abs(sample.driftSlope-sample.windowSlope)<.0005);
    }else{
      assert.equal(sample.animations,0);
      assert.equal(sample.driftSlope,null);
    }
  }
  t.diagnostic(mode+" cloud projection "+JSON.stringify(samples));
}
async function capture(page,name){
  if(screenshots)await page.screenshot({path:join(screenshots,name+".png")});
}
async function setTime(page,date,weather){
  await page.clock.setSystemTime(date);
  await page.clock.runFor(1100);
  assert.equal(await page.locator(scene).getAttribute("data-office-weather"),weather);
}
async function setHidden(page,hidden){
  // Trigger the same browser event used for a background tab while keeping
  // headless Chromium's page controllable by the test runner.
  await page.evaluate(value=>{
    Object.defineProperty(document,"hidden",{configurable:true,value});
    document.dispatchEvent(new Event("visibilitychange"));
  },hidden);
}

test("desktop: clear clouds drift independently, stay in phase across reload, and preserve weather layers",async t=>{
  const {page}=await openRoom(t,{viewport:{width:1440,height:1030}});
  assert.equal(await page.locator(scene).getAttribute("data-office-season"),"summer");
  assert.equal(await page.locator(scene).getAttribute("data-office-weather"),"clear");
  assert.equal(await css(page,near,"animation-name"),"officeCloudDrift");
  assert.notEqual(await css(page,near,"animation-duration"),await css(page,far,"animation-duration"));
  await assertCloudProjection(page,t,"standard");
  const animOffset=async()=>parseFloat(await css(page,near,"animation-delay"));
  const offset=await animOffset();
  assert(offset<0);
  const middaySun=await page.locator(sun).getAttribute("transform");
  await page.reload();
  await ready(page);
  assert(Math.abs(await animOffset()-offset)<10,"reload keeps the cloud on the same loop phase");
  assert.equal(await page.locator(sun).getAttribute("transform"),middaySun);

  assert.equal(await page.getByRole("button",{name:"精簡模式",exact:true}).getAttribute("title"),"減少場景動畫與視覺效果");
  await assertSceneControls(page);
  await capture(page,"desktop-zh-clear");
  await page.getByRole("button",{name:"EN",exact:true}).click();
  assert.equal(await page.getByRole("button",{name:"Lite mode",exact:true}).getAttribute("title"),"Reduce scene motion and visual effects");
  await assertSceneControls(page);
  await capture(page,"desktop-en-clear");
  const desktopLite=page.getByRole("button",{name:"Lite mode",exact:true});
  await desktopLite.click();
  await assertCloudProjection(page,t,"lite");
  await capture(page,"desktop-en-lite");
  await desktopLite.click();

  await setTime(page,new Date(clearDate.getTime()+2*3600000),"clear");
  assert.notEqual(await page.locator(sun).getAttribute("transform"),middaySun);
  await setTime(page,weatherDate(6,12,"cloudy"),"cloudy");
  assert.equal(await css(page,"#office-clear-clouds","display"),"none");
  assert.equal(await page.locator("#office-clouds").getAttribute("opacity"),"0.850");
  await setTime(page,weatherDate(6,12,"rain"),"rain");
  assert.equal(await css(page,"#office-rain-motion","animation-name"),"officeRain");
  await setTime(page,weatherDate(0,12,"snow"),"snow");
  assert.equal(await css(page,"#office-snow-motion","animation-name"),"officeSnow");
  await page.getByRole("button",{name:"Lite mode",exact:true}).click();
  assert.equal(await css(page,"#office-snow-motion","animation-name"),"none");
  assert.equal(await page.locator("#office-snow").getAttribute("opacity"),"1.000");
  await setTime(page,weatherDate(6,12,"rain"),"rain");
  assert.equal(await css(page,"#office-rain-motion","animation-name"),"none");
  assert.equal(await page.locator("#office-rain").getAttribute("opacity"),"0.840");
});

test("mobile: lite toggle survives reload and clock, manual refresh and 30-second polling stay live",async t=>{
  const {page,requests}=await openRoom(t,{...devices["iPhone 13"],defaultBrowserType:"chromium"});
  const lite=page.getByRole("button",{name:"精簡模式",exact:true});
  assert.equal(await lite.getAttribute("aria-pressed"),"false");
  const infiniteAnimations=()=>page.locator(scene).evaluate(svg=>
    svg.getAnimations({subtree:true}).filter(anim=>anim.effect.getTiming().iterations===Infinity).length
  );
  const standardCount=await infiniteAnimations();
  await assertCloudProjection(page,t,"standard");
  await capture(page,"mobile-zh-clear");
  await lite.focus();
  await page.keyboard.press("Space");
  assert.equal(await lite.getAttribute("aria-pressed"),"true");
  assert.equal(await css(page,near,"animation-name"),"none");
  assert.equal(await css(page,".avatar-body-bob","animation-name"),"none");
  assert.equal(await css(page,shadow,"filter"),"none");
  const liteCount=await infiniteAnimations();
  await assertCloudProjection(page,t,"lite");
  assert(standardCount>=2);
  assert.equal(liteCount,0);
  t.diagnostic("Continuous scene animations: "+standardCount+" standard / "+liteCount+" lite");
  assert.equal(await page.locator(avatar).getAttribute("data-location"),"desk");
  await assertSceneControls(page);
  await capture(page,"mobile-zh-lite");
  await page.getByRole("button",{name:"EN",exact:true}).click();
  await page.reload();
  await ready(page);
  const englishLite=page.getByRole("button",{name:"Lite mode",exact:true});
  assert.equal(await englishLite.getAttribute("aria-pressed"),"true");
  assert.equal(await css(page,near,"animation-name"),"none");
  await assertSceneControls(page);
  await capture(page,"mobile-en-lite");

  const angle=await page.locator(second).getAttribute("transform");
  await page.clock.runFor(1100);
  assert.notEqual(await page.locator(second).getAttribute("transform"),angle);
  requests.phase="review";
  let before=requests.details;
  const catalogBefore=requests.catalog;
  await page.getByRole("button",{name:"Refresh",exact:true}).click();
  await ready(page);
  assert.equal(requests.details,before+1);
  assert.equal(requests.catalog,catalogBefore+1);
  assert.equal(await page.locator(avatar).getAttribute("data-location"),"conference");
  assert.equal(await page.locator("#seat-GPT").getAttribute("data-state"),"approved");
  requests.phase="revision";
  before=requests.details;
  await page.clock.fastForward(30000);
  await ready(page);
  assert.equal(requests.details,before+1);
  assert.equal(await page.locator(avatar).getAttribute("data-location"),"desk");
  await englishLite.click();
  assert.equal(await englishLite.getAttribute("aria-pressed"),"false");
  assert.equal(await css(page,near,"animation-name"),"officeCloudDrift");
});

test("OS reduced motion and background visibility control effects independently of lite",async t=>{
  const {page,requests}=await openRoom(t,{reducedMotion:"reduce"});
  const lite=page.getByRole("button",{name:"精簡模式",exact:true});
  assert.equal(await lite.getAttribute("aria-pressed"),"false");
  assert.equal(await css(page,near,"animation-name"),"none");
  assert.equal(await css(page,".avatar-body-bob","animation-name"),"none");

  await lite.click();
  await page.emulateMedia({reducedMotion:"no-preference"});
  assert.equal(await css(page,near,"animation-name"),"none");
  await page.emulateMedia({reducedMotion:"reduce"});
  await lite.click();
  assert.equal(await css(page,near,"animation-name"),"none");
  await page.emulateMedia({reducedMotion:"no-preference"});
  await page.locator(scene+'[data-office-reduced="false"]').waitFor();
  assert.equal(await css(page,near,"animation-name"),"officeCloudDrift");

  const angle=await page.locator(second).getAttribute("transform");
  const before=requests.details;
  await setHidden(page,true);
  assert.equal(await css(page,near,"animation-play-state"),"paused");
  assert.equal(await css(page,".avatar-body-bob","animation-play-state"),"paused");
  await page.clock.fastForward(31000);
  assert.equal(await page.locator(second).getAttribute("transform"),angle);
  assert.equal(requests.details,before);
  await setHidden(page,false);
  await ready(page);
  assert.notEqual(await page.locator(second).getAttribute("transform"),angle);
  assert.equal(requests.details,before+1);
  assert.equal(await css(page,near,"animation-play-state"),"running");
});
