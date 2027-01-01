// N7-A2 end to end on a local PostgreSQL (ROOM_PG_BIN, non-root), without Docker: the runtime's own core with
// AI_OFFICE_MEETING (and N3 triage) on, Dot's strict PostgreSQL meetings, and the gateway handler in process asking core
// over the existing link socket. The reviewed meeting function and seat_core's EXECUTE are applied here by the
// superuser fixture, standing in for the operator's separately reviewed migration and grant. Fictional owner requests
// are written as N1's intake stores them. No TCP port, network, provider or real credential.
import assert from "node:assert/strict";
import { appendFile, chmod, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GATEWAY_PROTOCOL_VERSIONS } from "../../cloudflare-room/src/office-mcp-gateway.mjs";
import { readMeetingThread } from "../../cloudflare-room/src/office-room-meeting-thread.mjs";
import { migrateMeetingRequests } from "../../cloudflare-room/src/office-room-meeting-thread-pg.mjs";
import { createSeatCheckpoint } from "../../cloudflare-room/src/office-room-seat-authority.mjs";
import { createSeatCredentialTaskGate } from "../../cloudflare-room/src/office-room-seat-credential.mjs";
import { inRoomTransaction } from "../../cloudflare-room/src/office-room-task-request-triage.mjs";
import { Pool } from "../../cloudflare-room/test/support/pg-test-client.mjs";
import { CORE_ROLE, migrateRole } from "./db-roles.mjs";
import { readConfig, readOwnerFile } from "./files.mjs";
import { GATE_LIMITS, GATEWAY, layout } from "./layout.mjs";
import { MEETING_DISPATCH_GATE } from "./meeting.mjs";
import { createdFor } from "./probe.mjs";
import { runOperator } from "./operator.mjs";
import { buildGateway, runPostgres, startCore } from "./roles.mjs";

const trustRolesOnSocket = pgData => appendFile(join(pgData, "pg_hba.conf"), "local office_seat_test seat_core,seat_account trust\n");
const ROOM = ["--office", "office-test-n7", "--room", "room-test-n7"];
const FN = "account_synthetic.meeting_request_is_pending(text,text,text,text)";
const IDS = ["71717171-7171-4171-8171-717171717171", "72727272-7272-4272-8272-727272727272", "73737373-7373-4373-8373-737373737373"];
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
  workstreams: [ws("draft", "claude", "grok"), ws("build", "dot", "claude", { delegate: "codex" }), ws("coordinate", "dot", "grok")] });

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
      tools: async () => (await rpc("tools/list", {})).result.tools.map(tool => tool.name),
      call: async (name, args) => {
        const reply = await rpc("tools/call", { name, arguments: args });
        return reply.result ? { ...JSON.parse(reply.result.content[0].text), ...(reply.result.isError ? { isError: true } : {}) } : reply;
      },
    };
  };
}

test("N7-A2: meetings on the real roles, over core's existing link socket, default off", async t => {
  const bin = process.env.ROOM_PG_BIN;
  assert.ok(bin, "ROOM_PG_BIN must name a PostgreSQL bin directory");
  assert.notEqual(process.getuid(), 0, "PostgreSQL does not run as root");
  const root = await mkdtemp(join(tmpdir(), "n7-meeting-pg-"));
  const paths = layout(root);
  const db = { host: paths.run, port: 5432 };
  let postgres, core, superuser;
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
  assert.equal((await operator("init", ...ROOM)).code, 0);
  await trustRolesOnSocket(paths.pgData);
  const controller = new AbortController();
  const done = runPostgres({ signal: controller.signal, say: () => {}, paths, bin, Pool, listen: "" });
  for (let i = 0; i < 300; i++) {
    try { await stat(paths.ready("postgres")); break; } catch { await new Promise(r => setTimeout(r, 50)); }
  }
  postgres = { stop: async () => { controller.abort(); await done; } };
  const room = await readConfig(paths.config);
  for (const args of [["account", "migrate"], ["owner", "migrate"], ["owner", "bootstrap", "--account-office", "office-acct-n7",
    "--account-room", "room-acct-n7", "--title", "Fictional N7 office"], ["account", "bind", "--account-office", "office-acct-n7",
    "--account-room", "room-acct-n7"], ["account", "requests", "migrate"], ["account", "triage", "migrate"], ["kill", "off"]]) {
    const result = await operator(...args);
    assert.equal(result.code, 0, args.join(" ") + ": " + result.err);
  }
  await sql("SELECT 1");
  await migrateRole({ pool: superuser, role: CORE_ROLE, password: readOwnerFile(paths.dbCoreSecret) });
  for (const [index, id] of IDS.entries()) {
    await sql(`INSERT INTO account_synthetic.account_task_requests (environment, request_id, account_office_id, office_id, room_id, account_id,
      request_key, title, description, status, created_at) VALUES ('test', $1, 'office-acct-n7', $2, $3, 'owner-local', $4, $5, '', 'pending', $6)`,
    [id, room.officeId, room.roomId, String(index).repeat(32), "Fictional request " + index, Date.now()]);
  }
  const ON = { AI_OFFICE_MEETING: "true", AI_OFFICE_TASK_TRIAGE: "true" };
  const bearer = seat => /^bearer (aot_[A-Za-z0-9_-]{43})$/m.exec(seat.out)[1];
  const bearers = {};
  for (const seat of SEATS) bearers[seat] = bearer(await operator("seat", "issue", seat, "2"));

  await t.test("core refuses to start with meetings on until the reviewed function exists and seat_core may run it", async () => {
    await assert.rejects(startCore({ paths, Pool, db, env: ON }), { code: "E_MEETING_UNAVAILABLE" });
    assert.deepEqual(await migrateMeetingRequests({ pool: superuser }), { status: "created" });
    await assert.rejects(startCore({ paths, Pool, db, env: ON }), { code: "E_MEETING_UNAVAILABLE" }, "no EXECUTE for seat_core yet");
    await sql(`GRANT EXECUTE ON FUNCTION ${FN} TO seat_core`);
    core = await startCore({ paths, Pool, db, env: ON });
  });

  const open = gatewayFor(paths, { triage: true, meeting: { environment: "test", officeId: room.officeId, roomId: room.roomId } });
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
    // Standing in for C4's dispatcher: Dot's internal creation, in one joined room transaction, with the dispatch options.
    const created = await inRoomTransaction(superuser, room, async ({ openStore }) => {
      const gate = createSeatCredentialTaskGate({ openStore, ...room, now: Date.now, limits: GATE_LIMITS.limits,
        requestsPerMinute: GATE_LIMITS.requestsPerMinute, cursorTtlMs: GATE_LIMITS.cursorTtlMs, enabled: true, profile: "test-seat",
        checkpoint: createSeatCheckpoint({ path: paths.checkpoint, ...room }), ...MEETING_DISPATCH_GATE });
      const port = openStore({ ...room, enabled: true, meetingTaskRecords: true,
        meetingRecordCheck: (value, scope, id) => readMeetingThread(value, scope, id) === value });
      return port.transaction(tx => gate.createMeetingTask(bearers.dot, { requestId, ordinal: 1 }, tx));
    });
    assert.ok(created);
    assert.equal(await count("task:%"), tasks + 1);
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

  await t.test("with meetings on, core refuses N3's accept; Dot may still decline with a reason", async () => {
    const accept = await dot.call("office_task_request_decide", { requestId: IDS[1], decision: "accept", tasks: [{ assignee: "claude",
      title: "Fictional bypass", acceptance: [{ id: "c1", check: "A fictional check", evidence: "A fictional evidence" }] }] });
    assert.deepEqual([accept.isError, accept.code], [true, "E_MEETING_REQUIRED"]);
    assert.equal(Number((await sql("SELECT count(*)::int AS n FROM account_synthetic.account_task_request_decisions")).rows[0].n), 0);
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
  });

  await t.test("off: without AI_OFFICE_MEETING core serves no meeting path and the gateway lists no meeting tool", async () => {
    await core.close();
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
});
