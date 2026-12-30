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
  const requests={details:0,catalog:0,phase:"proposal",seats:{dot:"approved",claude:"pending",grok:"not_requested"},external:[]};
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
        seats:requests.seats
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
  await page.locator('#meeting-source[data-source="cloud"]').waitFor({timeout:5000});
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
    const clip=cloud.closest('[clip-path="url(#office-window-clip)"]');
    const windowMatrix=clip.getScreenCTM();
    const glass=cloud.ownerSVGElement.querySelector("#office-window-clip rect").getBBox();
    const body=cloud.querySelector(".office-clear-cloud-body");
    const shapeMatrix=body.getScreenCTM();
    const bodyBounds=body.getBBox();
    const slope=matrix=>matrix.b/matrix.a;
    const projectedBody=windowMatrix.inverse().multiply(shapeMatrix);
    const corners=[bodyBounds.x,bodyBounds.x+bodyBounds.width].flatMap(x=>
      [bodyBounds.y,bodyBounds.y+bodyBounds.height].map(y=>new DOMPoint(x,y).matrixTransform(projectedBody))
    );
    const bounds={
      left:Math.min(...corners.map(point=>point.x)),right:Math.max(...corners.map(point=>point.x)),
      top:Math.min(...corners.map(point=>point.y)),bottom:Math.max(...corners.map(point=>point.y))
    };
    const [animation]=cloud.getAnimations();
    const result={windowSlope:slope(windowMatrix),shapeSlope:slope(shapeMatrix),
      width:bodyBounds.width,height:bodyBounds.height,glassWidth:glass.width,
      glassHeight:glass.height,bounds,animated:Boolean(animation)};
    if(!animation)return result;
    const previous=animation.currentTime;
    const {delay,duration}=animation.effect.getTiming();
    animation.effect.updateTiming({delay:0});
    const position=progress=>{
      animation.currentTime=duration*progress;
      return cloud.getScreenCTM();
    };
    const from=position(.30),to=position(.76);
    const cloudBounds=cloud.getBBox();
    const beforeWrap=windowMatrix.inverse().multiply(position(.9999));
    const afterWrap=windowMatrix.inverse().multiply(position(1.0001));
    const exitX=new DOMPoint(cloudBounds.x,cloudBounds.y).matrixTransform(beforeWrap).x;
    const entryX=new DOMPoint(cloudBounds.x+cloudBounds.width,cloudBounds.y).matrixTransform(afterWrap).x;
    animation.effect.updateTiming({delay});
    animation.currentTime=previous;
    return {...result,driftSlope:(to.f-from.f)/(to.e-from.e),exitX,entryX};
  }));
  assert.equal(samples.length,2);
  assert(samples[0].width>samples[1].width&&samples[0].height>samples[1].height);
  for(const sample of samples){
    assert(sample.width>=65&&sample.width<sample.glassWidth*.25);
    assert(sample.height>=20&&sample.height<sample.glassHeight*.28);
    assert(Math.abs(sample.windowSlope-.508108)<.00001);
    assert(Math.abs(sample.shapeSlope-.40*sample.windowSlope)<.00001);
    assert(sample.bounds.left>=0&&sample.bounds.right<=sample.glassWidth);
    assert(sample.bounds.top>=0&&sample.bounds.bottom<=sample.glassHeight);
    assert.equal(sample.animated,mode==="standard");
    if(sample.animated){
      assert(Math.abs(sample.driftSlope-sample.windowSlope)<.00001);
      assert(sample.exitX>=sample.glassWidth&&sample.entryX<=0);
    }
  }
  t.diagnostic(mode+" cloud projection "+JSON.stringify(samples));
}
async function windowClip(page){
  return page.locator(scene).evaluate(svg=>{
    const matrix=svg.getScreenCTM();
    const start=new DOMPoint(537,53).matrixTransform(matrix);
    const end=new DOMPoint(1059,467).matrixTransform(matrix);
    return {x:start.x+scrollX,y:start.y+scrollY,width:end.x-start.x,height:end.y-start.y};
  });
}
async function freezeScene(page){
  await page.locator(scene).evaluate(async svg=>{
    const paused=[];
    for(const animation of svg.getAnimations({subtree:true})){
      if(animation.effect.getTiming().iterations===Infinity){
        animation.pause();
        paused.push(animation.ready);
        animation.currentTime=0;
      }else animation.finish();
    }
    await Promise.all(paused);
  });
}
async function seekClouds(page,progress,delays=[0,0]){
  await page.locator(".office-clear-cloud").evaluateAll((clouds,{progress,delays})=>{
    clouds.forEach((cloud,i)=>{
      const [animation]=cloud.getAnimations();
      animation.effect.updateTiming({delay:delays[i]});
      animation.currentTime=animation.effect.getTiming().duration*progress;
    });
  },{progress,delays});
}
async function compareWindowPixels(page,before,after,{edgesOnly=false,region}={}){
  return page.evaluate(async ({first,second,edgesOnly,region})=>{
    const pixels=async data=>{
      const bytes=Uint8Array.from(atob(data),value=>value.charCodeAt(0));
      const image=await createImageBitmap(new Blob([bytes],{type:"image/png"}));
      const canvas=new OffscreenCanvas(image.width,image.height);
      const ctx=canvas.getContext("2d");
      ctx.drawImage(image,0,0);
      return ctx.getImageData(0,0,image.width,image.height);
    };
    const {data:a,width,height}=await pixels(first),{data:b}=await pixels(second);
    let changed=0,peak=0;
    for(let i=0;i<a.length;i+=4){
      const x=(i/4)%width,y=Math.floor(i/4/width);
      if(edgesOnly&&x>60&&x<width-55)continue;
      if(region&&(x<region[0]*width||x>region[2]*width||y<region[1]*height||y>region[3]*height))continue;
      const delta=Math.max(Math.abs(a[i]-b[i]),Math.abs(a[i+1]-b[i+1]),Math.abs(a[i+2]-b[i+2]));
      if(delta)changed++;
      peak=Math.max(peak,delta);
    }
    return {changed,peak};
  },{first:before.toString("base64"),second:after.toString("base64"),edgesOnly,region});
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

test("window loop wraps outside the glass and clouds remain softly visible at night",async t=>{
  const {page}=await openRoom(t,{viewport:{width:1440,height:1030}});
  // Compare settled weather artwork independently of the sky crossfade.
  await page.addStyleTag({content:".room-scene > svg *{transition:none!important}"});
  await freezeScene(page);
  const clip=await windowClip(page);
  const frame=async (path)=>page.screenshot({clip,path});
  await seekClouds(page,0,[-60500,-131000]);
  await frame(screenshots?join(screenshots,"window-A-integrated.png"):undefined);
  const day=await css(page,"#office-clear-cloud-near-fill stop","stop-color");
  await seekClouds(page,.9999);
  const beforeWrap=await frame(screenshots?join(screenshots,"window-A-wrap-before.png"):undefined);
  await seekClouds(page,1.0001);
  const afterWrap=await frame(screenshots?join(screenshots,"window-A-wrap-after.png"):undefined);
  // Both clouds are outside the glass at the wrap. Compare the two edges
  // where a premature re-entry or a late exit would show up.
  const seam=await compareWindowPixels(page,beforeWrap,afterWrap,{edgesOnly:true});
  assert(seam.changed<20&&seam.peak<8,"no visible flash at either window edge");

  await setTime(page,weatherDate(6,0,"clear"),"clear");
  await freezeScene(page);
  await seekClouds(page,0,[-60500,-131000]);
  assert.equal(await page.locator("#office-clear-clouds").getAttribute("opacity"),"0.350");
  assert.equal(await page.locator(sun).getAttribute("opacity"),"0.000");
  assert.equal(await page.locator("#office-moon").getAttribute("opacity"),"1.000");
  assert.notEqual(await css(page,"#office-clear-cloud-near-fill stop","stop-color"),day);
  const night=await frame(screenshots?join(screenshots,"window-A-night.png"):undefined);
  await page.locator("#office-clear-clouds").evaluate(layer=>layer.setAttribute("visibility","hidden"));
  const sky=await frame(screenshots?join(screenshots,"window-A-night-sky.png"):undefined);
  // Sample the two cloud interiors at the fixed review phase, away from
  // the moon, window edges and other independently rasterized objects.
  for(const region of [[.34,.44,.50,.51],[.72,.60,.81,.64]]){
    const {changed,peak}=await compareWindowPixels(page,night,sky,{region});
    t.diagnostic("nighttime cloud pixels: "+changed+"; largest channel change: "+peak);
    assert(changed>150&&peak>=10&&peak<70,"each nighttime cloud remains visible with subdued contrast");
  }
});
test("mobile: lite toggle survives reload and clock, manual refresh and 30-second polling stay live",async t=>{
  const {page,requests}=await openRoom(t,{...devices["iPhone 13"],deviceScaleFactor:2});
  const lite=page.getByRole("button",{name:"精簡模式",exact:true});
  assert.equal(await lite.getAttribute("aria-pressed"),"false");
  const infiniteAnimations=()=>page.locator(scene).evaluate(svg=>
    svg.getAnimations({subtree:true}).filter(anim=>anim.effect.getTiming().iterations===Infinity).length
  );
  const standardCount=await infiniteAnimations();
  await assertCloudProjection(page,t,"standard");
  await capture(page,"mobile-zh-clear");
  if(screenshots){
    await freezeScene(page);
    await seekClouds(page,0,[-60500,-131000]);
    await page.locator(scene).screenshot({path:join(screenshots,"mobile-A-integrated.png")});
  }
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


const bubble=".avatar-bubble";
const portraits=[["GPT","Dot / GPT"],["Claude","Claude Duet"],["Grok","Grok Bot"]];
const hit=agent=>"#avatar-"+agent+" .avatar-hit";
const trigger=agent=>"#avatar-"+agent+" .avatar-trigger";

async function assertBubble(page,agent,name){
  const label=page.locator(bubble+'[data-open="true"]');
  await label.waitFor();
  assert.equal(await label.locator("span").textContent(),name);
  assert.equal(await page.locator(trigger(agent)).getAttribute("aria-expanded"),"true");
  assert.equal(await page.locator(".avatar-trigger[aria-expanded=true]").count(),1);
  const bounds=await label.evaluate((el,id)=>{
    const panel=el.getBoundingClientRect();
    const canvas=el.parentElement.querySelector("svg").getBoundingClientRect();
    const own=el.ownerDocument.querySelector(id).getBoundingClientRect();
    const others=[...el.ownerDocument.querySelectorAll(".avatar-hit")].filter(hit=>!hit.matches(id));
    const body=el.querySelector(".avatar-bubble-body"),style=getComputedStyle(body);
    const center=own.left+own.width/2,edge=6;
    const expected=Math.max(canvas.left+edge,Math.min(center-panel.width/2,canvas.right-panel.width-edge));
    const controls=el.parentElement.querySelector(".scene-controls").getBoundingClientRect();
    const tail=panel.left+parseFloat(getComputedStyle(body,"::after").left);
    return {
      above:panel.bottom<own.top,
      centered:Math.abs(panel.left-expected)<1,
      tailOnHead:Math.abs(tail-center)<2,
      pill:parseFloat(style.borderTopLeftRadius)>=panel.height/2,
      clearControls:panel.right<=controls.left||panel.left>=controls.right
        ||panel.top>=controls.bottom||panel.bottom<=controls.top,
      fits:panel.left>=canvas.left&&panel.right<=canvas.right&&panel.top>=canvas.top,
      clear:others.every(hit=>{
        const other=hit.getBoundingClientRect();
        const rx=other.width/2,ry=other.height/2;
        const x=other.left+rx,y=other.top+ry;
        const dx=Math.max(panel.left-x,x-panel.right,0)/rx;
        const dy=Math.max(panel.top-y,y-panel.bottom,0)/ry;
        return dx*dx+dy*dy>=1;
      })
    };
  },hit(agent));
  assert.deepEqual(bounds,{above:true,centered:true,tailOnHead:true,pill:true,clearControls:true,fits:true,clear:true});
  assert.equal(await css(page,bubble,"pointer-events"),"none");
}
async function assertBubbleClosed(page){
  assert.equal(await page.locator(bubble+'[data-open="true"]').count(),0);
  assert.equal(await page.locator(".avatar-trigger[aria-expanded=true]").count(),0);
}
async function settleBubble(page){
  await page.locator(".avatar-bubble-body").evaluate(el=>
    Promise.all(el.getAnimations().map(animation=>animation.finished))
  );
}

test("desktop avatars reveal only on hover or keyboard focus, follow movement, and reflect live status",async t=>{
  const {page,requests}=await openRoom(t,{viewport:{width:1440,height:1030}});
  await assertBubbleClosed(page);
  assert.equal(await page.locator(".avatar-label").count(),0);
  await capture(page,"avatar-desktop-rest");
  for(const [agent,name] of portraits){
    // The original portrait bobs continuously, so use the actual current hit target.
    const head=await page.locator(hit(agent)).boundingBox();
    await page.mouse.move(head.x+head.width/2,head.y+head.height/2);
    await assertBubble(page,agent,name);
    assert.equal(await css(page,".avatar-bubble-body","transition-duration"),"0.15s, 0.15s");
    if(agent==="GPT"){
      await settleBubble(page);
      await capture(page,"avatar-desktop-hover");
    }
    await page.mouse.move(0,0);
    await assertBubbleClosed(page);
  }

  await page.getByRole("button",{name:"EN",exact:true}).focus();
  await page.keyboard.press("Tab"); // 中文
  await page.keyboard.press("Tab"); // First portrait
  await assertBubble(page,"GPT","Dot / GPT");
  await page.keyboard.press("Tab");
  await assertBubble(page,"Claude","Claude Duet");
  await page.keyboard.press("Tab");
  await assertBubble(page,"Grok","Grok Bot");
  await settleBubble(page);
  await capture(page,"avatar-desktop-focus");
  await page.keyboard.press("Escape");
  await assertBubbleClosed(page);
  await page.keyboard.press("Space");
  await assertBubble(page,"Grok","Grok Bot");
  const bob=page.locator("#avatar-Grok .avatar-body-bob");
  const positions=[];
  for(const progress of [0,.35]){
    await bob.evaluate((el,fraction)=>{
      const animation=el.getAnimations()[0];
      animation.pause();
      animation.effect.updateTiming({delay:0});
      animation.currentTime=animation.effect.getTiming().duration*fraction;
      el.getBoundingClientRect();
    },progress);
    await page.clock.runFor(32);
    const head=await page.locator(hit("Grok")).boundingBox(),label=await page.locator(bubble).boundingBox();
    positions.push({head:head.y,label:label.y,gap:head.y-label.y-label.height});
  }
  assert(Math.abs(positions[0].head-positions[1].head)>1,JSON.stringify(positions));
  // The bubble keeps following the bobbing head and never drops into it.
  assert(positions.every(position=>position.gap>0),JSON.stringify(positions));
  await bob.evaluate(el=>el.getAnimations()[0].play());
  const before=await page.locator(bubble).boundingBox();

  requests.phase="review";
  requests.seats.grok="approved";
  await page.evaluate(()=>document.querySelector("#cloud-refresh").click());
  await ready(page);
  assert.equal(await page.locator(bubble+" .scene-status").getAttribute("data-state"),"approved");
  assert.equal(await page.locator("#seat-Grok").getAttribute("data-state"),"approved");
  const desc=await page.locator(trigger("Grok")).getAttribute("aria-describedby");
  assert.equal(desc,"state-Grok");
  assert.equal(await page.locator("#"+desc).textContent(),await page.locator("#state-GPT").textContent());

  await page.clock.runFor(1800);
  assert.equal(await page.locator("#avatar-Grok").getAttribute("data-motion"),"walking");
  assert.notEqual((await page.locator(bubble).boundingBox()).x,before.x);
  await assertBubble(page,"Grok","Grok Bot");
  await page.clock.runFor(7000);
  assert.equal(await page.locator("#avatar-Grok").getAttribute("data-location"),"conference");
  assert.equal(await page.locator(trigger("Grok")+":focus").count(),1);
  await assertBubble(page,"Grok","Grok Bot");
  await capture(page,"avatar-desktop-table");
  await page.getByRole("button",{name:"精簡模式",exact:true}).focus();
  await assertBubbleClosed(page);
});

test("touch avatars toggle, dismiss outside, and stay readable in every seat with reduced motion",async t=>{
  const {page,requests}=await openRoom(t,{...devices["iPhone 13"],defaultBrowserType:"chromium",reducedMotion:"reduce"});
  const lite=page.getByRole("button",{name:"精簡模式",exact:true});
  for(const [phase,location] of [["proposal","desk"],["review","conference"],["awaiting_human","lounge"]]){
    requests.phase=phase;
    if(phase!=="proposal"){
      await page.locator("#cloud-refresh").tap();
      await ready(page);
    }
    for(const [agent,name] of portraits){
      assert.equal(await page.locator("#avatar-"+agent).getAttribute("data-location"),location);
      await page.locator(hit(agent)).tap();
      await assertBubble(page,agent,name);
      assert.equal(await css(page,".avatar-bubble-body","transition-duration"),"0s");
      assert.equal(await css(page,".avatar-bubble-body","font-size"),"12px");
      if(agent==="Claude")await capture(page,"avatar-mobile-"+location);
    }
    await page.locator(hit("Grok")).tap();
    await assertBubbleClosed(page);
    await page.locator(hit("GPT")).tap();
    await assertBubble(page,"GPT","Dot / GPT");
    const canvas=await page.locator(scene).boundingBox();
    await page.touchscreen.tap(canvas.x+8,canvas.y+canvas.height/2);
    await assertBubbleClosed(page);
  }

  await lite.tap();
  await page.emulateMedia({reducedMotion:"no-preference"});
  await page.locator(hit("Claude")).tap();
  await assertBubble(page,"Claude","Claude Duet");
  assert.equal(await css(page,".avatar-bubble-body","transition-duration"),"0s");
});


test("touch toggles a bobbing portrait without reduced motion on a compact screen",async t=>{
  const {page}=await openRoom(t,{...devices["iPhone 13"],defaultBrowserType:"chromium",viewport:{width:320,height:700}});
  const avatar=page.locator(hit("Claude"));
  for(const isOpen of [true,false]){
    const head=await avatar.boundingBox();
    await page.touchscreen.tap(head.x+head.width/2,head.y+head.height/2);
    if(isOpen)await assertBubble(page,"Claude","Claude Duet");
    else await assertBubbleClosed(page);
  }
});

test("bubbles stay centered above every seat across phone, tablet, and desktop widths",async t=>{
  await Promise.all([[320,700],[768,1030],[1440,1030]].map(async([width,height])=>{
    const {page,requests}=await openRoom(t,{viewport:{width,height},reducedMotion:"reduce"});
    for(const [phase,location] of [["proposal","desk"],["review","conference"],["awaiting_human","lounge"]]){
      requests.phase=phase;
      await page.evaluate(()=>document.querySelector("#cloud-refresh").click());
      await ready(page);
      for(const [agent,name] of portraits){
        assert.equal(await page.locator("#avatar-"+agent).getAttribute("data-location"),location);
        await page.locator(hit(agent)).hover();
        await assertBubble(page,agent,name);
        await capture(page,["bubble",width,location,agent].join("-"));
      }
    }
  }));
});

test("idle bobbing beside a neighbor does not make a seated bubble jump",async t=>{
  const {page}=await openRoom(t,{viewport:{width:768,height:1030}});
  await page.locator(trigger("Claude")).evaluate(el=>
    el.dispatchEvent(new PointerEvent("pointerenter",{pointerType:"mouse"})));
  const gaps=[];
  for(let time=0;time<6600;time+=110){
    await page.evaluate(value=>{
      for(const el of document.querySelectorAll(".avatar-body-bob")){
        const animation=el.getAnimations()[0];
        animation.pause();
        animation.currentTime=value;
      }
    },time);
    await page.clock.runFor(32);
    gaps.push(await page.evaluate(([head,label])=>
      document.querySelector(head).getBoundingClientRect().top
        -document.querySelector(label).getBoundingClientRect().bottom,[hit("Claude"),bubble]));
  }
  // The first pass may lift the bubble once; after that it must hold steady.
  const jumps=gaps.slice(1).filter((gap,i)=>Math.abs(gap-gaps[i])>4);
  assert(jumps.length<=1,JSON.stringify(gaps));
});

// Record every painted frame of the real walk: desk to conference to lounge.
async function recordWalk(page,requests,agent){
  // Skip painting static scenery for speed; portrait geometry is unaffected.
  await page.addStyleTag({content:".room-scene > svg > :not(#agent-characters){visibility:hidden}"});
  await page.locator(trigger(agent)).evaluate(el=>
    el.dispatchEvent(new PointerEvent("pointerenter",{pointerType:"mouse"})));
  await page.evaluate(id=>{
    const label=document.querySelector(".avatar-bubble"),body=label.firstElementChild;
    const own=document.querySelector(id),avatar=own.closest(".agent-avatar");
    const others=[...document.querySelectorAll(".avatar-hit")].filter(hit=>hit!==own);
    const controls=document.querySelector(".scene-controls").getBoundingClientRect();
    window.walkFrames=[];
    requestAnimationFrame(function step(){
      requestAnimationFrame(step);
      setTimeout(()=>{
        const head=own.getBoundingClientRect(),panel=label.getBoundingClientRect();
        const overlap=Math.max(0,Math.min(panel.right,controls.right)-Math.max(panel.left,controls.left))
          *Math.max(0,Math.min(panel.bottom,controls.bottom)-Math.max(panel.top,controls.top));
        window.walkFrames.push({
          shown:label.dataset.open==="true"&&label.dataset.tucked!=="true",
          opacity:getComputedStyle(body).opacity,
          walking:avatar.dataset.motion==="walking",location:avatar.dataset.location,overlap,
          gap:head.top-panel.bottom,offset:Math.abs(panel.left+panel.width/2-head.left-head.width/2),
          covers:others.some(hit=>{
            const other=hit.getBoundingClientRect(),rx=other.width/2,ry=other.height/2;
            const x=other.left+rx,y=other.top+ry;
            return (Math.max(panel.left-x,x-panel.right,0)/rx)**2+(Math.max(panel.top-y,y-panel.bottom,0)/ry)**2<1;
          })
        });
      },0);
    });
  },hit(agent));
  for(const [phase,duration] of [["review",9000],["awaiting_human",27000]]){
    requests.phase=phase;
    await page.evaluate(()=>document.querySelector("#cloud-refresh").click());
    await ready(page);
    await page.clock.runFor(duration);
  }
  return page.evaluate(()=>window.walkFrames);
}
for(const [width,height] of [[320,700],[1440,1030]]){
  test("walking bubbles stay close, clear faces and controls, and return after hiding at "+width+"px",async t=>{
    const walks=await Promise.all(portraits.map(async([agent,name])=>{
      const {page,requests}=await openRoom(t,{viewport:{width,height}});
      return {page,agent,name,frames:await recordWalk(page,requests,agent)};
    }));
    const max=(list,key)=>Math.max(...list.map(frame=>frame[key]));
    const results=walks.map(({page,agent,name,frames})=>{
      const shown=frames.filter(frame=>frame.shown),walking=shown.filter(frame=>frame.walking);
      const tucks=frames.filter((frame,i)=>!frame.shown&&(i===0||frames[i-1].shown)).length;
      t.diagnostic(JSON.stringify({width,agent,frames:frames.length,hidden:frames.length-shown.length,tucks,
        walkingGap:+max(walking,"gap").toFixed(1),offset:+max(shown,"offset").toFixed(2),
        controls:+max(frames,"overlap").toFixed(1),covers:shown.filter(frame=>frame.covers).length}));
      return {page,agent,name,frames,shown,walking,tucks};
    });
    for(const {page,agent,name,frames,shown,walking,tucks} of results){
      assert(walking.length>100);
      // 8px resting gap plus a short lift of at most 20px, with subpixel slack.
      assert(max(walking,"gap")<=29,agent+" floats too far from its head");
      assert(Math.min(...shown.map(frame=>frame.gap))>0);
      // CSS bobbing runs in real time beside the paused clock, so allow its drift.
      assert(max(shown,"offset")<3);
      assert.equal(max(frames,"overlap"),0);
      assert(shown.every(frame=>!frame.covers));
      assert(frames.filter(frame=>!frame.shown).every(frame=>frame.opacity==="0"));
      if(width===1440&&agent==="Grok")assert(tucks>0,"The crossing should hide the bubble");
      assert(tucks<=4,"The bubble must not blink while passing");
      assert.equal(frames.at(-1).location,"lounge");
      assert.equal(frames.at(-1).shown,true);
      await assertBubble(page,agent,name);
    }
  });
}

test("portraits never gain an outer ring; keyboard focus is marked on the name bubble",async t=>{
  const focusColor="rgb(185, 231, 243)";
  async function assertNoRing(page){
    const styles=await page.locator(".avatar-trigger").evaluateAll(triggers=>triggers.map(el=>({
      ring:getComputedStyle(el.querySelector(".avatar-ring")).stroke,
      hit:getComputedStyle(el.querySelector(".avatar-hit")).stroke,
      outline:getComputedStyle(el).outlineStyle
    })));
    assert.deepEqual(styles,Array(3).fill({ring:"none",hit:"rgba(0, 0, 0, 0)",outline:"none"}));
  }
  const bubbleColors=page=>page.locator(".avatar-bubble-body").evaluate(el=>
    [getComputedStyle(el).borderTopColor,getComputedStyle(el,"::after").borderBottomColor]);
  async function assertState(page,agent,name,keyboard){
    await assertBubble(page,agent,name);
    await assertNoRing(page);
    assert.deepEqual((await bubbleColors(page)).map(color=>color===focusColor),[keyboard,keyboard]);
  }

  const {page}=await openRoom(t,{viewport:{width:1440,height:1030},reducedMotion:"reduce"});
  await assertNoRing(page);
  for(const [agent,name] of portraits){
    await page.locator(hit(agent)).hover();
    await assertState(page,agent,name,false);
    await capture(page,"ring-hover-"+agent);
    await page.mouse.down();
    await page.mouse.up();
    await assertState(page,agent,name,false);
    await page.mouse.move(0,0);
    await assertBubbleClosed(page);
    await assertNoRing(page);
  }
  await page.getByRole("button",{name:"中",exact:true}).focus();
  for(const [agent,name] of portraits){
    await page.keyboard.press("Tab");
    await assertState(page,agent,name,true);
    await capture(page,"ring-keyboard-"+agent);
  }
  await page.keyboard.press("Tab");
  await assertBubbleClosed(page);
  await assertNoRing(page);

  const {page:phone}=await openRoom(t,{...devices["iPhone 13"],defaultBrowserType:"chromium",reducedMotion:"reduce"});
  for(const [agent,name] of portraits){
    await phone.locator(hit(agent)).tap();
    await assertState(phone,agent,name,false);
    await capture(phone,"ring-touch-"+agent);
    await phone.locator(hit(agent)).tap();
    await assertBubbleClosed(phone);
    await assertNoRing(phone);
  }
});
