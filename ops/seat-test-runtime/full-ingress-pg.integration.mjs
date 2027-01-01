// N7 full product regression, Test-only: fresh PostgreSQL and actual Account/Edge/core roles, with fictional identities.
// The main workstream uses both existing private Unix sockets; an extra read-only ingress probe exercises Worker logic
// with a fake VPC binding backed by actual mTLS Unix-socket relay and the same PostgreSQL-backed Edge. No provider,
// public host/port, actual Cloudflare binding or existing database. SQL migration/grant and foreign account fixture
// exist solely inside this disposable cluster. C7 delivery uses the in-process synthetic callback only.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { signatureValid } from "../../cloudflare-room/test/contracts/mcp-events-delivery-cases.mjs";
import { startAccount } from "./account.mjs";
import { appendFile, chmod, chown, mkdir, mkdtemp, readFile, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { request as httpsRequest } from "node:https";
import { execFileSync } from "node:child_process";
import { loadRelayConfig,startRelay } from "../connector-edge/https-relay.mjs";
import { handleIngress } from "../connector-ingress-worker/worker.mjs";
import { newEdgeLinkKeyText } from "../../cloudflare-room/src/office-edge-link-key.mjs";
import { edgeLinkPaths } from "./edge-link.mjs";
import { loadEdgeConfig,startConnectorEdge } from "../connector-edge/edge.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GATEWAY_PROTOCOL_VERSIONS } from "../../cloudflare-room/src/office-mcp-gateway.mjs";
import { Pool as MinimalPool } from "../../cloudflare-room/test/support/pg-test-client.mjs";
import { dispatchTasksOf, dispatchPlanFor } from "../../cloudflare-room/src/office-room-meeting-dispatch.mjs";
const Pool = process.env.ROOM_PG_CLIENT === "pg" ? (await import("pg")).default.Pool : MinimalPool;
import { HBA_AFTER } from "./db-roles.mjs";
import { readConfig, readOwnerFile } from "./files.mjs";
import { GATEWAY, layout } from "./layout.mjs";
import { createdFor } from "./probe.mjs";
import { runOperator } from "./operator.mjs";
import { buildGateway, runPostgres, startCore } from "./roles.mjs";

const trustRolesOnSocket = pgData => appendFile(join(pgData, "pg_hba.conf"), "local office_seat_test seat_core,seat_account trust\n");
const ROOM = ["--office", "office-test-n7", "--room", "room-test-n7"];
const IDS = [null, null, null]; // All three UUIDs come from the real Owner HTTP intake.
const MEETING = ["office_meeting_open", "office_meeting_read", "office_meeting_contribute", "office_meeting_decide"];
const SEATS = ["dot", "claude", "grok"];
const CONTENT = {
  proposal: seat => ({ text: seat + " plan", evidence: "fictional", uncertainty: "review requested" }),
  review: seat => ({ reviews: SEATS.filter(peer => peer !== seat).map(of => ({ of, text: "reviewed " + of })) }),
  revision: seat => ({ text: seat + " agrees", unresolved: seat === "grok" ? ["Remaining question"] : [] }),
};
const ws = (id, owner, verifier, extra = {}) => ({ id, owner, verifier, title: "Fictional " + id,
  acceptance: [{ id: "c1", check: "A fictional check", evidence: "A fictional evidence" }], ...extra });
const PLAN = requestId => ({ requestId, summary: "Three fictional seats agree on three small workstreams",
  evidence: SEATS.map(seat => ({ seat, phase: "revision" })),
  workstreams: [ws("draft", "claude", "grok"), ws("build", "dot", "claude", { delegate: "codex" }), ws("coordinate", "grok", "dot")] });

function gatewayFor(paths, options) {
  const gateway = buildGateway({ paths, enabled: true, ...options });
  let next = 1;
  const send = async (bearer, message, session) => {
    const r = await gateway.handle({ method: "POST", path: "/mcp", body: Buffer.from(JSON.stringify(message)), headers: {
      host: `${GATEWAY.alias}:${GATEWAY.port}`, authorization: `Bearer ${bearer}`, "content-type": "application/json",
      accept: "application/json, text/event-stream", ...(session ? { "mcp-session-id": session.id, "mcp-protocol-version": session.version } : {}) } });
    return { status: r.status, headers: r.headers, body: r.body };
  };
  return async bearer => {
    const init = await send(bearer, { jsonrpc: "2.0", id: next++, method: "initialize", params: { protocolVersion: GATEWAY_PROTOCOL_VERSIONS.at(-1),
      capabilities: {}, clientInfo: { name: "fixture", version: "1" } } });
    assert.equal(init.status, 200, init.body);
    const session = { id: init.headers["mcp-session-id"], version: JSON.parse(init.body).result.protocolVersion };
    await send(bearer, { jsonrpc: "2.0", method: "notifications/initialized" }, session);
    const rpc = async (method, params) => {
      const r = await send(bearer, { jsonrpc: "2.0", id: next++, method, params }, session);
      return r.status === 200 ? JSON.parse(r.body) : { httpStatus: r.status };
    };
    return {
      rpc,
      tools: async () => (await rpc("tools/list", {})).result.tools.map(tool => tool.name),
      call: async (name, args) => {
        const reply = await rpc("tools/call", { name, arguments: args });
        return reply.result ? { ...JSON.parse(reply.result.content[0].text), ...(reply.result.isError ? { isError: true } : {}) } : reply;
      },
    };
  };
}

const DIRECT=process.env.ROOM_DIRECT_DOT==="true";
const EDGE_GID = process.getgroups().find(gid => gid !== process.getgid() && gid !== 0);
test("N7 full synthetic product: Owner intake, mTLS ingress and Edge MCP, dispatch/work, signed C7, owner status and restart",
  { skip: !EDGE_GID && "needs a supplementary group for the private edge link" }, async t => {
  const bin = process.env.ROOM_PG_BIN;
  assert.ok(bin, "ROOM_PG_BIN must name a PostgreSQL bin directory");
  assert.notEqual(process.getuid(), 0, "PostgreSQL does not run as root");
  const root = await realpath(await mkdtemp(join(tmpdir(), "n7-meeting-pg-")));
  const paths = layout(root);
  const db = { host: paths.run, port: 5432 };
  let postgres, core, edge, account, superuser, dispatchInput, closeRequest;
  const operator = async (...args) => {
    const out = [], err = [];
    const code = await runOperator(args, { paths, bin, Pool, db, stdout: { write: text => out.push(text) }, stderr: { write: text => err.push(text) } });
    return { code, out: out.join(""), err: err.join("") };
  };
  const sql = async (text, values) => {
    superuser ??= new Pool({ host: paths.run, port: 5432, user: "seat_test", database: "office_seat_test", max: 2 });
    const client = await superuser.connect();
    try { return await client.query(text, values); } finally { client.release(); }
  };
  const count = async like => Number((await sql("SELECT count(*)::int AS n FROM office_synthetic.room_records WHERE record LIKE $1", [like])).rows[0].n);
  t.after(async () => {
    await account?.close().catch(() => {});
    await edge?.close().catch(() => {});
    await core?.close().catch(() => {});
    await superuser?.end().catch(() => {});
    await postgres?.stop().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  await chmod(root, 0o755);
  await mkdir(join(root, "tmp"), { mode: 0o755 });
  await chmod(join(root, "tmp"), 0o1777);
  await mkdir(paths.pgData, { recursive: true });
  await chmod(paths.pgData, 0o1777);
  await mkdir(paths.claims,{mode:0o700});
  assert.equal((await operator("init", ...ROOM)).code, 0);
  await trustRolesOnSocket(paths.pgData);
  const startPG = async () => {
    const controller = new AbortController();
    const done = runPostgres({ signal: controller.signal, say: () => {}, paths, bin, Pool, listen: "" });
    for (let i = 0; i < 300; i++) {
      try { await stat(paths.ready("postgres")); break; } catch { await new Promise(r => setTimeout(r, 50)); }
    }
    postgres = { stop: async () => { controller.abort(); await done; await rm(paths.ready("postgres"),{force:true}); } };
  };
  await startPG();
  const room = await readConfig(paths.config);
  for (const args of [["account", "migrate"], ["owner", "migrate"], ["owner", "bootstrap", "--account-office", "office-acct-n7",
    "--account-room", "room-acct-n7", "--title", "Fictional N7 office"], ["account", "bind", "--account-office", "office-acct-n7",
    "--account-room", "room-acct-n7"], ["account", "requests", "migrate"], ["account", "triage", "migrate"], ["kill", "off"]]) {
    const result = await operator(...args);
    assert.equal(result.code, 0, args.join(" ") + ": " + result.err);
  }
  await sql("SELECT 1");
  // Operator validates canonical HBA. This isolated socket-only fixture adds local trust for the two test roles;
  // present the real init-time HBA only during the actual operator command, then restore fixture-only trust.
  const operatorCoreRoles = async () => {
    const hba=join(paths.pgData,"pg_hba.conf");
    await writeFile(hba,HBA_AFTER,{mode:0o600});
    try { return await operator("roles","migrate"); }
    finally { await trustRolesOnSocket(paths.pgData); await sql("SELECT pg_catalog.pg_reload_conf()"); }
  };
  assert.equal((await operatorCoreRoles()).code,0);
  // Actual operator migration and scoped role grant, no runtime self-elevation.
  assert.equal((await operator("account","roles")).code,0);
  const accountEnv={AI_OFFICE_ACCOUNT_ENABLED:"true",AI_OFFICE_ACCOUNT_CLAIM:"true",AI_OFFICE_ACCOUNT_TASK_REQUESTS:"true",AI_OFFICE_TASK_TRIAGE:"true",AI_OFFICE_ACCOUNT_MEETING_STATUS:"true"};
  const attemptOwner=()=>startAccount({paths,room,Pool,db,env:accountEnv,listenPort:0});
  await assert.rejects(attemptOwner(), {code:"E_MEETING_STATUS_UNAVAILABLE"});
  assert.equal((await operator("account","meeting-status","migrate")).code,0);
  await assert.rejects(attemptOwner(), {code:"E_MEETING_STATUS_UNAVAILABLE"});
  assert.equal((await operator("account","meeting-status","migrate")).code,0); // idempotent, still no grant
  assert.equal((await operator("account","roles")).code,0);
  const startOwner=async()=>{account=await startAccount({paths,room,Pool,db,env:accountEnv,listenPort:0});assert.equal(account.meetingStatus,true);};
  await startOwner();
  const FETCH={"sec-fetch-site":"same-origin","sec-fetch-mode":"cors","sec-fetch-dest":"empty"};
  const callAccount=(path,{method="GET",headers={},body}={})=>new Promise((resolve,reject)=>{
    const {hostname,port}=new URL(account.origin);
    const req=request({hostname,port,path,method,headers:{...FETCH,...headers},agent:false},res=>{let text="";res.setEncoding("utf8").on("data",chunk=>text+=chunk).on("end",()=>resolve({status:res.statusCode,cookies:res.headers["set-cookie"]??[],body:res.headers["content-type"]?.startsWith("application/json")?JSON.parse(text):null}));});
    req.on("error",reject);req.setTimeout(8000,()=>req.destroy(new Error("Account timeout")));req.end(body);
  });
  const jsonPost=(path,body,headers={})=>{const data=JSON.stringify(body);return callAccount(path,{method:"POST",body:data,headers:{origin:account.origin,"content-type":"application/json","content-length":Buffer.byteLength(data),...headers}});};
  assert.equal((await operator("owner","claim","issue","2")).code,0);
  const claim=(await readFile(paths.claim,"utf8")).trim();await unlink(paths.claim);
  const claimed=await jsonPost("/auth/local-claim",{code:claim},{"x-account-claim":"1"});
  assert.equal(claimed.status,204);
  assert.equal((await jsonPost("/auth/local-claim",{code:claim},{"x-account-claim":"1"})).status,401);
  const ownerToken=/^__Host-office-account-test=([A-Za-z0-9_-]{43});/.exec(claimed.cookies[0])[1],csrf=/^__Host-office-csrf-test=([A-Za-z0-9_-]{43});/.exec(claimed.cookies[1])[1];
  const ownerCookie=`__Host-office-account-test=${ownerToken}; __Host-office-csrf-test=${csrf}`;
  const auth={cookie:ownerCookie,"x-account-csrf":csrf};
  const ownerGet=path=>callAccount(path,{headers:{cookie:ownerCookie}});
  const statusOf=id=>ownerGet(`/api/task-requests/${id}/meeting`);
  for(let i=0;i<3;i++){
    const body={requestKey:"runtime-release-key-"+i,title:"Fictional request "+i,description:"Synthetic workstream intake"};
    const created=await jsonPost("/api/task-requests",body,auth);
    assert.equal(created.status,201);
    assert.equal(created.body.status,"pending");
    IDS[i]=created.body.requestId;
    assert.match(IDS[i],/^[0-9a-f-]{36}$/);
    assert.equal((await jsonPost("/api/task-requests",body,auth)).body.replayed,true);
  }
  assert.equal((await ownerGet("/api/task-requests")).body.requests.length,3);
  assert.equal((await jsonPost("/api/task-requests",{requestKey:"runtime-mismatched-csrf",title:"Invalid",description:""},{...auth,"x-account-csrf":"z".repeat(43)})).status,401);
  await mkdir(join(root,"secrets/events"),{mode:0o700});
  assert.equal((await operator("events","enable","--tenant","tenant-ops-a","--callback-host","dot.office-synthetic.net")).code,0);
  const edgeGid=EDGE_GID;
  assert.ok(edgeGid,"supplementary fixture group required");
  const ep=edgeLinkPaths(root),binding={tenant:"tenant-ops-a",officeId:room.officeId,roomId:room.roomId};
  const key=newEdgeLinkKeyText(binding);
  await mkdir(ep.dir);await chown(ep.dir,process.getuid(),edgeGid);await chmod(ep.dir,0o2710);
  await mkdir(join(root,"secrets/edge-link"),{recursive:true,mode:0o700});await writeFile(ep.key,key,{mode:0o600});
  const dirs={};for(const name of ["s","control","key","dotpair","direct","claudepair"]){dirs[name]=join(root,"edge",name);await mkdir(dirs[name],{recursive:true,mode:0o700});}
  await chmod(join(root,"edge"),0o700);await writeFile(join(dirs.key,"key.json"),key,{mode:0o600});await writeFile(join(dirs.control,"run"),"");
  const ON = { AI_OFFICE_MEETING: "true", AI_OFFICE_TASK_TRIAGE: "true", AI_OFFICE_EVENTS_ENABLED:"true",AI_OFFICE_MEETING_DISPATCH:"true",
    AI_OFFICE_EDGE_LINK_ENABLED:"true",AI_OFFICE_EDGE_LINK_GID:String(edgeGid),AI_OFFICE_EDGE_LINK_TENANT:binding.tenant,
    AI_OFFICE_EDGE_LINK_VOLUME:"ai-office-edge-link-release-test-0a1b2c",AI_OFFICE_EDGE_LINK_TRIAGE:"true",AI_OFFICE_EDGE_LINK_MEETING:"true",AI_OFFICE_EDGE_LINK_MEETING_DISPATCH:"true"};
  const edgeEnv={CONNECTOR_EDGE_ENABLED:"true",CONNECTOR_EDGE_PUBLIC_HOST:"office-test.example.invalid",CONNECTOR_EDGE_SOCKET:join(dirs.s,"edge.sock"),CONNECTOR_EDGE_CONTROL:dirs.control,
    CONNECTOR_EDGE_CORE_SOCKET:ep.socket,CONNECTOR_EDGE_CORE_UID:String(process.getuid()),CONNECTOR_EDGE_CORE_GID:String(edgeGid),CONNECTOR_EDGE_CORE_VOLUME:ON.AI_OFFICE_EDGE_LINK_VOLUME,
    CONNECTOR_EDGE_SERVICE_KEY:join(dirs.key,"key.json"),CONNECTOR_EDGE_DOT_OAUTH:"true",CONNECTOR_EDGE_DOT_CLIENT_ID:"aioffice-dot-fictional",CONNECTOR_EDGE_DOT_REDIRECT_URI:"https://chatgpt.com/aioffice-fictional-test-callback",
    CONNECTOR_EDGE_DOT_PAIRING:join(dirs.dotpair,"pairing.json"),CONNECTOR_EDGE_TENANT:binding.tenant,CONNECTOR_EDGE_OFFICE_ID:binding.officeId,CONNECTOR_EDGE_ROOM_ID:binding.roomId,
    CONNECTOR_EDGE_TASK_TRIAGE:"true",CONNECTOR_EDGE_MEETING:"true",CONNECTOR_EDGE_MEETING_DISPATCH:"true"};
  if(DIRECT){
    for(const key of ["CONNECTOR_EDGE_DOT_OAUTH","CONNECTOR_EDGE_DOT_CLIENT_ID","CONNECTOR_EDGE_DOT_REDIRECT_URI","CONNECTOR_EDGE_DOT_PAIRING"])delete edgeEnv[key];
    Object.assign(edgeEnv,{CONNECTOR_EDGE_DOT_DIRECT:"true",CONNECTOR_EDGE_DOT_DIRECT_SOCKET:join(dirs.direct,"dot.sock"),
      CONNECTOR_EDGE_DUET_OAUTH:"true",CONNECTOR_EDGE_CLIENT_ID:"aioffice-claude-fictional",CONNECTOR_EDGE_PAIRING:join(dirs.claudepair,"pairing.json")});
  }
  const startEdge=async()=>{edge=await startConnectorEdge(loadEdgeConfig(edgeEnv));};
  const edgeOpen=async (bearer,socketPath=DIRECT&&bearer===bearers.dot?edgeEnv.CONNECTOR_EDGE_DOT_DIRECT_SOCKET:edgeEnv.CONNECTOR_EDGE_SOCKET)=>{
    let next=1;
    const send=(message,session)=>new Promise((resolve,reject)=>{
      const body=JSON.stringify(message);
      const req=request({socketPath,method:"POST",path:"/mcp",headers:{host:edgeEnv.CONNECTOR_EDGE_PUBLIC_HOST,"x-forwarded-proto":"https",authorization:"Bearer "+bearer,"content-type":"application/json",accept:"application/json, text/event-stream","content-length":Buffer.byteLength(body),...(session?{"mcp-session-id":session.id,"mcp-protocol-version":session.version}:{})}},res=>{
        const chunks=[];res.on("data",x=>chunks.push(x));res.on("end",()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString("utf8")}));
      });req.on("error",reject);req.end(body);
    });
    const init=await send({jsonrpc:"2.0",id:next++,method:"initialize",params:{protocolVersion:GATEWAY_PROTOCOL_VERSIONS.at(-1),capabilities:{},clientInfo:{name:"fixture",version:"1"}}});
    assert.equal(init.status,200);
    const session={id:init.headers["mcp-session-id"],version:JSON.parse(init.body).result.protocolVersion};
    assert.equal((await send({jsonrpc:"2.0",method:"notifications/initialized"},session)).status,202);
    const rpc=async(method,params)=>{const r=await send({jsonrpc:"2.0",id:next++,method,params},session);return r.status===200?JSON.parse(r.body):{httpStatus:r.status}};
    return {rpc,tools:async()=>(await rpc("tools/list",{})).result.tools.map(x=>x.name),call:async(name,args)=>{const r=await rpc("tools/call",{name,arguments:args});return r.result?{...JSON.parse(r.result.content[0].text),...(r.result.isError?{isError:true}:{})}:r;}};
  };
  const eventKey="whsec_"+randomBytes(32).toString("base64");
  let eventSubscription;
  const bearer = seat => /^bearer (aot_[A-Za-z0-9_-]{43})$/m.exec(seat.out)[1];
  const bearers = {};
  for (const seat of SEATS) bearers[seat] = bearer(await operator("seat", "issue", seat, "2"));

  await t.test("core refuses to start with meetings on until the reviewed function exists and seat_core may run it", async () => {
    await assert.rejects(startCore({ paths, Pool, db, env: ON }), { code: "E_MEETING_UNAVAILABLE" });
    assert.equal((await operator("account","meeting","migrate")).code,0);
    await assert.rejects(startCore({ paths, Pool, db, env: ON }), { code: "E_MEETING_UNAVAILABLE" }, "no EXECUTE for seat_core yet");
    assert.equal((await operator("account","meeting","migrate")).code,0);
    assert.equal((await operatorCoreRoles()).code,0);
    const predicate="account_synthetic.meeting_request_is_pending(text,text,text,text)";
    const projection="account_synthetic.read_owner_meeting_status(text,text,text,text,text,text)";
    const privilege=async (role,fn,kind)=>(await sql("SELECT pg_catalog.has_function_privilege($1,$2,$3)::text AS allowed",[role,fn,kind])).rows[0].allowed;
    for(const [role,fn,allowed] of [["seat_core",predicate,"true"],["seat_account",predicate,"false"],
      ["seat_account",projection,"true"],["seat_core",projection,"false"],["public",predicate,"false"],["public",projection,"false"]]){
      assert.equal(await privilege(role,fn,"EXECUTE"),allowed);
      assert.equal(await privilege(role,fn,"EXECUTE WITH GRANT OPTION"),"false");
    }
    core = await startCore({ paths, Pool, db, env: ON });
    await startEdge();
  });

  if(DIRECT) await t.test("direct Dot local socket rejects external seats, relay socket rejects Dot, mismatched key room refuses both",async()=>{
    const local=edgeEnv.CONNECTOR_EDGE_DOT_DIRECT_SOCKET,remote=edgeEnv.CONNECTOR_EDGE_SOCKET;
    assert.equal((await stat(local)).mode&0o777,0o600);assert.equal((await stat(remote)).mode&0o777,0o600);
    for(const seat of ["claude","grok"])await assert.rejects(edgeOpen(bearers[seat],local),{actual:401});
    await assert.rejects(edgeOpen(bearers.dot,remote),{actual:401});
    await edge.close();edge=null;
    await assert.rejects(startConnectorEdge(loadEdgeConfig({...edgeEnv,CONNECTOR_EDGE_ROOM_ID:"room-test-other"})),{reason:"service_key_room"});
    await startEdge();
  });
  const open = edgeOpen;
  // One session per seat on this gateway (the gateway bounds sessions per credential).
  let dot, claude, grok;

  await t.test("the whole meeting through the gateway tools; answers carry authorityStatus only; the decision alone creates no task or N3 decision", async () => {
    [dot, claude, grok] = [await open(bearers.dot), await open(bearers.claude), await open(bearers.grok)];
    assert.deepEqual((await dot.tools()).filter(name => MEETING.includes(name)), MEETING);
    assert.deepEqual((await claude.tools()).filter(name => MEETING.includes(name)), ["office_meeting_read", "office_meeting_contribute"]);
    const tasks = await count("task:%");
    const requestId = IDS[0];
    const opened = await dot.call("office_meeting_open", { requestId, agenda: "Plan the fictional request" });
    assert.deepEqual([opened.phase, opened.authorityStatus, opened.replayed], ["proposal", "current", false]);
    const beforeStatus=await statusOf(requestId);
    assert.equal(beforeStatus.status,200);
    assert.equal(beforeStatus.body.meeting.phase,"proposal");
    assert.equal(beforeStatus.body.meeting.authorityStatus,"unconfirmed");
    const by = { dot, claude, grok };
    for (const phase of ["proposal", "review", "revision"]) {
      for (const seat of SEATS) {
        const result = await by[seat].call("office_meeting_contribute", { requestId, phase, content: CONTENT[phase](seat) });
        assert.equal(result.authorityStatus, "current", JSON.stringify(result));
      }
    }
    const decided = await dot.call("office_meeting_decide", PLAN(requestId));
    assert.deepEqual([decided.authorityStatus, decided.decision.workstreams.length], ["current", 3]);
    const read = await grok.call("office_meeting_read", { requestId });
    assert.equal(read.phase, "decided");
    for (const answer of [opened, decided, read]) assert.doesNotMatch(JSON.stringify(answer), /"(authority|generation|epochs?)"/);
    assert.equal(await count("task:%"), tasks, "a decision creates no task");
    assert.equal(Number((await sql("SELECT count(*)::int AS n FROM account_synthetic.account_task_request_decisions")).rows[0].n), 0);
    assert.equal((await dot.call("office_meeting_decide", PLAN(requestId))).replayed, true);
    // Actual A4 product dispatch: two sockets, actual A3 handler and C5 transaction.
    const input={requestId,tasks:dispatchTasksOf(dispatchPlanFor(requestId,decided.decision))};
    dispatchInput=input;
    assert.ok((await dot.tools()).includes("office_meeting_dispatch"));
    assert.ok(!(await claude.tools()).includes("office_meeting_dispatch"));
    assert.ok(!(await grok.tools()).includes("office_meeting_dispatch"));
    const lead=await claude.call("office_meeting_dispatch",input);
    assert.notEqual(lead.status,"dispatched");
    const changed=await dot.call("office_meeting_dispatch",{...input,tasks:[{...input.tasks[0],title:"Changed title"},...input.tasks.slice(1)]});
    assert.equal(changed.code,"E_PLAN_MISMATCH");
    assert.equal(await count("task:%"),tasks);
    const completed=await dot.call("office_meeting_dispatch",input);
    assert.equal(completed.status,"dispatched",JSON.stringify(completed));
    assert.deepEqual(Object.keys(completed).sort(),["decidedAt","replayed","requestId","status","tasks"]);
    assert.equal(completed.replayed,false);
    assert.equal(await count("task:%"),tasks+3);
    const replay=await dot.call("office_meeting_dispatch",input);
    assert.equal(replay.replayed,true);
    assert.deepEqual(replay.tasks,completed.tasks);
    assert.equal(await count("task:%"),tasks+3);
    assert.doesNotMatch(JSON.stringify([completed,replay]),/"(authority|generation|epochs?|grantRef|digest)"/);
  });

  await t.test("the lifecycle gate behind the link reads a meeting-linked task while meetings are on; internal creation is not a tool", async () => {
    const task = await claude.call("office_task_read", { taskId: `tr-${IDS[0]}-1` });
    assert.deepEqual([task.isError, task.assignee], [undefined, "claude"], JSON.stringify(task));
    assert.ok(!(await dot.tools()).some(name => /create/i.test(name) && name !== "office_task_write"), "no creation tool");
    const ordinary = await dot.call("office_task_write", createdFor("task-ordinary-1", "claude"));
    assert.deepEqual([ordinary.isError, ordinary.code], [true, "E_MEETING_ONLY_CREATION"], "strict: no fresh ordinary task while meetings are on");
    const direct = await dot.call("office_task_write", createdFor(`tr-${IDS[2]}-1`, "claude"));
    assert.equal(direct.isError, true, "nor a task in a meeting's own ID namespace");
  });

  await t.test("fake VPC binding -> actual local mTLS relay -> actual Edge core PostgreSQL: metadata, anonymous 401, scoped MCP read",async()=>{
    const host=edgeEnv.CONNECTOR_EDGE_PUBLIC_HOST,origin="https://"+host;
    const tlsDir=join(root,"tls-fixture");await mkdir(tlsDir,{mode:0o700});
    const certs=async()=>{
      const run=args=>execFileSync("openssl",args,{cwd:tlsDir,stdio:"ignore"});
      for(const name of ["server","client"]){
        run(["req","-x509","-newkey","ec","-pkeyopt","ec_paramgen_curve:P-256","-nodes","-keyout",name+"-ca.key","-out",name+"-ca.pem","-days","1","-subj","/CN=Fictional "+name+" CA"]);
        run(["req","-newkey","ec","-pkeyopt","ec_paramgen_curve:P-256","-nodes","-keyout",name+".key","-out",name+".csr","-subj","/CN="+(name==="server"?host:"Fictional Tunnel")]);
        if(name==="server")await writeFile(join(tlsDir,"ext.cnf"),"subjectAltName=DNS:"+host+"\n");
        run(["x509","-req","-in",name+".csr","-CA",name+"-ca.pem","-CAkey",name+"-ca.key","-CAcreateserial","-out",name+".pem","-days","1",...(name==="server"?["-extfile","ext.cnf"]:[])]);
        await chmod(join(tlsDir,name+".key"),0o600);await chmod(join(tlsDir,name+".pem"),0o644);await chmod(join(tlsDir,name+"-ca.pem"),0o644);
      }
    };
    await certs();
    const relayDir=join(root,"relay-fixture"),control=join(root,"relay-control-fixture");
    await mkdir(relayDir,{mode:0o700});await mkdir(control,{mode:0o700});await writeFile(join(control,"run"),"");
    const relaySocket=join(relayDir,"relay.sock");
    const config=loadRelayConfig({CONNECTOR_RELAY_ENABLED:"true",CONNECTOR_RELAY_LISTEN:relaySocket,CONNECTOR_RELAY_TLS_CERT:join(tlsDir,"server.pem"),CONNECTOR_RELAY_TLS_KEY:join(tlsDir,"server.key"),CONNECTOR_RELAY_CLIENT_CA:join(tlsDir,"client-ca.pem"),CONNECTOR_RELAY_EDGE_SOCKET:edgeEnv.CONNECTOR_EDGE_SOCKET,CONNECTOR_RELAY_PUBLIC_HOST:host,CONNECTOR_RELAY_CONTROL:control,CONNECTOR_RELAY_OAUTH:"true"});
    const relay=await startRelay(config);
    try{
      const ca=await readFile(join(tlsDir,"server-ca.pem")),cert=await readFile(join(tlsDir,"client.pem")),key=await readFile(join(tlsDir,"client.key"));
      const binding={fetch:async r=>{
        const body=r.body?Buffer.from(await r.arrayBuffer()):undefined,url=new URL(r.url);
        assert.equal(url.origin,origin);
        return new Promise((resolve,reject)=>{
          const q=httpsRequest({socketPath:relaySocket,servername:host,ca,cert,key,agent:false,setHost:false,method:r.method,path:url.pathname+url.search,headers:{...Object.fromEntries(r.headers),host}},res=>{
            const chunks=[];res.on("data",c=>chunks.push(c));res.on("end",()=>resolve(new Response([204,205,304].includes(res.statusCode)?null:Buffer.concat(chunks),{status:res.statusCode,headers:res.headers})));
          });q.on("error",reject);q.end(body);
        });
      }};
      const workerEnv={INGRESS_ENABLED:"true",INGRESS_PUBLIC_HOST:host,INGRESS_OAUTH:"true",EDGE:binding};
      const send=(path,{method="GET",payload,headers={}}={})=>{
        const body=payload?JSON.stringify(payload):undefined;
        return handleIngress(new Request(origin+path,{method,body,headers:{...(body?{"content-type":"application/json","content-length":String(Buffer.byteLength(body))}:{}),...headers}}),workerEnv);
      };
      let res=await send("/.well-known/oauth-protected-resource/mcp");assert.equal(res.status,200);assert.equal((await res.json()).resource,origin+"/mcp");
      res=await send("/.well-known/oauth-authorization-server");assert.equal(res.status,200);assert.equal((await res.json()).issuer,origin);
      const payload={jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:GATEWAY_PROTOCOL_VERSIONS.at(-1),capabilities:{},clientInfo:{name:"local-fictional-vpc",version:"1"}}};
      const accept={accept:"application/json, text/event-stream"};
      res=await send("/mcp",{method:"POST",payload,headers:accept});assert.equal(res.status,401);assert.match(res.headers.get("www-authenticate"),/resource_metadata/);
      if(DIRECT){res=await send("/mcp",{method:"POST",payload,headers:{...accept,authorization:"Bearer "+bearers.dot}});assert.equal(res.status,401);}
      const auth={...accept,authorization:"Bearer "+bearers.grok};
      res=await send("/mcp",{method:"POST",payload,headers:auth});assert.equal(res.status,200);
      const session=res.headers.get("mcp-session-id"),version=(await res.json()).result.protocolVersion;
      assert.ok(session);
      Object.assign(auth,{"mcp-session-id":session,"mcp-protocol-version":version});
      res=await send("/mcp",{method:"POST",payload:{jsonrpc:"2.0",method:"notifications/initialized"},headers:auth});assert.equal(res.status,202);
      res=await send("/mcp",{method:"POST",payload:{jsonrpc:"2.0",id:2,method:"tools/list",params:{}},headers:auth});assert.equal(res.status,200);
      const listed=(await res.json()).result.tools.map(x=>x.name);assert.ok(listed.includes("office_task_read"));assert.ok(!listed.includes("office_meeting_dispatch"));
      res=await send("/mcp",{method:"POST",payload:{jsonrpc:"2.0",id:3,method:"tools/call",params:{name:"office_task_read",arguments:{taskId:`tr-${IDS[0]}-3`}}},headers:auth});
      assert.equal(res.status,200);
      const result=(await res.json()).result;assert.equal(result.isError,undefined);
      assert.equal(JSON.parse(result.content[0].text).assignee,"grok");
    }finally{await relay.close();}
  });
  await t.test("three linked workstreams: actual MCP task lifecycle, bound report proof, rework, independent verification and Dot close", async () => {
    const clients={dot,claude,grok};
    const subscribe=await dot.rpc("events/subscribe",{name:"office.completion.ready",arguments:{},delivery:{mode:"webhook",url:"https://dot.office-synthetic.net/hooks/office",secret:eventKey},cursor:null});
    assert.match(subscribe.result?.id??"",/^sub_/);
    eventSubscription=subscribe.result.id;
    const refused=await claude.rpc("events/list");assert.ok(refused.error);

    const ids=[1,2,3].map(n=>`tr-${IDS[0]}-${n}`);
    const request=(taskId,attempt,eventId,expectedVersion,type,payload={})=>({schema:"ai-office.write.v1",synthetic:true,taskId,attempt,eventId,expectedVersion,type,payload});
    const write=(seat, ...args)=>clients[seat].call("office_task_write", request(...args));
    const ok=async (seat,...args)=>{const r=await write(seat,...args);assert.equal(r.isError,undefined,JSON.stringify(r));return r;};
    const report={checklist:[{criterionId:"c1",selfReported:"pass",inlineEvidence:"Fictional observation"}],limitations:[]};
    const checks=result=>[{criterionId:"c1",result,method:"Independent check"}];
    const verify=reportEventId=>({schema:"ai-office.verification.v1",synthetic:true,reportEventId,checks:checks("pass")});
    const specs=[["claude","grok"],["dot","claude"],["grok","dot"]];
    for (let i=0;i<3;i++) {
      const id=ids[i],[worker,verifier]=specs[i],outsider=SEATS.find(x=>x!==worker&&x!==verifier);
      const read=await clients[verifier].call("office_task_read",{taskId:id});
      assert.equal(read.meeting.verifier,verifier);
      if(outsider!=="dot")assert.equal((await clients[outsider].call("office_task_read",{taskId:id})).code,"E_FORBIDDEN");
      assert.equal((await write(verifier,id,1,"unauthorized",1,"task.acknowledged")).code,"E_FORBIDDEN");
      await ok(worker,id,1,"ack1",1,"task.acknowledged");
      await ok(worker,id,1,"start1",2,"task.started");
      await ok(worker,id,1,"report1",3,"task.reported",i===1?{...report,subAgentLabel:"codex"}:report);
      assert.equal((await write(worker,id,1,"self",4,"task.verified",verify("report1"))).code,"E_FORBIDDEN");
      assert.equal((await write("dot",id,1,"premature",4,"task.closed")).code,"E_INVALID_TRANSITION");
      const inbox=await clients[verifier].call("office_inbox_read",{cursor:null,limit:50});
      assert.ok(inbox.items.some(x=>x.eventRef.taskId===id&&x.eventRef.eventId==="report1"&&x.requires==="verification"));
      const event=await clients[verifier].call("office_event_read",{taskId:id,attempt:1,eventId:"report1"});
      assert.equal(event.actor.seat,worker);
      assert.ok(!Object.hasOwn(event.actor,"grantRef"));
      if (i===1) {
        await ok(verifier,id,1,"rework",4,"task.needs_work",{reason:"Missing independent artifact",reportEventId:"report1",checks:checks("fail")});
        assert.equal((await write(verifier,id,1,"stale",5,"task.verified",verify("report1"))).code,"E_STALE_ATTEMPT");
        await ok(worker,id,2,"ack2",5,"task.acknowledged");
        await ok(worker,id,2,"start2",6,"task.started");
        await ok(worker,id,2,"report2",7,"task.reported",{...report,subAgentLabel:"codex"});
        assert.equal((await write(verifier,id,2,"oldreport",8,"task.verified",verify("report1"))).code,"E_REPORT_MISMATCH");
        await ok(verifier,id,2,"verify2",8,"task.verified",verify("report2"));
        closeRequest=request(id,2,"close2",9,"task.closed");
      } else {
        await ok(verifier,id,1,"verify1",4,"task.verified",verify("report1"));
        closeRequest=request(id,1,"close1",5,"task.closed");
      }
      if(verifier!=="dot")assert.equal((await clients[verifier].call("office_task_write",closeRequest)).code,"E_FORBIDDEN");
      const closed=await dot.call("office_task_write",closeRequest);
      assert.equal(closed.isError,undefined,JSON.stringify(closed));
      assert.equal((await dot.call("office_task_read",{taskId:id})).state,"closed");
      assert.equal((await dot.call("office_task_write",closeRequest)).event.seq,closed.event.seq);
    }
    assert.ok(await count("outbox:%")>0);
    // Exact recipient semantics across three seats. Dot's coordination copy is not a verifier grant.
    const dotInbox=await dot.call("office_inbox_read",{cursor:null,limit:50});
    const dotItem=(id,eventId)=>dotInbox.items.find(x=>x.eventRef.taskId===id&&x.eventRef.eventId===eventId);
    assert.equal(dotItem(ids[0],"report1").requires,null,"Claude report: Dot observes, Grok verifies");
    assert.equal(dotItem(ids[2],"report1").requires,"verification","Grok report: Dot is designated verifier");
    assert.equal(dotItem(ids[1],"report1"),undefined,"Dot's own report does not notify itself");
    assert.equal(dotItem(ids[1],"report2"),undefined,"nor its second attempt");
    assert.ok(dotItem(ids[0],"verify1"),"Grok verification appears for Dot coordination");
    assert.ok(dotItem(ids[1],"verify2"),"Claude verification appears for Dot coordination");
    assert.equal(dotItem(ids[2],"verify1"),undefined,"Dot's own verification does not notify itself");
    const claudeInbox=await claude.call("office_inbox_read",{cursor:null,limit:50});
    assert.ok(claudeInbox.items.some(x=>x.eventRef.taskId===ids[0]&&x.eventRef.eventId==="verify1"));
    assert.equal(claudeInbox.items.some(x=>x.eventRef.taskId===ids[2]&&x.eventRef.eventId==="report1"),false);
    const grokInbox=await grok.call("office_inbox_read",{cursor:null,limit:50});
    assert.ok(grokInbox.items.some(x=>x.eventRef.taskId===ids[2]&&x.eventRef.eventId==="verify1"));
    assert.equal(grokInbox.items.some(x=>x.eventRef.taskId===ids[1]&&x.eventRef.eventId==="report2"),false);
    // Opaque ACK from another seat is not transferable.
    assert.equal((await grok.call("office_inbox_ack",{ackCursor:claudeInbox.items.at(-1).ackCursor})).isError,true);
    await core.events.runtime.tick();
    const receipts=core.events.callback.receipts();
    assert.deepEqual([...new Set(receipts.map(r=>JSON.parse(r.body).data.taskId))].sort(),[ids[0],ids[2]].sort(),"Dot receives report notifications for both other seats, never its own");
    assert.equal(receipts.length,2,"exactly one notification for each committed report visible in Dot inbox");
    await core.events.runtime.tick();
    assert.equal(core.events.callback.receipts().length,2,"sweep does not redeliver already settled notifications");
    for(const receipt of receipts){
      const envelope=JSON.parse(receipt.body);
      assert.ok(ids.includes(envelope.data.taskId));
      assert.equal(receipt.subscriptionId,eventSubscription);
      assert.ok(signatureValid(receipt.signature,eventKey,receipt.id,receipt.timestamp,receipt.body));
    }
    for(const seat of SEATS) {
      const inbox=await clients[seat].call("office_inbox_read",{cursor:null,limit:50});
      assert.ok(inbox.items.length>0);
      const cursor=inbox.items.at(-1).ackCursor;
      assert.ok(cursor);
      const ack=await clients[seat].call("office_inbox_ack",{ackCursor:cursor});
      assert.equal(ack.isError,undefined,JSON.stringify(ack));assert.equal(ack.pending,0);
    }
  });

  await t.test("restart PG/core/edge/Account, exact dispatch/closure replay and actual owner HTTP readback", async () => {
    const before=[await count("task:%"),await count("event:%"),await count("outbox:%")];
    await account.close();account=null;await edge.close();edge=null;await core.close();
    // Verify product sockets and pooled app sessions are gone before restarting the database.
    // This avoids racing server SIGINT against asynchronous socket-close callbacks in the test driver.
    let openConnections;
    for(let i=0;i<50;i++){
      openConnections=Number((await sql("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname='office_seat_test' AND pid<>pg_backend_pid()")).rows[0].n);
      if(openConnections===0)break;
      await new Promise(r=>setTimeout(r,20));
    }
    assert.equal(openConnections,0,"no lingering DB connection after closing actual services");
    await superuser.end();superuser=null;
    await new Promise(r=>setTimeout(r,100));
    await postgres.stop();await startPG();core=await startCore({paths,Pool,db,env:ON});await startEdge();await startOwner();
    const reopened=edgeOpen;
    [dot,claude,grok]=await Promise.all(SEATS.map(s=>reopened(bearers[s])));
    assert.ok(Array.isArray((await dot.rpc("events/list")).result?.events));
    assert.equal((await dot.call("office_meeting_dispatch",dispatchInput)).replayed,true);
    assert.equal((await dot.call("office_task_write",closeRequest)).isError,undefined);
    assert.deepEqual([await count("task:%"),await count("event:%"),await count("outbox:%")],before);
    for(const client of [dot,claude,grok]){
      const inbox=await client.call("office_inbox_read",{cursor:null,limit:50});
      assert.equal(inbox.items.length,0);
    }
    // Actual owner HTTP readback with the same pre-restart authenticated cookie.
    const board=await ownerGet("/test-seat/board");
    assert.equal(board.status,200);assert.equal(board.body.available,true);
    assert.deepEqual(board.body.board.tasks.map(t=>[t.assignee,t.state]).sort(),[["claude","closed"],["dot","closed"],["grok","closed"]]);
    assert.equal(board.body.board.tasks.find(t=>t.assignee==="dot").attempt,2);
    assert.ok(board.body.board.events.some(e=>e.type==="task.needs_work"));
    const status=await statusOf(IDS[0]);assert.equal(status.status,200);
    assert.equal(status.body.meeting.authorityStatus,"unconfirmed");assert.equal(status.body.meeting.phase,"decided");
    assert.equal(status.body.meeting.decision.workstreams.length,3);
    assert.equal(Object.hasOwn(status.body.meeting,"contributions"),false,"owner status exposes only counts/submitted names, not private conversation");
    assert.doesNotMatch(JSON.stringify(status.body),/"(authority|generation|epochs?|grantRef|digest)"/);
    for(const seat of SEATS)assert.ok(!JSON.stringify(status.body).includes(seat+" plan"));
    const listing=await ownerGet("/api/task-requests");
    assert.deepEqual(listing.body.requests.find(r=>r.requestId===IDS[0]).decision.taskIds,[1,2,3].map(n=>`tr-${IDS[0]}-${n}`));
    assert.doesNotMatch(JSON.stringify([board.body,status.body,listing.body]),/grant-seat|seat-credential|aot_/);
    // Fictional second owner session seeded only to test cross-owner denial in this same office; actual HTTP route.
    const otherToken=createHash("sha256").update("fictional-other-owner").digest("base64url");
    const hash=x=>createHash("sha256").update(x).digest("hex");
    await sql("INSERT INTO account_synthetic.accounts (environment,account_id) VALUES ('test','owner-foreign')");
    await sql("INSERT INTO account_synthetic.account_memberships (environment,office_id,account_id,role) VALUES ('test','office-acct-n7','owner-foreign','owner')");
    await sql("INSERT INTO account_synthetic.account_sessions (environment,token_hash,account_id,csrf_hash,expires_at,idle_expires_at) VALUES ('test',$1,'owner-foreign',$2,$3,$3)",[hash(otherToken),hash("foreign-csrf"),Date.now()+86400000]);
    assert.equal((await callAccount(`/api/task-requests/${IDS[0]}/meeting`,{headers:{cookie:"__Host-office-account-test="+otherToken}})).status,404);
    assert.equal((await callAccount(`/api/task-requests/${IDS[0]}/meeting`)).status,401);
    assert.equal((await callAccount(`/api/task-requests/${IDS[0]}/meeting`,{headers:{cookie:"__Host-office-account-test="+bearers.dot}})).status,401);
  });

  await t.test("with meetings on, core refuses N3's accept; Dot may still decline with a reason", async () => {
    const accept = await dot.call("office_task_request_decide", { requestId: IDS[1], decision: "accept", tasks: [{ assignee: "claude",
      title: "Fictional bypass", acceptance: [{ id: "c1", check: "A fictional check", evidence: "A fictional evidence" }] }] });
    assert.deepEqual([accept.isError, accept.code], [true, "E_MEETING_REQUIRED"]);
    assert.equal(Number((await sql("SELECT count(*)::int AS n FROM account_synthetic.account_task_request_decisions")).rows[0].n), 1);
    const declined = await dot.call("office_task_request_decide", { requestId: IDS[1], decision: "decline", reason: "Fictional decline" });
    assert.equal(declined.status, "declined");
    const late = await dot.call("office_meeting_open", { requestId: IDS[1], agenda: "Too late" });
    assert.equal(late.code, "E_UNKNOWN_REQUEST", "a declined request gets no meeting");
  });

  await t.test("exact room and current authority: another room is refused; a reissued seat makes the open meeting stale", async () => {
    const elsewhere = gatewayFor(paths, { meeting: { environment: "test", officeId: room.officeId, roomId: "room-test-other" } });
    assert.equal((await (await elsewhere(bearers.dot)).call("office_meeting_read", { requestId: IDS[0] })).code, "E_ROOM_MISMATCH");
    assert.equal((await dot.call("office_meeting_open", { requestId: IDS[2], agenda: "Second plan" })).authorityStatus, "current");
    const fresh = bearer(await operator("seat", "issue", "claude", "2"));
    assert.equal((await dot.call("office_meeting_read", { requestId: IDS[2] })).authorityStatus, "stale");
    const before = await count("meeting-thread:%");
    const refused = await (await open(fresh)).call("office_meeting_contribute", { requestId: IDS[2], phase: "proposal",
      content: CONTENT.proposal("claude") });
    assert.equal(refused.code, "E_MEETING_AUTHORITY_STALE");
    assert.equal(await count("meeting-thread:%"), before);
    assert.equal((await dot.call("office_meeting_read", { requestId: IDS[0] })).authorityStatus, "stale", "the decided one too, now");
    const ownerStatus=await statusOf(IDS[0]);assert.equal(ownerStatus.status,200);
    assert.equal(ownerStatus.body.meeting.authorityStatus,"stale");
    assert.equal((await callAccount("/auth/logout",{method:"POST",headers:{origin:account.origin,...auth}})).status,204);
    assert.equal((await statusOf(IDS[0])).status,401);
    assert.equal((await ownerGet("/test-seat/board")).status,401);
  });

  await t.test("off: without AI_OFFICE_MEETING core serves no meeting path and the gateway lists no meeting tool", async () => {
    await edge.close();edge=null;await core.close();
    core = await startCore({ paths, Pool, db, env: { AI_OFFICE_TASK_TRIAGE: "true" } });
    const plain = await gatewayFor(paths, { triage: true })(bearers.dot);
    assert.deepEqual((await plain.tools()).filter(name => MEETING.includes(name)), []);
    const stale = await gatewayFor(paths, { meeting: { environment: "test", officeId: room.officeId, roomId: room.roomId } })(bearers.dot);
    assert.equal((await stale.call("office_meeting_read", { requestId: IDS[0] })).code, "E_DENIED", "core answers 404; nothing is read");
    const write = await stale.call("office_meeting_open", { requestId: IDS[2], agenda: "Second plan" });
    assert.equal(write.httpStatus, 504, "a write the gateway cannot confirm is an unknown outcome");
    const fresh = bearer(await operator("seat", "issue", "claude", "2"));
    const task = await (await gatewayFor(paths, {})(fresh)).call("office_task_read", { taskId: `tr-${IDS[0]}-1` });
    assert.equal(task.isError, true, "without the linked lifecycle a v2 task fails closed");
    const legacy = await stale.call("office_task_write", createdFor("task-ordinary-1", "claude"));
    assert.equal(legacy.isError, undefined, "meetings off: ordinary creation as before, " + JSON.stringify(legacy));
  });
  await t.test("expired and revoked fictional seats refused at real gateway; no task writes", async () => {
    const countBefore=await count("event:%");
    const digest=createHash("sha256").update(bearers.grok).digest("hex");
    // Simulated elapsed credential time in test-only database; no clock manipulation or real credential.
    const result=await sql(`UPDATE office_synthetic.room_records
      SET value=jsonb_set(jsonb_set(value::jsonb,'{issuedAt}',to_jsonb($1::bigint)),'{expiresAt}',to_jsonb($2::bigint))
      WHERE environment='test' AND office_id=$3 AND room_id=$4 AND record=$5 RETURNING record`,
      [Date.now()-7200000,Date.now()-3600000,room.officeId,room.roomId,"seat-credential:"+digest]);
    assert.equal(result.rows.length,1);
    const gateway=buildGateway({paths,enabled:true});
    const init=async bearer=>gateway.handle({method:"POST",path:"/mcp",body:Buffer.from(JSON.stringify({jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:GATEWAY_PROTOCOL_VERSIONS.at(-1),capabilities:{},clientInfo:{name:"fixture",version:"1"}}})),headers:{host:`${GATEWAY.alias}:${GATEWAY.port}`,authorization:"Bearer "+bearer,"content-type":"application/json",accept:"application/json, text/event-stream"}});
    assert.equal((await init(bearers.grok)).status,401,"expired");
    assert.equal((await operator("seat","revoke","dot")).code,0);
    assert.equal((await init(bearers.dot)).status,401,"revoked");
    assert.equal(await count("event:%"),countBefore);
  });

});
