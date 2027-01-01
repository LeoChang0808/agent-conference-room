// Real-seat Test authority: namespace, operator, external checkpoint fence,
// crash and restore. Shared by the memory and PostgreSQL tests. Offline fake
// fixtures only: every bearer here is a random value made by the code under test
// inside this process, and no grant, credential or checkpoint outlives the test.
//
// A driver gives `fresh()` -> { openStore, snapshot(), restore(snapshot), records() }
// for one empty backend, where records() is every stored record as name -> value.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOfficeTaskModel, createMemoryTransactionFixture } from "../../src/office-task-model.mjs";
import { createOfficeRoomStorageFixture } from "../../src/office-room-storage-fixture.mjs";
import { createRoomTaskService } from "../../src/office-room-task-service.mjs";
import { createSeatCredentialTaskGate, createSyntheticSeatCredentialIssuer, SEAT_SCOPES } from "../../src/office-room-seat-credential.mjs";
import { createSeatCheckpoint, createSeatOperator, TEST_SEAT_MAX_TTL_MS } from "../../src/office-room-seat-authority.mjs";
import { runSeatOperatorCommand } from "../../src/office-room-seat-operator-cli.mjs";

export const ROOM = { environment: "test", officeId: "office-test-a", roomId: "room-test-a" };
export const LIMITS = { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 6000, maxPageSize: 50, maxAuditEntries: 500 };
const NOW = Date.parse("2030-01-01T00:00:00Z"), DAY = TEST_SEAT_MAX_TTL_MS;
const codes = (code, status) => ({ code, status });
const QUARANTINED = codes("E_QUARANTINED", 503), UNAUTHENTICATED = codes("E_UNAUTHENTICATED", 401);

const write = (taskId, type, expectedVersion, eventId, payload) =>
  ({ schema: "ai-office.write.v1", synthetic: true, taskId, attempt: 1, eventId, expectedVersion, type, payload });
const created = taskId => write(taskId, "task.created", 0, "e0", { title: "Fictional Test task", assignee: "claude",
  acceptance: [{ id: "c1", check: "Check", evidence: "Inline" }], dependsOn: [] });

/** One room with its own checkpoint directory, operator and gate. */
export async function setup(driver, { operatorStore } = {}) {
  const backend = await driver.fresh();
  const directory = await mkdtemp(join(tmpdir(), "seat-authority-"));
  const clock = { value: NOW };
  const now = () => clock.value;
  const checkpointPath = join(directory, "checkpoint.json"), lockPath = join(directory, "operator.lock");
  const checkpoint = createSeatCheckpoint({ path: checkpointPath, ...ROOM });
  const operatorOf = (openStore = backend.openStore, options = {}) =>
    createSeatOperator({ openStore, ...ROOM, now, checkpoint, lockPath, lockWaitMs: 2000, enabled: true, ...options });
  const operator = operatorOf(operatorStore?.(backend.openStore));
  const gate = createSeatCredentialTaskGate({ openStore: backend.openStore, ...ROOM, now, limits: LIMITS, requestsPerMinute: 60,
    cursorTtlMs: 900000, enabled: true, profile: "test-seat", checkpoint });
  return { ...backend, directory, clock, checkpoint, checkpointPath, lockPath, operator, operatorOf, gate,
    cleanup: () => rm(directory, { recursive: true, force: true }) };
}
/** Everything stored, with the checkpoint file's text, for "nothing changed" checks. */
async function state(room) {
  let file = null;
  try { file = await readFile(room.checkpointPath, "utf8"); } catch {}
  return { records: await room.records(), file };
}
async function unchangedWhile(room, call, expected) {
  const before = await state(room);
  await assert.rejects(call(), expected);
  assert.deepEqual(await state(room), before);
}
/** A pending intent as another attempt would write it: its own random ID. */
const pending = (op, seat) => ({ op, seat, id: randomBytes(16).toString("hex") });
/** The room's generation record, as { generation, intent }. */
async function generationOf(room) {
  const value = Object.values(await room.records()).find(item => item?.schema === "ai-office.seat-generation.v1");
  return { generation: value.generation, intent: value.intent };
}
/**
 * A store whose Nth transaction from now fails before it starts or after it commits. An operator change
 * reads the room first (transaction 1) and commits in transaction 2.
 */
export function faulty(openStore) {
  const faults = { before: 0, after: 0 };
  const due = name => faults[name] > 0 && --faults[name] === 0;
  const wrap = scope => {
    const port = openStore(scope);
    return { transaction: async work => {
      const before = due("before"), after = due("after");
      if (before) throw new Error("Connection lost before commit");
      const result = await port.transaction(work);
      if (after) throw new Error("Connection lost after commit");
      return result;
    } };
  };
  return { faults, wrap };
}

export function seatAuthorityCases(driver) {
  return {
    async "namespaces never accept each other's rooms, grants, bearers or setup"() {
      const room = await setup(driver);
      try {
        const storage = createMemoryTransactionFixture();
        const base = { environment: "test", now: () => NOW, limits: LIMITS, enabled: true };
        assert.throws(() => createOfficeTaskModel({ ...base, contract: "room-v2", officeId: "office-syn-a", roomId: "room-syn-a",
          store: storage, rateGate: null, staleAfterMs: null, namespace: "test-seat" }), /namespace/);
        assert.throws(() => createOfficeTaskModel({ ...base, contract: "room-v2", officeId: "office-test-a", roomId: "room-test-a",
          store: storage, rateGate: null, staleAfterMs: null }), /namespace/);
        assert.throws(() => createOfficeTaskModel({ ...base, officeId: "office-test-a", store: storage, rateGate: null,
          staleAfterMs: null, namespace: "test-seat" }), /room-v2/);
        assert.throws(() => createOfficeRoomStorageFixture({ storage, environment: "test", officeId: "office-syn-a", roomId: "room-test-a" }));
        assert.throws(() => createOfficeRoomStorageFixture({ storage, environment: "test", officeId: "office-test-a", roomId: "room-syn-a" }));
        const testPort = createOfficeRoomStorageFixture({ storage, ...ROOM, enabled: true });
        await assert.rejects(testPort.transaction(tx => tx.put("grant:grant-syn-x", { kind: "agent", seat: "dot", expiresAt: 1, revoked: false })),
          /record name/);
        const synPort = createOfficeRoomStorageFixture({ storage, environment: "test", officeId: "office-syn-a", roomId: "room-syn-a", enabled: true });
        await assert.rejects(synPort.transaction(tx => tx.put("grant:grant-seat-x", { kind: "agent", seat: "dot", expiresAt: 1, revoked: false })),
          /record name/);
        const service = createRoomTaskService({ openStore: room.openStore, ...ROOM, now: () => NOW, limits: LIMITS, enabled: true,
          namespace: "test-seat" });
        await assert.rejects(service.putGrant({ grantRef: "grant-seat-x", kind: "agent", seat: "dot", expiresAt: NOW + 1 }), /seat operator/);
        await assert.rejects(service.revokeGrant({ grantRef: "grant-seat-x" }), /seat operator/);
        // A synthetic principal is not a real-seat principal.
        await assert.rejects(service.readTask({ ...ROOM, grantRef: "grant-syn-dot", kind: "agent", seat: "dot" }, { taskId: "t" }),
          codes("E_FORBIDDEN", 403));
        const gateOptions = { openStore: room.openStore, ...ROOM, now: () => NOW, limits: LIMITS, requestsPerMinute: 60, cursorTtlMs: 1000, enabled: true };
        assert.throws(() => createSeatCredentialTaskGate({ ...gateOptions, profile: "test-seat" }), /checkpoint/);
        assert.throws(() => createSeatCredentialTaskGate({ ...gateOptions, checkpoint: room.checkpoint }), /checkpoint/);
        assert.throws(() => createSeatCredentialTaskGate({ ...gateOptions, profile: "production", checkpoint: room.checkpoint }), /profile/);
        // The synthetic test issuer cannot place a credential in a real-seat room.
        await assert.rejects(createSyntheticSeatCredentialIssuer({ openStore: room.openStore, ...ROOM, now: () => NOW, enabled: true })
          .issue({ seat: "dot", grantRef: "grant-syn-dot", scopes: [...SEAT_SCOPES], ttlMs: 1000 }));
        await room.operator.init();
        await assert.rejects(room.gate.readTask("syn-seat_" + "A".repeat(43), { taskId: "t" }), UNAUTHENTICATED);
        const { bearer } = await room.operator.issue({ seat: "dot", ttlMs: DAY });
        const synthetic = createSeatCredentialTaskGate({ ...gateOptions, openStore: scope => createOfficeRoomStorageFixture({ storage, ...scope }),
          officeId: "office-syn-a", roomId: "room-syn-a" });
        await assert.rejects(synthetic.readTask(bearer, { taskId: "t" }), UNAUTHENTICATED);
        assert.throws(() => createSeatCheckpoint({ path: room.checkpointPath, environment: "test", officeId: "office-syn-a", roomId: "room-syn-a" }));
        assert.throws(() => createSeatOperator({ openStore: room.openStore, environment: "test", officeId: "office-syn-a", roomId: "room-syn-a",
          now: () => NOW, checkpoint: room.checkpoint, lockPath: room.lockPath }));
      } finally { await room.cleanup(); }
    },

    async "the operator issues once-shown bearers of at most 24 hours; roles hold through the gate"() {
      const room = await setup(driver);
      try {
        const off = room.operatorOf(undefined, { enabled: false });
        await assert.rejects(off.init(), codes("E_FEATURE_DISABLED", 403));
        assert.deepEqual(await room.operator.init(), { generation: 1 });
        await assert.rejects(room.operator.init(), codes("E_ALREADY_INITIALIZED", 409));
        for (const bad of [{ seat: "dot", ttlMs: DAY + 1 }, { seat: "operator", ttlMs: 1000 }, { seat: "dot", ttlMs: 0 }]) {
          await assert.rejects(room.operator.issue(bad), TypeError);
        }
        const seats = {};
        for (const seat of ["dot", "claude", "grok"]) seats[seat] = await room.operator.issue({ seat, ttlMs: DAY });
        for (const { bearer, expiresAt } of Object.values(seats)) {
          assert.match(bearer, /^aot_[A-Za-z0-9_-]{43}$/);
          assert.equal(expiresAt, NOW + DAY);
        }
        // Only digests are stored; neither the database nor the checkpoint holds a bearer or its body.
        const { records, file } = await state(room);
        const stored = JSON.stringify(records) + file;
        for (const { bearer } of Object.values(seats)) {
          assert.ok(!stored.includes(bearer) && !stored.includes(bearer.slice(4)));
        }
        assert.ok(Object.keys(records).some(key => /seat-credential:[0-9a-f]{64}$/.test(key)));
        for (const [key, value] of Object.entries(records)) {
          if (/seat-(?:credential|generation|rate)/.test(key)) assert.equal(value.synthetic, false, key);
        }
        assert.deepEqual(JSON.parse(file).generation, 4);

        const task = await room.gate.write(seats.dot.bearer, created("t"));
        assert.deepEqual(task.event.actor, { kind: "agent", seat: "dot" });
        assert.doesNotMatch(JSON.stringify(task), /grant-seat|aot_/);
        assert.equal((await room.gate.readTask(seats.claude.bearer, { taskId: "t" })).state, "assigned");
        await assert.rejects(room.gate.readTask(seats.grok.bearer, { taskId: "t" }), codes("E_FORBIDDEN", 403));
        await assert.rejects(room.gate.write(seats.claude.bearer, created("u")), codes("E_FORBIDDEN", 403));
        await room.gate.write(seats.claude.bearer, write("t", "task.acknowledged", 1, "e1", {}));
        assert.deepEqual(await room.gate.inspect(seats.claude.bearer), { seat: "claude", scopes: ["office.task:read",
          "office.task:write", "office.inbox:read", "office.inbox:ack"], expiresAt: seats.claude.expiresAt });
        // expiresAt is the earlier of the credential's and its own grant's expiry, and nothing else is added.
        {
          // The live grant of Claude's seat, read through the room port (grant-seat-claude-g<n>).
          const grantKey = await room.openStore({ ...ROOM, enabled: true }).transaction(async tx => {
            for (let n = 1; n <= 32; n++) {
              const value = await tx.get(`grant:grant-seat-claude-g${n}`);
              if (value && value.revoked === false && value.seat === "claude") return `grant:grant-seat-claude-g${n}`;
            }
            return null;
          });
          assert.ok(grantKey);
          const setGrantExpiry = expiresAt => room.openStore({ ...ROOM, enabled: true }).transaction(async tx =>
            tx.put(grantKey, { ...(await tx.get(grantKey)), expiresAt }));
          await setGrantExpiry(seats.claude.expiresAt - 60000);
          const shorter = await room.gate.inspect(seats.claude.bearer);
          assert.deepEqual(Object.keys(shorter).sort(), ["expiresAt", "scopes", "seat"]);
          assert.equal(shorter.expiresAt, seats.claude.expiresAt - 60000, "A shorter grant decides");
          await setGrantExpiry(seats.claude.expiresAt + 60000);
          assert.equal((await room.gate.inspect(seats.claude.bearer)).expiresAt, seats.claude.expiresAt, "A shorter credential decides");
          assert.doesNotMatch(JSON.stringify(shorter), /aot_|grant-seat|[0-9a-f]{64}/);
          await setGrantExpiry(seats.claude.expiresAt);
        }
        // Credential material of either class is refused as content.
        for (const text of ["grant-seat-claude-g3", "aot_" + "x".repeat(43), "syn-seat_abc", seats.grok.bearer.slice(4)]) {
          await assert.rejects(room.gate.write(seats.dot.bearer, write("t", "progress.posted", 2, "p-" + text.length,
            { done: text, current: "b", nextCheckpoint: "c" })), codes("E_CREDENTIAL_CONTENT", 400));
        }

        // Rotation and revocation act on the next request; other seats are unaffected.
        const rotated = await room.operator.issue({ seat: "claude", ttlMs: 3600000 });
        await assert.rejects(room.gate.readTask(seats.claude.bearer, { taskId: "t" }), UNAUTHENTICATED);
        assert.equal((await room.gate.readTask(rotated.bearer, { taskId: "t" })).state, "acknowledged");
        assert.deepEqual(await room.operator.revoke({ seat: "claude" }), { seat: "claude", revoked: true });
        await assert.rejects(room.gate.readTask(rotated.bearer, { taskId: "t" }), UNAUTHENTICATED);
        await assert.rejects(room.gate.inspect(rotated.bearer), UNAUTHENTICATED);
        assert.equal((await room.gate.readTask(seats.dot.bearer, { taskId: "t" })).state, "acknowledged");
        // Expiry: the grant and the credential end together, at most 24 hours after issue.
        room.clock.value = NOW + DAY;
        await assert.rejects(room.gate.readTask(seats.dot.bearer, { taskId: "t" }), UNAUTHENTICATED);
      } finally { await room.cleanup(); }
    },

    async "the command line shows a bearer exactly once and errors only by code"() {
      const room = await setup(driver);
      try {
        const run = async args => {
          const out = [], err = [];
          const code = await runSeatOperatorCommand(args, { operator: room.operator,
            stdout: { write: text => out.push(text) }, stderr: { write: text => err.push(text) } });
          return { code, out: out.join(""), err: err.join("") };
        };
        assert.equal((await run(["issue", "dot", "24"])).err, "refused E_QUARANTINED\n");
        assert.equal((await run(["init"])).code, 0);
        for (const args of [["issue", "dot", "25"], ["issue", "dot", "0"], ["issue", "operator", "1"], ["issue", "dot"], ["grant", "dot"]]) {
          assert.equal((await run(args)).code, 2, args.join(" "));
        }
        const issued = await run(["issue", "grok", "1"]);
        assert.equal(issued.code, 0);
        const bearers = issued.out.match(/aot_[A-Za-z0-9_-]{43}/g);
        assert.equal(bearers.length, 1);
        assert.equal((await room.gate.inspect(bearers[0])).seat, "grok");
        const revoked = await run(["revoke", "grok"]);
        assert.equal(revoked.code, 0);
        assert.doesNotMatch(revoked.out + revoked.err, /aot_/);
      } finally { await room.cleanup(); }
    },

    async "a missing, damaged, pending, older or newer checkpoint refuses every request and writes nothing"() {
      const room = await setup(driver);
      try {
        await room.operator.init();
        const dot = await room.operator.issue({ seat: "dot", ttlMs: DAY });
        await room.gate.write(dot.bearer, created("t"));
        const good = await readFile(room.checkpointPath, "utf8");
        const parsed = JSON.parse(good);
        const sealed = async (generation, state = "committed", intent = null) => {
          await room.checkpoint.write({ generation, state, intent });
          return readFile(room.checkpointPath, "utf8");
        };
        const pendingText = await sealed(parsed.generation, "pending", pending("issue", "grok"));
        const otherRoom = createSeatCheckpoint({ path: room.checkpointPath, ...ROOM, roomId: "room-test-b" });
        await otherRoom.write({ generation: parsed.generation, state: "committed", intent: null });
        const resealedOtherRoom = await readFile(room.checkpointPath, "utf8");
        const variants = {
          missing: null,
          empty: "",
          garbage: "not json",
          truncated: good.slice(0, good.length / 2),
          otherRoom: JSON.stringify({ ...parsed, roomId: "room-test-b" }),
          unsealedEdit: JSON.stringify({ ...parsed, generation: parsed.generation + 1 }),
          extraField: JSON.stringify({ ...parsed, note: "x" }),
          older: await sealed(parsed.generation - 1),
          newer: await sealed(parsed.generation + 1),
          pending: await sealed(parsed.generation, "pending", pending("revoke", "dot")),
          // A pending mark turned into "committed" by hand: only the seal shows it.
          forgedCommit: JSON.stringify({ ...JSON.parse(pendingText), state: "committed", intent: null }),
          // Whole and sealed, but for another room at the same generation.
          resealedOtherRoom,
        };
        for (const [name, text] of Object.entries(variants)) {
          if (text === null) await unlink(room.checkpointPath); else await writeFile(room.checkpointPath, text);
          await unchangedWhile(room, () => room.gate.readTask(dot.bearer, { taskId: "t" }), QUARANTINED);
          await unchangedWhile(room, () => room.gate.inspect(dot.bearer), QUARANTINED);
          await unchangedWhile(room, () => room.gate.write(dot.bearer, write("t", "progress.posted", 1, "p-" + name,
            { done: "a", current: "b", nextCheckpoint: "c" })), QUARANTINED);
          await unchangedWhile(room, () => room.operator.issue({ seat: "claude", ttlMs: 1000 }), QUARANTINED);
          await unchangedWhile(room, () => room.operator.revoke({ seat: "dot" }), QUARANTINED);
          // No cache: the very next request after the file is put back is accepted.
          await writeFile(room.checkpointPath, good);
          assert.equal((await room.gate.readTask(dot.bearer, { taskId: "t" })).state, "assigned", name);
        }
        // Break glass: every credential is revoked and both sides move past any generation seen.
        await writeFile(room.checkpointPath, variants.newer);
        const reset = await room.operator.resetAll();
        assert.deepEqual(reset, { generation: parsed.generation + 2, revoked: 1 });
        await assert.rejects(room.gate.readTask(dot.bearer, { taskId: "t" }), UNAUTHENTICATED);
        const fresh = await room.operator.issue({ seat: "dot", ttlMs: DAY });
        assert.equal((await room.gate.readTask(fresh.bearer, { taskId: "t" })).state, "assigned");
      } finally { await room.cleanup(); }
    },

    async "a lost acknowledgement after commit is settled only by its exact generation and intent ID"() {
      const broken = { current: null };
      const room = await setup(driver, { operatorStore: openStore => { broken.current = faulty(openStore); return broken.current.wrap; } });
      try {
        const { faults } = broken.current;
        await room.operator.init();
        const dot = await room.operator.issue({ seat: "dot", ttlMs: DAY });
        const claude = await room.operator.issue({ seat: "claude", ttlMs: DAY });
        await room.gate.write(dot.bearer, created("t"));

        faults.after = 2;
        await assert.rejects(room.operator.revoke({ seat: "claude" }), /after commit/);
        const mark = await room.checkpoint.read();
        assert.deepEqual([mark.state, mark.generation, mark.intent.op, mark.intent.seat], ["pending", 4, "revoke", "claude"]);
        assert.match(mark.intent.id, /^[0-9a-f]{32}$/);
        assert.deepEqual(await generationOf(room), { generation: 4, intent: { ...mark.intent } });
        for (const bearer of [dot.bearer, claude.bearer]) await assert.rejects(room.gate.readTask(bearer, { taskId: "t" }), QUARANTINED);
        await assert.rejects(room.operator.issue({ seat: "grok", ttlMs: 1000 }), QUARANTINED);
        assert.deepEqual(await room.operator.reconcile(), { generation: 4, applied: true, intent: { ...mark.intent } });
        await assert.rejects(room.gate.readTask(claude.bearer, { taskId: "t" }), UNAUTHENTICATED);
        assert.equal((await room.gate.readTask(dot.bearer, { taskId: "t" })).state, "assigned");

        // The same operation and seat under another ID is not the same attempt: never settled.
        await room.checkpoint.write({ generation: 4, state: "pending", intent: pending("revoke", "claude") });
        await unchangedWhile(room, () => room.operator.reconcile(), QUARANTINED);
        await assert.rejects(room.gate.readTask(dot.bearer, { taskId: "t" }), QUARANTINED);
        assert.deepEqual(await room.operator.resetAll(), { generation: 5, revoked: 2 });

        // An issue whose answer was lost: the seat's previous bearer is gone, the new one was never shown.
        const again = await room.operator.issue({ seat: "claude", ttlMs: DAY });
        faults.after = 2;
        await assert.rejects(room.operator.issue({ seat: "claude", ttlMs: DAY }), /after commit/);
        const second = await room.checkpoint.read();
        // Every attempt draws a new ID, including the reset in between.
        assert.equal(new Set([mark.intent.id, second.intent.id, (await generationOf(room)).intent.id]).size, 2);
        assert.notEqual(second.intent.id, mark.intent.id);
        assert.equal((await room.operator.reconcile()).applied, true);
        await assert.rejects(room.gate.readTask(again.bearer, { taskId: "t" }), UNAUTHENTICATED);
      } finally { await room.cleanup(); }
    },

    async "a loss before commit is never rewound: quarantine until resetAll and reissue"() {
      const broken = { current: null };
      const room = await setup(driver, { operatorStore: openStore => { broken.current = faulty(openStore); return broken.current.wrap; } });
      try {
        const { faults } = broken.current;
        await room.operator.init();
        const dot = await room.operator.issue({ seat: "dot", ttlMs: DAY });
        const claude = await room.operator.issue({ seat: "claude", ttlMs: DAY });
        await room.gate.write(dot.bearer, created("t"));
        faults.before = 2;
        await assert.rejects(room.operator.revoke({ seat: "claude" }), /before commit/);
        assert.deepEqual([(await room.checkpoint.read()).generation, (await generationOf(room)).generation], [4, 3]);
        // The room is one generation behind: it might be a real pre-commit loss or a committed change undone by a restore.
        await unchangedWhile(room, () => room.operator.reconcile(), QUARANTINED);
        for (const bearer of [dot.bearer, claude.bearer]) {
          await assert.rejects(room.gate.readTask(bearer, { taskId: "t" }), QUARANTINED);
          await assert.rejects(room.gate.inspect(bearer), QUARANTINED);
        }
        // A process that died after writing "pending" and before its transaction looks the same.
        await room.checkpoint.write({ generation: 4, state: "pending", intent: pending("issue", "grok") });
        await unchangedWhile(room, () => room.operator.reconcile(), QUARANTINED);
        assert.deepEqual(await room.operator.resetAll(), { generation: 5, revoked: 2 });
        assert.equal((await generationOf(room)).intent.op, "reset");
        for (const bearer of [dot.bearer, claude.bearer]) await assert.rejects(room.gate.inspect(bearer), UNAUTHENTICATED);
        const fresh = await room.operator.issue({ seat: "dot", ttlMs: DAY });
        assert.equal((await room.gate.readTask(fresh.bearer, { taskId: "t" })).state, "assigned");
      } finally { await room.cleanup(); }
    },

    async "a committed revoke with a lost acknowledgement, then an older snapshot restored, never brings the bearer back"() {
      const broken = { current: null };
      const room = await setup(driver, { operatorStore: openStore => { broken.current = faulty(openStore); return broken.current.wrap; } });
      try {
        const { faults } = broken.current;
        await room.operator.init();
        const dot = await room.operator.issue({ seat: "dot", ttlMs: DAY });
        const claude = await room.operator.issue({ seat: "claude", ttlMs: DAY });
        await room.gate.write(dot.bearer, created("t"));
        const backup = await room.snapshot();
        faults.after = 2;
        await assert.rejects(room.operator.revoke({ seat: "claude" }), /after commit/);
        await room.restore(backup);
        assert.deepEqual([(await room.checkpoint.read()).state, (await room.checkpoint.read()).generation,
          (await generationOf(room)).generation], ["pending", 4, 3]);
        // Reconciles racing each other and the gate, over both pools where the driver has two: none settles, none admits.
        const racing = await Promise.allSettled([room.operator.reconcile(), room.operatorOf().reconcile(),
          ...Array.from({ length: 6 }, (_, i) => i % 2 ? room.gate.inspect(claude.bearer) : room.gate.readTask(claude.bearer, { taskId: "t" }))]);
        assert.ok(racing.every(item => item.status === "rejected" && item.reason.code === "E_QUARANTINED"),
          racing.map(item => item.reason?.code ?? item.status).join(","));
        assert.equal((await room.checkpoint.read()).state, "pending");
        assert.deepEqual(await room.operator.resetAll(), { generation: 5, revoked: 2 });
        for (const bearer of [dot.bearer, claude.bearer]) await assert.rejects(room.gate.inspect(bearer), UNAUTHENTICATED);
      } finally { await room.cleanup(); }
    },

    async "a lock left by a dead operator refuses every change until a person removes it"() {
      const room = await setup(driver);
      try {
        await room.operator.init();
        const dot = await room.operator.issue({ seat: "dot", ttlMs: DAY });
        await writeFile(room.lockPath, "12345");
        const impatient = room.operatorOf(undefined, { lockWaitMs: 50 });
        await assert.rejects(impatient.revoke({ seat: "dot" }), codes("E_OPERATOR_BUSY", 409));
        assert.equal((await room.gate.inspect(dot.bearer)).seat, "dot");
        await unlink(room.lockPath);
        assert.deepEqual(await impatient.revoke({ seat: "dot" }), { seat: "dot", revoked: true });
      } finally { await room.cleanup(); }
    },

    async "a restored older database, or an older checkpoint, is refused until resetAll"() {
      const room = await setup(driver);
      try {
        await room.operator.init();
        const dot = await room.operator.issue({ seat: "dot", ttlMs: DAY });
        const claude = await room.operator.issue({ seat: "claude", ttlMs: DAY });
        await room.gate.write(dot.bearer, created("t"));
        const backup = await room.snapshot();
        await room.operator.revoke({ seat: "claude" });
        // The restored database still holds claude's credential as active, but it is never accepted again.
        await room.restore(backup);
        for (const bearer of [claude.bearer, dot.bearer]) await assert.rejects(room.gate.readTask(bearer, { taskId: "t" }), QUARANTINED);
        await assert.rejects(room.operator.reconcile(), QUARANTINED);
        await assert.rejects(room.operator.issue({ seat: "grok", ttlMs: 1000 }), QUARANTINED);
        assert.deepEqual(await room.operator.resetAll(), { generation: 5, revoked: 2 });
        for (const bearer of [claude.bearer, dot.bearer]) await assert.rejects(room.gate.readTask(bearer, { taskId: "t" }), UNAUTHENTICATED);
        const fresh = await room.operator.issue({ seat: "dot", ttlMs: DAY });
        assert.equal((await room.gate.readTask(fresh.bearer, { taskId: "t" })).state, "assigned");

        // The other direction: an older checkpoint file put back over a newer database.
        const oldFile = await readFile(room.checkpointPath, "utf8");
        const grok = await room.operator.issue({ seat: "grok", ttlMs: DAY });
        await writeFile(room.checkpointPath, oldFile);
        await assert.rejects(room.gate.readTask(grok.bearer, { taskId: "t" }), QUARANTINED);
        assert.equal((await room.operator.resetAll()).revoked, 4);
        await assert.rejects(room.gate.readTask(grok.bearer, { taskId: "t" }), UNAUTHENTICATED);
      } finally { await room.cleanup(); }
    },

    async "operators that bypass the lock never both apply at one generation"() {
      const room = await setup(driver);
      try {
        await room.operator.init();
        const stray = room.operatorOf(undefined, { lockPath: join(room.directory, "other.lock") });
        const outcomes = await Promise.allSettled([room.operator.issue({ seat: "dot", ttlMs: DAY }),
          stray.issue({ seat: "claude", ttlMs: DAY })]);
        const applied = Object.values(await room.records()).filter(value => value?.schema === "ai-office.seat-credential.v1").length;
        const generation = Object.values(await room.records()).find(value => value?.schema === "ai-office.seat-generation.v1").generation;
        assert.equal(applied, generation - 1, "Each applied change has its own generation");
        assert.ok(outcomes.some(item => item.status === "fulfilled"));
      } finally { await room.cleanup(); }
    },

    async "concurrent operators in one process are serialized by the lock"() {
      const room = await setup(driver);
      try {
        await room.operator.init();
        const other = room.operatorOf();
        const results = await Promise.all([
          room.operator.issue({ seat: "dot", ttlMs: DAY }), other.issue({ seat: "claude", ttlMs: DAY }),
          room.operator.revoke({ seat: "claude" }), other.issue({ seat: "grok", ttlMs: DAY }),
        ]);
        assert.equal(results.length, 4);
        const mark = await room.checkpoint.read();
        assert.deepEqual([mark.state, mark.generation], ["committed", 5]);
        assert.equal(Object.values(await room.records()).find(value => value?.schema === "ai-office.seat-generation.v1").generation, 5);
        for (const seat of ["dot", "grok"]) assert.equal((await room.gate.inspect(results.find(r => r.seat === seat).bearer)).seat, seat);
      } finally { await room.cleanup(); }
    },
  };
}
