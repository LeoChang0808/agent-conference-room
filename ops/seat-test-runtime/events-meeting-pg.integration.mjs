// Regression for N7 meeting-linked committed completion callbacks. Real disposable PostgreSQL, real seat,
// meeting, dispatch and strict lifecycle adapters, real startCoreEvents, only synthetic callback transport.
// The independent runtime events-pg fixture covers the signed link and role privileges. No network or real grant.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startCluster } from "../../cloudflare-room/test/support/pg-test-cluster.mjs";
import { ACCOUNT, LIMITS, ROOM, hashOf, seatRoom, seedAccounts } from "../../cloudflare-room/test/support/test-seat-board-harness.mjs";
import { created, report, secret, write } from "../../cloudflare-room/test/contracts/mcp-events-integration-world.mjs";
import { signatureValid } from "../../cloudflare-room/test/contracts/mcp-events-delivery-cases.mjs";
import { bindTestSeatRoom, migrateTestSeatBoard } from "../../cloudflare-room/src/office-account-test-seat-setup.mjs";
import { createSeatCheckpoint } from "../../cloudflare-room/src/office-room-seat-authority.mjs";
import { createSeatCredentialTaskGate } from "../../cloudflare-room/src/office-room-seat-credential.mjs";
import { createPgRoomStoragePort } from "../../cloudflare-room/src/office-room-storage-pg.mjs";
import { createPgTaskRequestService, migrateTaskRequests } from "../../cloudflare-room/src/office-account-task-request.mjs";
import { migrateTaskRequestTriage } from "../../cloudflare-room/src/office-room-task-request-triage.mjs";
import { createPgRoomMeetingThreads, migrateMeetingRequests } from "../../cloudflare-room/src/office-room-meeting-thread-pg.mjs";
import { createPgMeetingDispatch } from "../../cloudflare-room/src/office-room-meeting-dispatch-pg.mjs";
import { dispatchTasksOf, dispatchPlanFor } from "../../cloudflare-room/src/office-room-meeting-dispatch.mjs";
import { createEphemeralServiceIdentity } from "../../cloudflare-room/src/office-core-service-identity.mjs";
import { enableEvents, startCoreEvents } from "./events.mjs";
import { setKill } from "./files.mjs";
import { sleep } from "./roles.mjs";

const hash = value => createHash("sha256").update(value).digest("hex");
const seats = ["dot", "claude", "grok"];
const phases = ["proposal", "review", "revision"];
const content = {
  proposal: seat => ({ text: seat + " plan", evidence: "fictional", uncertainty: "none" }),
  review: seat => ({ reviews: seats.filter(of => of !== seat).map(of => ({ of, text: "reviewed " + of })) }),
  revision: seat => ({ text: seat + " agrees", unresolved: [] }),
};
const acceptance = [{ id: "ok", check: "Check", evidence: "Inline" }];
const streams = [
  { id: "build", owner: "claude", verifier: "grok", title: "Fictional build", acceptance },
  { id: "qa", owner: "grok", verifier: "dot", title: "Fictional QA", acceptance },
  { id: "plan", owner: "dot", verifier: "claude", title: "Fictional plan", acceptance },
];
async function query(pool, sql, values) {
  const client = await pool.connect();
  try { return await client.query(sql, values); } finally { client.release(); }
}
const eventInfo = receipt => JSON.parse(receipt.body).data;

test("N7 linked report callback recovery in operational event source; v1 legacy and mode-off unchanged", async t => {
  const cluster = await startCluster();
  const dir = await mkdtemp(join(tmpdir(), "n7-events-"));
  let pool, events;
  t.after(async () => {
    try { await events?.stop(); await pool?.end(); } finally { await cluster.remove(); await rm(dir, { recursive: true, force: true }); }
  });
  const admin = cluster.admin();
  await query(admin, "CREATE DATABASE n7_events");
  await admin.end();
  pool = cluster.database("n7_events", 16);
  for (const file of ["office-room-storage-postgres.sql", "office-account-read-postgres.sql", "office-account-test-seat-board-postgres.sql"]) {
    const sql = await readFile(new URL("../../cloudflare-room/schema/" + file, import.meta.url), "utf8");
    for (const statement of sql.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(pool, statement);
  }
  const now = Date.now;
  await migrateTestSeatBoard({ pool });
  await seedAccounts(pool, now(), [{ name: "owner-n7-event", office: ACCOUNT.officeId, role: "owner" }]);
  const { bearer, operator, gate: legacy } = await seatRoom({ pool, directory: dir, now });
  await bindTestSeatRoom({ pool, accountOfficeId: ACCOUNT.officeId, ...ROOM });
  await migrateTaskRequests({ pool }); await migrateTaskRequestTriage({ pool }); await migrateMeetingRequests({ pool });
  const checkpoint = createSeatCheckpoint({ path: join(dir, ROOM.roomId + ".checkpoint"), ...ROOM });
  const gate = { limits: LIMITS, requestsPerMinute: 60, cursorTtlMs: 900000, checkpoint };
  const strict = createSeatCredentialTaskGate({ openStore: scope => createPgRoomStoragePort({ pool, ...scope }), ...ROOM, now,
    ...gate, enabled: true, profile: "test-seat", meetingTasks: true, meetingOnlyCreation: true });
  const meeting = createPgRoomMeetingThreads({ pool, ...ROOM, now, gate, enabled: true });
  const owner = createPgTaskRequestService({ pool, ...ROOM, accountOfficeId: ACCOUNT.officeId, enabled: true });
  const dispatcher = createPgMeetingDispatch({ pool, ...ROOM, now, gate, enabled: true });
  const paths = { eventsKey: join(dir, "events.key"), eventsConfig: join(dir, "events.json"), control: join(dir, "control") };
  await mkdir(paths.control, { mode: 0o700 });
  await enableEvents({ pool, paths, events: { tenant: "tenant-n7-events", callbackHosts: ["dot.office-synthetic.net"] } });
  const options = { pool, paths, room: ROOM, checkpoint, identity: createEphemeralServiceIdentity(),
    seatGate: { handle: () => { throw new Error("unrelated seat route"); } }, now, sleep };
  const runtime = meetingOn => startCoreEvents({ ...options, ...(meetingOn === undefined ? {} : { meetingOn }) });
  events = runtime();
  assert.throws(() => runtime("true"), TypeError);
  const key = secret();
  const rpc = async (seat, method, params) => {
    const revalidate = () => strict.inspect(bearer[seat]);
    return events.runtime.route.handle({ seen: await revalidate(), method, params, revalidate });
  };
  const subscription = await rpc("dot", "events/subscribe", { name: "office.completion.ready", arguments: {},
    delivery: { mode: "webhook", url: "https://dot.office-synthetic.net/hooks/office", secret: key }, cursor: null });
  assert.match(subscription.result?.id ?? "", /^sub_/);
  assert.ok((await rpc("claude", "events/list")).error, "no lead events capability");
  const received = () => events.callback.receipts();
  const checkReceipts = expected => {
    assert.deepEqual(received().map(eventInfo).sort((a,b) => a.taskId.localeCompare(b.taskId)), expected);
    for (const receipt of received()) {
      assert.equal(receipt.subscriptionId, subscription.result.id);
      assert.ok(signatureValid(receipt.signature, key, receipt.id, receipt.timestamp, receipt.body));
    }
  };
  const complete = async (taskId, seat, gate = strict) => {
    await gate.write(bearer[seat], write(taskId, "task.acknowledged", 1, "a1", {}));
    await gate.write(bearer[seat], write(taskId, "task.started", 2, "a2", {}));
    const input = report(taskId);
    const first = await gate.write(bearer[seat], input);
    assert.equal((await gate.write(bearer[seat], input)).event.seq, first.event.seq, "exact report replay");
  };
  await legacy.write(bearer.dot, created("legacy"));
  await complete("legacy", "claude", legacy);
  await events.runtime.tick();
  checkReceipts([{ taskId: "legacy", officeEventId: "r3" }]);
  await events.runtime.tick();
  assert.equal(received().length, 1, "legacy duplicate suppressed");

  let requestNumber = 0;
  const linked = async () => {
    const request = await owner.submit({ tokenHash: hashOf("owner-n7-event"), csrfHash: hash("csrf-owner-n7-event"),
      requestKey: ("n7-events-" + ++requestNumber).padEnd(20, "x"), title: "Fictional request", description: "Discuss first." });
    assert.equal(request.status, "created");
    const requestId = request.request.requestId;
    await meeting.open(bearer.dot, { requestId, agenda: "Fictional plan" });
    for (const phase of phases) for (const seat of seats) await meeting.contribute(bearer[seat], { requestId, phase, content: content[phase](seat) });
    const decision = await meeting.decide(bearer.dot, { requestId, summary: "Three seats agree",
      evidence: seats.map(seat => ({ seat, phase: "revision" })), workstreams: streams });
    await dispatcher.dispatch(bearer.dot, { requestId, tasks: dispatchTasksOf(dispatchPlanFor(requestId, decision.decision)) });
    const ids = [1, 2, 3].map(ordinal => "tr-" + requestId + "-" + ordinal);
    return ids;
  };
  const ids = await linked();
  await complete(ids[0], "claude"); await complete(ids[1], "grok"); await complete(ids[2], "dot");
  const inbox = async (seat,id) => (await strict.readInbox(bearer[seat], { cursor: null, limit: 50 })).items
    .find(item => item.eventRef.taskId === id && item.eventRef.eventId === "r3");
  assert.equal((await inbox("grok", ids[0])).requires, "verification");
  assert.equal((await inbox("dot", ids[0])).requires, null);
  assert.equal((await inbox("dot", ids[1])).requires, "verification");
  assert.equal((await inbox("claude", ids[2])).requires, "verification");
  assert.equal(await inbox("dot", ids[2]), undefined, "Dot's own report not in its inbox");
  const blocked = await events.runtime.tick();
  assert.equal(blocked.swept.stopped, "not_committed", "mode off deliberately does not decode v2");
  assert.equal(received().length, 1);

  // Restart with validated meeting mode. While killed, the existing queue cannot emit or advance past the report.
  await events.stop();
  events = runtime(true);
  await setKill(paths.control, true);
  await events.runtime.tick();
  assert.equal(received().length, 0);
  await setKill(paths.control, false);
  for (let i = 0; i < 4; i++) await events.runtime.tick();
  const expected = ids.slice(0,2).map(taskId => ({ taskId, officeEventId: "r3" })).sort((a,b) => a.taskId.localeCompare(b.taskId));
  checkReceipts(expected);
  await events.runtime.tick();
  checkReceipts(expected);
  await events.stop();
  events = runtime(true);
  await events.runtime.tick();
  assert.equal(received().length, 0, "durable dedupe survives source restart");

  // A new committed report after restart remains durable, but a revoked Dot subscription cannot receive it.
  const later = await linked();
  await complete(later[0], "claude");
  await operator.revoke({ seat: "dot" });
  for (let i = 0; i < 4; i++) await events.runtime.tick();
  assert.equal(received().length, 0, "revoked Dot cannot receive linked callbacks");
  await assert.rejects(strict.inspect(bearer.dot));
});
