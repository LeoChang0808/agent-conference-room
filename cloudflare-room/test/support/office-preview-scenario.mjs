import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { randomUUID } from "node:crypto";
import { PHASES, SCOPES, SEATS } from "../../src/core.mjs";
import { createSyntheticMeetingContextSource, createSyntheticMeetingService } from "../../src/office-room-meeting-service.mjs";
import { createRoomTaskService } from "../../src/office-room-task-service.mjs";
import { createDotExecutionGate, createDotReportRecovery } from "../../src/office-room-recovery.mjs";
import { createPortableOfficePreview, createPortableOfficeSnapshot } from "../../src/portable-office-preview.mjs";
import { RUNTIME } from "./runtime-settings.mjs";
import { STEPS } from "./runtime-client.mjs";

// These fixture paths are controlled by the test runner, never the HTTP server.
export async function previewTestAssets() {
  const { OFFICE_PREVIEW_TEST_SCENE, OFFICE_PREVIEW_TEST_DOT_PNG } = process.env;
  return {
    sceneSvg: OFFICE_PREVIEW_TEST_SCENE ? await readFile(OFFICE_PREVIEW_TEST_SCENE, "utf8") : undefined,
    dotPng: OFFICE_PREVIEW_TEST_DOT_PNG ? await readFile(OFFICE_PREVIEW_TEST_DOT_PNG) : undefined,
  };
}

export async function exerciseOfficePreview(t, openStore, duringOutage, quotaFixture) {
  const scope = { environment: "test", officeId: "office-syn-a", roomId: "room-syn-a" };
  const now = () => 1000;
  const options = { ...scope, enabled: true, openStore, now };
  const contexts = createSyntheticMeetingContextSource();
  const viewer = { ...scope, kind: "operator" };
  const context = contexts.issue(viewer);
  const meeting = createSyntheticMeetingService({ ...options, contexts });
  const hostile = "<img src=/secret onerror=alert(1)>";
  const { id: roomId } = await meeting.initialize(context, {
    title: hostile, context: hostile, tasks: {}, confirm: true, synthetic: true,
  });
  await meeting.operate(context, "open", { roomId, confirm: true });

  const task = createRoomTaskService({ ...options, limits: RUNTIME.taskLimits });
  const grants = {};
  for (const [seat, grantRef] of [["dot", "grant-syn-dot"], ["claude", "grant-syn-claude"], [null, "grant-syn-preview"]]) {
    grants[seat ?? "operator"] = await task.putGrant({ seat, grantRef, kind: seat === null ? "operator" : "agent", expiresAt: 60000 });
  }
  const projection = createPortableOfficeSnapshot({ ...options, scope, meeting, meetingContext: context,
    meetingId: roomId, taskId: "t", operatorGrantRef: grants.operator.grantRef, quota: quotaFixture?.config });
  const cookies = new Map([["fixture=viewer", viewer], ["fixture=other", { ...viewer, roomId: "room-syn-b" }],
    ["fixture=production", { ...viewer, environment: "production" }], ["fixture=other-office", { ...viewer, officeId: "office-syn-b" }],
    ["fixture=agent", { ...viewer, kind: "agent" }]]);
  const assets = await previewTestAssets();
  const server = createPortableOfficePreview({ ...assets, enabled: true, snapshot: projection,
    resolveViewer: cookie => cookies.get(cookie) });
  t.after(() => server.close());
  const origin = await server.start();
  const call = (path, init = {}) => fetch(origin + path, { signal: AbortSignal.timeout(5000), ...init });
  const read = cookie => call("/snapshot", { headers: { Cookie: "fixture=" + cookie } });

  // node:http preserves browser Fetch Metadata values instead of rewriting them.
  const browserRequest = (path, headers) => new Promise((resolve, reject) => {
    const req = request(origin + path, { headers, agent: false }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.setTimeout(4000, () => req.destroy(new Error("Preview navigation timed out")));
    req.on("error", reject);
    req.end();
  });
  const navigation = { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" };
  for (const site of ["none", "same-origin", "same-site", "cross-site"]) {
    const shell = await browserRequest("/", { ...navigation, "Sec-Fetch-Site": site, Cookie: "fixture=viewer" });
    assert.equal(shell.status, 200, site);
    assert.match(shell.headers["content-type"], /^text\/html/);
    assert.match(shell.headers["content-security-policy"], /frame-ancestors 'none'/);
    assert.equal(shell.headers["cache-control"], "no-store");
    assert.equal(shell.body.includes(roomId), false);
  }
  for (const headers of [
    { ...navigation, "Sec-Fetch-Site": "cross-site", Origin: "https://untrusted.invalid" },
    { ...navigation, "Sec-Fetch-Site": "none", Host: "untrusted.invalid" },
    { ...navigation, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "iframe" },
    { ...navigation, "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "iframe" },
    { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "script" },
  ]) assert.equal((await browserRequest("/", headers)).status, 403);
  for (const path of ["/preview.js", "/office_motion.js", "/avatars/dot.png", "/snapshot"]) {
    for (const site of ["same-site", "cross-site", "none"]) {
      const denied = await browserRequest(path, { ...navigation, "Sec-Fetch-Site": site, Cookie: "fixture=viewer" });
      assert.equal(denied.status, 403, path + " " + site);
      assert.deepEqual(JSON.parse(denied.body), { available: false });
    }
  }
  const script = await browserRequest("/office_motion.js", {
    "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "script",
  });
  assert.equal(script.status, 200);
  const noCookie = await browserRequest("/snapshot", {
    "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty",
  });
  assert.equal(noCookie.status, 401);
  const sameOrigin = await browserRequest("/snapshot", { "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Dest": "empty", Origin: origin, Cookie: "fixture=viewer" });
  assert.equal(sameOrigin.status, 200);
  assert.equal(JSON.parse(sameOrigin.body).available, true);

  const page = await (await call("/")).text();
  assert.match(page, /Docker Test · 合成資料/);
  assert.match(page, /id="svg-stage"/);
  assert.match(page, /<script src="\/office_motion\.js"/);
  assert.equal(page.includes(hostile), false);
  const avatar = await call("/avatars/dot.png", { headers: { Cookie: "fixture=viewer" } });
  if (assets.dotPng) {
    // Only a viewer the snapshot accepts gets the optional portrait.
    for (const cookie of [undefined, "fixture=agent", "fixture=other"]) {
      assert.equal((await call("/avatars/dot.png", { headers: cookie ? { Cookie: cookie } : {} })).status, 401, cookie);
    }
    assert.equal(avatar.status, 200);
    assert.equal(avatar.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await avatar.arrayBuffer()), assets.dotPng);
    assert.match(page, /href="\/avatars\/dot\.png"/);
  } else {
    assert.equal(avatar.status, 404);
    assert.doesNotMatch(page, /href="\/avatars\/dot\.png"/);
    assert.match(page, /M22 24C14 7 27 2 35 17/); // Existing Dot vector underneath the optional image.
  }
  assert.equal((await call("/avatars/dot.png?file=elsewhere")).status, 404);
  assert.equal((await call("/avatars/%2e%2e%2fdot.png")).status, 404);
  assert.equal((await call("/snapshot")).status, 401);
  for (const wrong of ["other", "production", "other-office", "agent"]) {
    const response = await read(wrong);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { available: false });
  }
  assert.equal((await call("/snapshot?roomId=x")).status, 404);
  assert.equal((await call("/snapshot", { method: "POST" })).status, 405);
  assert.equal((await call("/snapshot", { headers: { Origin: "https://untrusted.invalid" } })).status, 403);
  async function current() {
    const response = await read("viewer");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.json();
    assert.ok(Number.isFinite(Date.parse(body.checkedAt)));
    assert.match(body.instance, /^local-[a-f0-9]{8}$/);
    assert.deepEqual(Object.keys(body).sort(), ["available", "checkedAt", "instance", "meeting", "quota", "task"]);
    const raw = JSON.stringify(body);
    for (const privateValue of [hostile, "grant-syn-", "fixture=viewer", roomId, "openStore", "previousRounds", "account-syn-", "connection-syn-", "provider-syn-", "pool-syn-", "reading-private", "window-private"]) {
      assert.equal(raw.includes(privateValue), false);
    }
    return body;
  }
  const first = await current();
  assert.deepEqual(first.meeting.counts, { proposal: 0, review: 0, revision: 0 });
  assert.equal(first.task, null);
  if (quotaFixture) quotaFixture.check(first.quota);
  else assert.deepEqual(first.quota, []);

  const agents = [];
  await Promise.all(SEATS.map(async (seat, i) => {
    const agent = contexts.issue({ ...scope, kind: "agent", seat, grantId: randomUUID(),
      approvedAt: now(), userId: String(i + 1), scopes: SCOPES });
    agents[i] = agent;
    const { session: grantId } = await meeting.agent(agent, "request_access", { roomId });
    await meeting.operate(context, "approve", { roomId, grantId, confirm: true });
  }));
  for (const [index, phase] of PHASES.entries()) {
    for (const [i, agent] of agents.entries()) {
      await meeting.agent(agent, "submit", { roomId, phase, text: hostile });
      const status = await current();
      assert.equal(status.meeting.counts[phase], i + 1);
      assert.equal(status.meeting.phase, i === 2 ? PHASES[index + 1] ?? "awaiting_human" : phase);
      assert.equal(status.meeting.seats.dot, "approved");
    }
  }

  for (const [index, [seat, input]] of STEPS.entries()) {
    await task.write(grants[seat], input);
    const result = (await current()).task;
    assert.deepEqual(result, { state: ["assigned", "acknowledged", "in_progress", "reported"][index],
      criteria: 1, notification: index === 3 ? "waiting" : "not_applicable" });
  }
  const worker = { ...options, grantRef: grants.dot.grantRef, recipient: "dot", limits: { batchSize: 10 } };
  await createDotReportRecovery(worker).reconcile();
  assert.equal((await current()).task.notification, "received");
  await createDotExecutionGate(worker).prepare();
  assert.equal((await current()).task.notification, "ready");

  if (quotaFixture) await quotaFixture.duringOutage(async () => {
    const snapshot = await current();
    assert.deepEqual(snapshot.meeting.counts, { proposal: 3, review: 3, revision: 3 });
    assert.equal(snapshot.task.notification, "ready");
    assert.ok(snapshot.quota.length > 0 && snapshot.quota.every(card => card.windows.length === 0));
  });

  await duringOutage(async () => {
    const failed = await read("viewer");
    assert.equal(failed.status, 503);
    assert.deepEqual(await failed.json(), { available: false });
  });
  const recovered = await current();
  assert.equal(recovered.instance, first.instance);
  assert.deepEqual(recovered.meeting.counts, { proposal: 3, review: 3, revision: 3 });
  assert.equal(recovered.task.notification, "ready");
  quotaFixture?.check(recovered.quota);

  await task.revokeGrant({ grantRef: grants.operator.grantRef });
  const revoked = await read("viewer");
  assert.equal(revoked.status, 503);
  assert.deepEqual(await revoked.json(), { available: false });
  await server.close();
  await assert.rejects(call("/"), TypeError);
}
