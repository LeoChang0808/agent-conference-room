// Browser checks for the AI Office brand and the not-yet-enabled task area.
// Setup is the same as test_office_browser.mjs; OFFICE_SCREENSHOTS saves evidence.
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
const catalog=require("./locales/messages.json");
const repo=fileURLToPath(new URL(".",import.meta.url));
const screenshots=process.env.OFFICE_SCREENSHOTS;
let browser,server,base,tmp;

before(async()=>{
  tmp=await mkdtemp(join(tmpdir(),"ai-office-test-"));
  server=spawn("python3",["app.py","--profile","test","--port","0","--data",join(tmp,"rooms.json")],{cwd:repo,stdio:["ignore","pipe","inherit"],env:{...process.env,PYTHONDONTWRITEBYTECODE:"1"}});
  base=await new Promise((resolve,reject)=>{
    server.once("error",reject);
    server.once("exit",code=>reject(Error("Local server exited: "+code)));
    createInterface({input:server.stdout}).on("line",line=>{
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

async function openOffice(t,options){
  const context=await browser.newContext({timezoneId:"UTC",...options});
  t.after(()=>context.close());
  const paths=new Set(),errors=[];
  await context.route("**/*",route=>{
    const url=new URL(route.request().url());
    if(url.origin!==base){errors.push("external "+url.origin);return route.abort()}
    paths.add(url.pathname);
    // Synthetic fixtures only; no configured cloud room or private portrait is read.
    if(url.pathname.startsWith("/avatars/"))return route.fulfill({contentType:"image/gif",body:Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7","base64")});
    if(url.pathname==="/connections")return route.fulfill({json:[]});
    if(url.pathname==="/cloud-details")return route.fulfill({json:{
      source:"cloudflare",profile:"test",environment:"test",available:true,open:true,room:"synthetic-v1",
      topic:"Synthetic AI Office check",phase:"proposal",checked_at:new Date().toISOString(),total:0,
      counts:{proposal:0,review:0,revision:0},rounds:{proposal:{},review:{},revision:{}},
      seats:{dot:"approved",claude:"pending",grok:"not_requested"}
    }});
    if(url.pathname==="/cloud/catalog")return route.fulfill({json:{available:true,write_enabled:false,rooms:[{room:"synthetic-v1",topic:"Synthetic AI Office check",total:0}]}});
    return route.continue();
  });
  const page=await context.newPage();
  page.on("pageerror",error=>errors.push(error.message));
  t.after(()=>assert.deepEqual(errors,[]));
  await page.goto(base);
  await page.locator('#meeting-source[data-source="cloud"]').waitFor();
  await page.locator('#cloud-refresh[aria-busy="false"]').waitFor();
  return {page,paths};
}

async function assertOffice(page,locale){
  const text=catalog[locale];
  assert.equal(await page.title(),text["nav.title"]);
  assert.equal(await page.locator("html").getAttribute("lang"),locale);
  assert.equal(await page.locator("h1").textContent(),text["nav.title"]);
  const room=page.getByRole("region",{name:text["room.aria"],exact:true});
  assert.equal(await room.getByRole("heading",{level:2}).textContent(),text["room.title"]);
  const tasks=page.getByRole("region",{name:text["tasks.title"],exact:true});
  assert(await tasks.getByText(text["tasks.notEnabled"],{exact:true}).isVisible());
  assert(await tasks.getByText(text["tasks.placeholder"],{exact:true}).isVisible());
  assert.equal(await tasks.locator("a,button,input,select,textarea,[tabindex]").count(),0);
  const fits=await tasks.evaluate(el=>[el,...el.querySelectorAll("*")].every(node=>{
    const box=node.getBoundingClientRect();
    return box.left>=0&&box.right<=document.documentElement.clientWidth&&node.scrollWidth<=node.clientWidth+1;
  }));
  assert(fits,"task area fits the viewport");
  // Render the real print/PDF document with a synthetic, incomplete report.
  const masthead=await page.evaluate(()=>summaryDocument({
    source:"local",topic:"Synthetic",context:"Synthetic",total:0,complete:false,synthesis:null,revisions:[],decision:null,notes:[]
  },{print:true}).querySelector(".summary-print-kicker").textContent);
  assert.equal(masthead,text["summary.printKicker"]);
}
async function capture(page,name){
  if(!screenshots)return;
  await page.evaluate(()=>scrollTo(0,0));
  await page.screenshot({path:join(screenshots,name+".png")});
  await page.locator("#task-area").screenshot({path:join(screenshots,name+"-task-area.png")});
}

for(const [name,options] of [
  ["desktop",{viewport:{width:1440,height:1030},deviceScaleFactor:2}],
  ["mobile",{...devices["iPhone 13"],defaultBrowserType:undefined}],
])test(name+": brand, meeting room and disabled task area follow the selected language",async t=>{
  const {page,paths}=await openOffice(t,options);
  await assertOffice(page,"zh-TW");
  await capture(page,"ai-office-"+name+"-zh");
  const before=[...paths];
  await page.getByRole("button",{name:"EN",exact:true}).click();
  await assertOffice(page,"en");
  await capture(page,"ai-office-"+name+"-en");
  await page.reload();
  await page.locator('#meeting-source[data-source="cloud"]').waitFor();
  await assertOffice(page,"en");
  assert.deepEqual([...paths].filter(path=>!before.includes(path)),[]);
  assert.deepEqual([...paths].filter(path=>/task/i.test(path)),[]);
});
