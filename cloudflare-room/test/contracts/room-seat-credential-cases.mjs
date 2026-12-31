// Shared scenarios for the synthetic seat-credential gate. Every backend runs them.
// Synthetic and test only: fake bearers live in this test's memory, the room keeps
// only their digests, and the room grants are the existing test-only ones.
//
// A driver serves one backing store: openStore(via) for instance 0 or 1,
// records(room) -> { record: value } of that room, and restart(), as real a
// crash and restart as the backend allows. A store opened before restart() is
// not used after it.
import assert from "node:assert/strict";
import { createRoomTaskService } from "../../src/office-room-task-service.mjs";
import { createHash } from "node:crypto";
import { createSeatCredentialTaskGate, createSyntheticSeatCredentialIssuer, MAX_ROOM_CREDENTIALS, SEAT_SCOPES }
  from "../../src/office-room-seat-credential.mjs";

const NOW = Date.parse("2030-01-01T00:00:00Z"), MINUTE = 60000, HOUR = 60 * MINUTE;
// Fixture values within the approved bounds, not production policy.
const LIMITS = { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 4000, maxPageSize: 50, maxAuditEntries: 500 };
const SEATS = { operator: null, dot: "dot", claude: "claude", grok: "grok" };
const UNAUTHENTICATED = { code: "E_UNAUTHENTICATED", status: 401 }, FORBIDDEN = { code: "E_FORBIDDEN", status: 403 };
const scope = { environment: "test", officeId: "office-syn-a", roomId: "room-syn-a" };
const ACCEPTANCE = [{ id: "ac-1", check: "Three synthetic fields", evidence: "Inline list" }];
const REPORT = { checklist: [{ criterionId: "ac-1", selfReported: "pass", inlineEvidence: "name, price, allergens" }], limitations: [] };
const VERIFY = { schema: "ai-office.verification.v1", synthetic: true, reportEventId: "e3",
  checks: [{ criterionId: "ac-1", result: "pass", method: "Compare inline fields" }] };

async function world(driver, { clock = { value: NOW }, grantMs = {}, requestsPerMinute = 60, maxAuditEntries = 500 } = {}) {
  const base = (via = 0) => ({ openStore: driver.openStore(via), ...scope, now: () => clock.value, enabled: true });
  const setup = createRoomTaskService({ ...base(), limits: LIMITS });
  for (const [name, seat] of Object.entries(SEATS)) {
    await setup.putGrant({ grantRef: "grant-syn-" + name, kind: seat ? "agent" : "operator", seat,
      expiresAt: NOW + (grantMs[name] ?? HOUR) });
  }
  const options = { requestsPerMinute, limits: { ...LIMITS, maxAuditEntries } };
  const w = { setup, clock, bearer: {}, seen: [] };
  w.gateOn = (via, openStore = driver.openStore(via)) =>
    createSeatCredentialTaskGate({ ...base(via), openStore, ...options });
  w.servers = () => {
    w.gates = [0, 1].map(via => w.gateOn(via));
    w.issuer = createSyntheticSeatCredentialIssuer(base(1));
  };
  w.servers();
  w.issue = async (seat, { scopes = SEAT_SCOPES, ttlMs = HOUR } = {}) => {
    const issued = await w.issuer.issue({ seat, grantRef: "grant-syn-" + seat, scopes: [...scopes], ttlMs });
    w.bearer[seat] = issued.bearer;
    return issued;
  };
  let turn = 0;
  w.gate = () => w.gates[turn++ % 2];
  w.request = ({ taskId = "t", attempt = 1, eventId, expectedVersion, type, payload = {} }) =>
    ({ schema: "ai-office.write.v1", synthetic: true, taskId, attempt, eventId, expectedVersion, type, payload });
  /** Every result is kept, so the test can check that nothing secret ever left the gate. */
  w.call = async (seat, name, input, bearer = w.bearer[seat]) => {
    const result = await w.gate()[name](bearer, input);
    w.seen.push(result);
    return result;
  };
  w.write = (seat, fields) => w.call(seat, "write", w.request(fields));
  w.create = (taskId, assignee) => w.write("dot", { taskId, eventId: "e0", expectedVersion: 0, type: "task.created",
    payload: { title: "Synthetic check for " + assignee, assignee, acceptance: ACCEPTANCE, dependsOn: [] } });
  w.report = async (seat, taskId) => {
    await w.write(seat, { taskId, eventId: "e1", expectedVersion: 1, type: "task.acknowledged" });
    await w.write(seat, { taskId, eventId: "e2", expectedVersion: 2, type: "task.started" });
    return w.write(seat, { taskId, eventId: "e3", expectedVersion: 3, type: "task.reported", payload: REPORT });
  };
  return w;
}

const keys = (records, prefix) => Object.keys(records).filter(key => key.startsWith(prefix)).sort();
const withoutCounters = records => Object.fromEntries(Object.entries(records).filter(([key]) => !key.startsWith("audit")));
/** Refused calls: each must fail as given and change no stored record at all. */
async function unchanged(driver, calls) {
  const before = await driver.records("a");
  for (const [i, [expected, call]] of calls.entries()) await assert.rejects(call(), expected, "call " + i);
  assert.deepEqual(await driver.records("a"), before);
}
/** Neither the bearer, its digest nor any grant name appears in what callers received. */
async function assertNothingSecret(driver, w) {
  const out = JSON.stringify(w.seen);
  const digests = keys(await driver.records("a"), "seat-credential:").map(key => key.slice("seat-credential:".length));
  assert.ok(digests.length > 0);
  for (const secret of [...Object.values(w.bearer), ...digests, "grant-syn-", "syn-seat_"]) assert.ok(!out.includes(secret), secret);
}

export const CASES = [
  ["off unless enabled, every bound is explicit, and refused issuance writes nothing", async driver => {
    const w = await world(driver);
    const { bearer } = await w.issue("claude");
    let transactions = 0;
    const counting = via => options => {
      const port = driver.openStore(via)(options);
      return { transaction: work => { transactions++; return port.transaction(work); } };
    };
    const off = createSeatCredentialTaskGate({ openStore: counting(0), ...scope, now: () => w.clock.value, limits: LIMITS,
      requestsPerMinute: 60 });
    for (const name of ["write", "readTask", "readEvent", "readInbox", "ackInbox"]) {
      await assert.rejects(off[name](bearer, {}), { code: "E_FEATURE_DISABLED" });
    }
    assert.equal(transactions, 0);
    const offIssuer = createSyntheticSeatCredentialIssuer({ openStore: counting(0), ...scope, now: () => w.clock.value });
    await assert.rejects(offIssuer.issue({ seat: "claude", grantRef: "grant-syn-claude", scopes: SEAT_SCOPES, ttlMs: HOUR }),
      { code: "E_FEATURE_DISABLED" });

    const gate = options => createSeatCredentialTaskGate({ openStore: driver.openStore(0), ...scope, now: () => NOW,
      enabled: true, limits: LIMITS, requestsPerMinute: 60, ...options });
    for (const options of [{ requestsPerMinute: 61 }, { requestsPerMinute: 0 }, { requestsPerMinute: undefined },
      { limits: { ...LIMITS, maxAuditEntries: 501 } }, { limits: undefined }, { environment: "production" }]) {
      assert.throws(() => gate(options), TypeError);
    }
    await unchanged(driver, [
      [TypeError, () => w.issuer.issue({ seat: "claude", grantRef: "grant-syn-claude", scopes: SEAT_SCOPES, ttlMs: HOUR + 1 })],
      [TypeError, () => w.issuer.issue({ seat: "operator", grantRef: "grant-syn-operator", scopes: SEAT_SCOPES, ttlMs: HOUR })],
      [TypeError, () => w.issuer.issue({ seat: null, grantRef: "grant-syn-operator", scopes: SEAT_SCOPES, ttlMs: HOUR })],
      // Legacy meeting scopes cannot be put on a seat credential, and scopes must be exact.
      [TypeError, () => w.issuer.issue({ seat: "grok", grantRef: "grant-syn-grok", scopes: ["room:read"], ttlMs: HOUR })],
      [TypeError, () => w.issuer.issue({ seat: "grok", grantRef: "grant-syn-grok", scopes: [], ttlMs: HOUR })],
      [TypeError, () => w.issuer.issue({ seat: "grok", grantRef: "grant-syn-grok",
        scopes: ["office.task:read", "office.task:read"], ttlMs: HOUR })],
      // The grant must be this seat's, recorded in this room, and valid now.
      [TypeError, () => w.issuer.issue({ seat: "grok", grantRef: "grant-syn-claude", scopes: SEAT_SCOPES, ttlMs: HOUR })],
      [TypeError, () => w.issuer.issue({ seat: "grok", grantRef: "grant-syn-unrecorded", scopes: SEAT_SCOPES, ttlMs: HOUR })],
      [TypeError, () => w.issuer.issue({ seat: "grok", grantRef: "grant-syn-operator", scopes: SEAT_SCOPES, ttlMs: HOUR })],
    ]);
    w.clock.value = NOW + HOUR;
    await unchanged(driver, [[TypeError, () => w.issue("grok")]]);
    // Only the digest is stored.
    let records = await driver.records("a");
    assert.ok(!JSON.stringify(records).includes(bearer));
    assert.equal(keys(records, "seat-credential:").length, 1);
    // The digest index is finite: past the fixture maximum nothing more is issued.
    w.clock.value = NOW;
    for (let i = 1; i < MAX_ROOM_CREDENTIALS; i++) await w.issue("claude");
    await unchanged(driver, [[TypeError, () => w.issue("claude")], [TypeError, () => w.issue("dot")]]);
    records = await driver.records("a");
    assert.equal(records["seat-credential-index"].digests.length, MAX_ROOM_CREDENTIALS);
  }],

  ["three seats work through their own bearers: scopes choose operations, the task model chooses roles", async driver => {
    const w = await world(driver);
    for (const seat of ["dot", "claude", "grok"]) await w.issue(seat);
    const created = await w.create("tc", "claude");
    assert.deepEqual(created.event.actor, { kind: "agent", seat: "dot" });
    await w.create("tg", "grok");
    const report = await w.report("claude", "tc");
    assert.deepEqual([report.task.state, report.event.actor], ["reported", { kind: "agent", seat: "claude" }]);
    // The model's rules still hold for a seat bearer: no cross-seat work, no self-verification.
    for (const [seat, fields] of [
      ["grok", { taskId: "tc", eventId: "x", expectedVersion: 4, type: "progress.posted", payload: { done: "d", current: "c", nextCheckpoint: "n" } }],
      ["claude", { taskId: "tc", eventId: "x", expectedVersion: 4, type: "task.verified", payload: VERIFY }],
      ["claude", { taskId: "u", eventId: "e0", expectedVersion: 0, type: "task.created",
        payload: { title: "Lead", assignee: "claude", acceptance: ACCEPTANCE, dependsOn: [] } }],
    ]) await assert.rejects(w.write(seat, fields), FORBIDDEN);
    await assert.rejects(w.call("grok", "readTask", { taskId: "tc" }), FORBIDDEN);
    assert.equal((await w.write("dot", { taskId: "tc", eventId: "e4", expectedVersion: 4, type: "task.verified", payload: VERIFY }))
      .task.state, "verified");
    const read = await w.call("dot", "readEvent", { taskId: "tc", attempt: 1, eventId: "e3" });
    assert.deepEqual(read.actor, { kind: "agent", seat: "claude" });
    const page = await w.call("claude", "readInbox", { cursor: null, limit: 50 });
    assert.deepEqual(page.items.map(item => item.eventRef.eventId), ["e0", "e4"]);
    assert.equal((await w.call("claude", "ackInbox", { ackCursor: page.items[1].ackCursor })).pending, 0);
    assert.deepEqual((await w.call("grok", "readInbox", { cursor: null, limit: 50 })).items.map(item => item.eventRef.taskId), ["tg"]);

    // A narrower rotated credential refuses the operations it does not hold, writing nothing.
    await w.issue("grok", { scopes: ["office.task:read"] });
    assert.equal((await w.call("grok", "readTask", { taskId: "tg" })).state, "assigned");
    await unchanged(driver, [
      [FORBIDDEN, () => w.write("grok", { taskId: "tg", eventId: "e1", expectedVersion: 1, type: "task.acknowledged" })],
      [FORBIDDEN, () => w.call("grok", "readInbox", { cursor: null, limit: 50 })],
      [FORBIDDEN, () => w.call("grok", "ackInbox", { ackCursor: page.items[1].ackCursor })],
    ]);
    // Bearers the room never issued, malformed ones and legacy-looking ones open nothing.
    await unchanged(driver, ["", "Bearer x", "syn-seat_short", "room:read", "syn-seat_" + "A".repeat(43), w.bearer.claude + " ",
      null, undefined, { toString: () => w.bearer.claude }].map(bearer =>
      [UNAUTHENTICATED, () => w.gate().readTask(bearer, { taskId: "tc" })]));
    await assertNothingSecret(driver, w);
    // The room keeps one live credential per seat, and no bearer.
    const records = await driver.records("a");
    const live = keys(records, "seat-credential:").map(key => records[key]).filter(value => !value.revoked);
    assert.deepEqual(live.map(value => value.seat).sort(), ["claude", "dot", "grok"]);
    for (const bearer of Object.values(w.bearer)) assert.ok(!JSON.stringify(records).includes(bearer));
  }],

  ["rotation leaves one active credential, never beyond its grant, and expiry or a revoked grant ends it", async driver => {
    const w = await world(driver, { grantMs: { claude: 30 * MINUTE } });
    const first = await w.issue("claude");
    assert.equal(first.expiresAt, NOW + 30 * MINUTE);
    const old = first.bearer;
    await w.issue("dot", { ttlMs: 10 * MINUTE });
    await w.create("tc", "claude");
    w.clock.value = NOW + 5 * MINUTE;
    const second = await w.issue("claude");
    assert.equal(second.expiresAt, NOW + 30 * MINUTE);
    await unchanged(driver, ["write", "readTask", "readEvent", "readInbox", "ackInbox"].map(name =>
      [UNAUTHENTICATED, () => w.gate()[name](old, name === "write"
        ? w.request({ taskId: "tc", eventId: "e1", expectedVersion: 1, type: "task.acknowledged" }) : { taskId: "tc" })]));
    await w.write("claude", { taskId: "tc", eventId: "e1", expectedVersion: 1, type: "task.acknowledged" });
    let records = await driver.records("a");
    const claude = keys(records, "seat-credential:").map(key => records[key]).filter(value => value.seat === "claude");
    assert.deepEqual(claude.map(value => [value.epoch, value.revoked]).sort(), [[1, true], [2, false]]);
    assert.equal(records["seat-credential-active:claude"].epoch, 2);

    // Dot's ten-minute credential ends although its grant runs for the hour.
    w.clock.value = NOW + 10 * MINUTE;
    await unchanged(driver, [[UNAUTHENTICATED, () => w.call("dot", "readTask", { taskId: "tc" })]]);
    await w.issue("dot");
    assert.equal((await w.call("dot", "readTask", { taskId: "tc" })).state, "acknowledged");

    // A revoked grant refuses a credential that is otherwise valid, and no new one can be issued under it.
    await w.setup.revokeGrant({ grantRef: "grant-syn-claude" });
    for (const name of ["readTask", "readInbox"]) {
      await assert.rejects(w.call("claude", name, name === "readTask" ? { taskId: "tc" } : { cursor: null, limit: 5 }), FORBIDDEN);
    }
    await assert.rejects(w.write("claude", { taskId: "tc", eventId: "e2", expectedVersion: 2, type: "task.started" }), FORBIDDEN);
    await unchanged(driver, [[TypeError, () => w.issue("claude")]]);
    // An explicit revoke ends a seat at once.
    await w.issue("grok");
    await w.issuer.revoke({ seat: "grok" });
    await unchanged(driver, [[UNAUTHENTICATED, () => w.call("grok", "readInbox", { cursor: null, limit: 5 })]]);
    // At the grant's end every credential under it is over.
    w.clock.value = NOW + HOUR;
    await unchanged(driver, [[UNAUTHENTICATED, () => w.call("dot", "readTask", { taskId: "tc" })]]);
    records = await driver.records("a");
    assert.equal(records.seq, 2);
  }],

  ["the decision is taken again under the room lock, after the lookup", async driver => {
    const w = await world(driver);
    for (const seat of ["dot", "claude"]) await w.issue(seat);
    await w.create("tc", "claude");
    /** A gate whose first transaction (the lookup) is followed by `between` before anything else runs. */
    const racing = between => {
      let fired = false;
      return w.gateOn(0, options => {
        const port = driver.openStore(0)(options);
        return { transaction: async work => {
          const result = await port.transaction(work);
          if (!fired) { fired = true; await between(); }
          return result;
        } };
      });
    };
    const ack = w.request({ taskId: "tc", eventId: "e1", expectedVersion: 1, type: "task.acknowledged" });
    const before = await driver.records("a");
    // Revoked, rotated and expired between lookup and operation: refused, nothing written.
    for (const between of [() => w.issuer.revoke({ seat: "claude" }), () => w.issue("claude"),
      () => { w.clock.value = NOW + HOUR; }]) {
      const bearer = (await w.issue("claude")).bearer;
      w.clock.value = NOW;
      const snapshot = await driver.records("a");
      await assert.rejects(racing(between).write(bearer, ack), UNAUTHENTICATED);
      const after = await driver.records("a");
      assert.deepEqual(withoutCounters(after).seq, withoutCounters(snapshot).seq);
      assert.equal(keys(after, "event:").length, 1);
      w.clock.value = NOW;
    }
    // A grant revoked in between is refused by the task model in the same transaction.
    await w.issue("claude");
    await assert.rejects(racing(() => w.setup.revokeGrant({ grantRef: "grant-syn-claude" })).write(w.bearer.claude, ack), FORBIDDEN);
    const after = await driver.records("a");
    assert.equal(after.seq, before.seq);
    assert.equal((await w.call("dot", "readTask", { taskId: "tc" })).state, "assigned");
  }],

  ["the rate window and the audit store are bounded and fail closed", async driver => {
    const w = await world(driver, { maxAuditEntries: 3 });
    for (const seat of ["dot", "claude", "grok"]) await w.issue(seat);
    await w.create("tc", "claude");
    w.clock.value = NOW + MINUTE;
    for (let i = 0; i < 60; i++) await w.call("claude", "readTask", { taskId: "tc" });
    await unchanged(driver, [
      [{ code: "E_RATE_LIMITED", status: 429 }, () => w.call("claude", "readTask", { taskId: "tc" })],
      [{ code: "E_RATE_LIMITED", status: 429 }, () => w.write("claude", { taskId: "tc", eventId: "e1", expectedVersion: 1,
        type: "task.acknowledged" })],
      // Unadmitted calls neither count nor pass.
      [UNAUTHENTICATED, () => w.gate().readTask("syn-seat_" + "B".repeat(43), { taskId: "tc" })],
    ]);
    // Another seat has its own window, and the next minute starts afresh.
    assert.equal((await w.call("dot", "readTask", { taskId: "tc" })).state, "assigned");
    w.clock.value = NOW + 2 * MINUTE;
    await w.write("claude", { taskId: "tc", eventId: "e1", expectedVersion: 1, type: "task.acknowledged" });
    // Past the audit capacity rejections are still rejected and only counted.
    const before = await driver.records("a");
    for (let i = 0; i < 5; i++) {
      await assert.rejects(w.write("grok", { taskId: "tc", eventId: "x" + i, expectedVersion: 2, type: "task.started" }), FORBIDDEN);
    }
    const after = await driver.records("a");
    assert.equal(keys(after, "audit:").length, 3);
    assert.equal(after["audit-count:overflow"], 2);
    assert.equal(after.seq, before.seq);
    assert.equal(after["seat-rate:grok"].count, 5);
  }],

  ["revocation and rotation survive a crash and restart, and rebuilt servers decide from the room", async driver => {
    const w = await world(driver);
    for (const seat of ["dot", "claude", "grok"]) await w.issue(seat);
    await w.create("tc", "claude");
    await w.create("tg", "grok");
    const rotated = w.bearer.claude;
    await w.issue("claude");
    const revoked = w.bearer.grok;
    await w.issuer.revoke({ seat: "grok" });
    const before = await driver.records("a");
    await driver.restart();
    assert.deepEqual(await driver.records("a"), before);
    w.servers();
    await unchanged(driver, [rotated, revoked].flatMap(bearer => [
      [UNAUTHENTICATED, () => w.gate().readTask(bearer, { taskId: "tc" })],
      [UNAUTHENTICATED, () => w.gate().readInbox(bearer, { cursor: null, limit: 5 })],
    ]));
    assert.equal((await w.write("claude", { taskId: "tc", eventId: "e1", expectedVersion: 1, type: "task.acknowledged" }))
      .task.state, "acknowledged");
    assert.equal((await w.call("dot", "readTask", { taskId: "tg" })).state, "assigned");
    await assertNothingSecret(driver, w);
  }],
  ["credential material anywhere in caller input is refused before storage, audit or echo, and ordinary content passes", async driver => {
    const w = await world(driver);
    for (const seat of ["dot", "claude", "grok"]) await w.issue(seat);
    const retired = w.bearer.grok;
    await w.issue("grok");
    await w.create("tc", "claude");
    await w.write("claude", { taskId: "tc", eventId: "e1", expectedVersion: 1, type: "task.acknowledged" });
    const [{ ackCursor: modelCursor }] = (await w.call("claude", "readInbox", { cursor: null, limit: 1 })).items;
    const sha = text => createHash("sha256").update(text).digest("hex");
    const body = w.bearer.dot.slice("syn-seat_".length);
    const canaries = [w.bearer.dot, w.bearer.claude, retired, body, "x" + body + "y", sha(w.bearer.claude),
      sha(w.bearer.dot).toUpperCase(), "00" + sha(retired), "grant-syn-dot", "GRANT-SYN-claude", modelCursor,
      modelCursor.replace("ack_", "page_")];
    const MATERIAL = { code: "E_CREDENTIAL_CONTENT", status: 400 };
    const created = (title, extra = {}) => ({ taskId: "u", eventId: "e0", expectedVersion: 0, type: "task.created",
      payload: { title, assignee: "grok", acceptance: ACCEPTANCE, dependsOn: [], ...extra } });
    const calls = [];
    for (const canary of canaries) {
      calls.push(
        [MATERIAL, () => w.write("dot", created("Synthetic " + canary))],
        [MATERIAL, () => w.write("dot", created("Synthetic", { acceptance: [{ id: "ac-1", check: "c", evidence: canary }] }))],
        [MATERIAL, () => w.write("claude", { taskId: "tc", eventId: "e2", expectedVersion: 2, type: "progress.posted",
          payload: { done: "d", current: canary, nextCheckpoint: "n" } })],
        [MATERIAL, () => w.write("claude", { taskId: "tc", eventId: "e2", expectedVersion: 2, type: "task.started",
          payload: { [canary]: "key" } })],
        [MATERIAL, () => w.call("claude", "readTask", { taskId: canary })],
      );
    }
    // IDs are scanned as well; these are valid IDs for the task model.
    for (const id of [body, "grant-syn-dot", sha(w.bearer.grok)]) {
      calls.push([MATERIAL, () => w.write("dot", { ...created("Synthetic"), taskId: id })],
        [MATERIAL, () => w.write("dot", { ...created("Synthetic"), eventId: id })],
        [MATERIAL, () => w.call("dot", "readEvent", { taskId: "tc", attempt: 1, eventId: id })]);
    }
    // A resend of an accepted key carrying material is refused, not answered from the stored result.
    calls.push([MATERIAL, () => w.write("dot", { taskId: "tc", eventId: "e0", expectedVersion: 0, type: "task.created",
      payload: { title: w.bearer.dot, assignee: "claude", acceptance: ACCEPTANCE, dependsOn: [] } })]);
    await unchanged(driver, calls);

    // Input is copied as plain JSON before anything runs; an accessor is refused unread.
    let touched = false;
    const sneaky = { taskId: "tc", eventId: "e0" };
    Object.defineProperty(sneaky, "attempt", { enumerable: true, get() { touched = true; return 1; } });
    await unchanged(driver, [
      [{ code: "E_INVALID_REQUEST", status: 400 }, () => w.call("dot", "readEvent", sneaky)],
      [{ code: "E_INVALID_REQUEST", status: 400 }, () => w.call("dot", "readTask", Object.create({ taskId: "tc" }))],
    ]);
    assert.equal(touched, false);

    // Ordinary content, other hashes and look-alike words still pass; an accepted key still replays.
    const evidence = "sha256:" + sha("synthetic evidence") + " " + "Q".repeat(43);
    const ordinary = await w.write("dot", created("Synthetic seat check, no grant syntax", {
      acceptance: [{ id: "ac-1", check: "Hash matches", evidence }] }));
    assert.equal(ordinary.event.payload.acceptance[0].evidence, evidence);
    assert.deepEqual(await w.write("dot", created("Synthetic seat check, no grant syntax", {
      acceptance: [{ id: "ac-1", check: "Hash matches", evidence }] })), ordinary);

    // Nothing anyone may read holds a canary: not tasks, events, idempotency, audit or any output.
    const records = await driver.records("a");
    // Everything but the credential, grant, inbox and cursor records themselves, and the server-written actor of each event.
    const content = value => JSON.stringify(value, (key, item) => key === "actor" || key === "principal" ? undefined : item);
    const readable = content(Object.entries(records).filter(([key]) => !/^(?:seat-credential|grant:|inbox:|cursor:)/.test(key)));
    for (const canary of [...canaries, ...Object.values(w.bearer), sha(w.bearer.dot), sha(w.bearer.claude)]) {
      assert.ok(!readable.toLowerCase().includes(canary.toLowerCase()), canary);
      // The caller's own inbox cursor is the one canary it was legitimately given.
      if (canary !== modelCursor) assert.ok(!JSON.stringify(w.seen).toLowerCase().includes(canary.toLowerCase()), canary);
    }
    // The rule is the gate's alone: the task model itself is unchanged.
    const legacy = createRoomTaskService({ openStore: driver.openStore(0), ...scope, now: () => w.clock.value, limits: LIMITS,
      enabled: true });
    const principal = { ...scope, grantRef: "grant-syn-dot", kind: "agent", seat: "dot" };
    assert.equal((await legacy.write(principal, w.request({ ...created("Model accepts grant-syn-x text"), taskId: "legacy" })))
      .task.state, "assigned");
  }],

  ["a replay is decided by the credential and grant of today, also after rework, rotation and expiry", async driver => {
    const w = await world(driver);
    await w.issue("dot");
    await w.issue("claude", { ttlMs: 20 * MINUTE });
    await w.create("tc", "claude");
    const reported = await w.report("claude", "tc");
    await w.write("dot", { taskId: "tc", eventId: "e4", expectedVersion: 4, type: "task.needs_work",
      payload: { reason: "Synthetic field missing", reportEventId: "e3" } });
    const stale = { taskId: "tc", eventId: "e3", expectedVersion: 3, type: "task.reported", payload: REPORT };
    // The stored attempt-1 report replays as it was; a new attempt-1 write is stale.
    assert.deepEqual(await w.write("claude", stale), reported);
    await assert.rejects(w.write("claude", { ...stale, eventId: "late" }), { code: "E_STALE_ATTEMPT" });
    const old = w.bearer.claude;
    await w.issue("claude", { ttlMs: 20 * MINUTE });
    await unchanged(driver, [[UNAUTHENTICATED, () => w.gate().write(old, w.request(stale))]]);
    assert.deepEqual(await w.write("claude", stale), reported);
    w.clock.value = NOW + 20 * MINUTE;
    await unchanged(driver, [[UNAUTHENTICATED, () => w.write("claude", stale)]]);
    await w.issue("claude");
    assert.deepEqual(await w.write("claude", stale), reported);
    await w.setup.revokeGrant({ grantRef: "grant-syn-claude" });
    await assert.rejects(w.write("claude", stale), FORBIDDEN);
    assert.equal((await driver.records("a")).seq, 5);
  }],
];
