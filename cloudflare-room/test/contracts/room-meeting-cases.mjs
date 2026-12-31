import assert from "node:assert/strict";
import { PHASES, SCOPES, SEATS } from "../../src/core.mjs";
import { createSyntheticMeetingContextSource, createSyntheticMeetingService } from "../../src/office-room-meeting-service.mjs";

const NOW = Date.parse("2030-01-01T00:00:00Z");
const scope = (room = "a", office = "a") => ({ environment: "test", officeId: "office-syn-" + office, roomId: "room-syn-" + room });
const op = { ...scope(), kind: "operator" };
const agent = (seat, i) => ({ ...scope(), kind: "agent", seat, scopes: SCOPES, userId: String(i + 1), approvedAt: NOW,
  grantId: "00000000-0000-0000-0000-" + String(i + 1).padStart(12, "0") });
const meeting = { title: "Format choice", context: "Compare fictional templates", tasks: { dot: "Choose headings" },
  confirm: true, synthetic: true };
const forbidden = { status: 403 }, conflict = { status: 409 };
const principals = Object.fromEntries(SEATS.map((seat, i) => [seat, agent(seat, i)]));

function bind(driver, contextSource = createSyntheticMeetingContextSource(), clock = () => NOW) {
  const service = (via = 0, where = scope(), enabled = true) => createSyntheticMeetingService({
    ...where, contexts: contextSource, enabled, now: clock, openStore: driver.openStore(via),
  });
  const who = Object.fromEntries(Object.entries(principals).map(([seat, principal]) => [seat, contextSource.issue(principal)]));
  return { service, who, owner: contextSource.issue(op), contexts: contextSource };
}

export const CASES = [
  ["operator approval, blind rounds, competing submissions and durable nine-of-nine", async driver => {
    const { service, who, owner } = bind(driver);
    const a = service(), b = service(1);
    const { id: roomId } = await a.initialize(owner, meeting);
    await assert.rejects(b.initialize(owner, meeting), conflict);
    await assert.rejects(a.operate(owner, "open", { roomId, confirm: false }), forbidden);
    await a.operate(owner, "open", { roomId, confirm: true });
    const empty = await driver.snapshot();
    await assert.rejects(b.agent(who.dot, "request_access", {}), { status: 400 });
    await assert.rejects(b.agent(who.dot, "submit", { roomId, phase: "proposal", text: "Unauthorized" }), forbidden);
    assert.deepEqual(await driver.snapshot(), empty);

    for (const seat of SEATS) {
      const pending = await a.agent(who[seat], "request_access", { roomId });
      assert.deepEqual(pending, { seat, session: principals[seat].grantId, status: "pending" });
      const before = await driver.snapshot();
      assert.deepEqual(await b.agent(who[seat], "request_access", { roomId }), pending);
      await assert.rejects(b.agent(who[seat], "get_packet", { roomId }), forbidden);
      await assert.rejects(b.operate(who[seat], "approve", { roomId, grantId: pending.session, confirm: true }), forbidden);
      assert.deepEqual(await driver.snapshot(), before);
      await assert.rejects(b.operate(owner, "approve", { roomId, grantId: pending.session, confirm: false }), forbidden);
      await b.operate(owner, "approve", { roomId, grantId: pending.session, confirm: true });
    }

    for (const [index, phase] of PHASES.entries()) {
      const packet = await a.agent(who.dot, "get_packet", { roomId });
      assert.equal(packet.phase, phase);
      assert.deepEqual(Object.keys(packet.previousRounds), PHASES.slice(0, index));
      assert.equal(packet.alreadySubmitted, false);
      const input = { roomId, phase, text: "Synthetic note " + phase };
      const competition = await Promise.allSettled([a.agent(who.dot, "submit", input), b.agent(who.dot, "submit", input)]);
      assert.equal(competition.filter(result => result.status === "fulfilled").length, 1);
      assert.equal(competition.find(result => result.status === "rejected").reason.status, 409);
      const saved = await driver.snapshot();
      await assert.rejects(b.agent(who.dot, "submit", input), conflict);
      await assert.rejects(b.agent(who.dot, "submit", { ...input, text: "Different" }), conflict);
      assert.deepEqual(await driver.snapshot(), saved);
      const peer = await b.agent(who.claude, "get_packet", { roomId });
      assert.equal(peer.alreadySubmitted, false);
      assert.equal(Object.hasOwn(peer.previousRounds, phase), false);
      const otherSeats = await Promise.all([
        a.agent(who.claude, "submit", input), b.agent(who.grok, "submit", input),
      ]);
      assert.deepEqual(new Set(otherSeats.map(result => result.nextPhase)), new Set([phase, PHASES[index + 1] ?? "awaiting_human"]));
      const settled = await driver.snapshot();
      await assert.rejects(a.agent(who.grok, "submit", input), conflict);
      assert.deepEqual(await driver.snapshot(), settled);
    }

    const status = await a.operate(owner, "status", { roomId });
    assert.equal(status.phase, "awaiting_human");
    assert.deepEqual(status.counts, { proposal: 3, review: 3, revision: 3 });
    const beforeRestart = await driver.snapshot();
    await driver.restart();
    const recovered = bind(driver);
    await assert.rejects(recovered.service().operate(owner, "status", { roomId }), forbidden);
    assert.deepEqual(await recovered.service(1).operate(recovered.owner, "status", { roomId }), status);
    assert.deepEqual(await driver.snapshot(), beforeRestart);
    await recovered.service().operate(recovered.owner, "close", { roomId });
    const closed = await recovered.service(1).operate(recovered.owner, "status", { roomId });
    assert.equal(closed.phase, "closed");
    assert.equal(closed.open, false);
    assert.deepEqual(closed.counts, status.counts);
    assert.ok(Object.values(closed.grants).every(grant => grant.status === "revoked"));
    const closedSnapshot = await driver.snapshot();
    await driver.restart();
    const reopening = bind(driver);
    assert.deepEqual(await reopening.service().operate(reopening.owner, "status", { roomId }), closed);
    assert.deepEqual(await driver.snapshot(), closedSnapshot);
  }],
  ["scope, opaque context, revoked grant and disabled feature fail without writes", async driver => {
    let now = NOW;
    const { service, who, owner, contexts } = bind(driver, undefined, () => now);
    assert.throws(() => service(0, { ...scope(), environment: "production" }), TypeError);
    const a = service(), b = service(1, scope("b"));
    const { id: roomId } = await a.initialize(owner, meeting);
    const before = await driver.snapshot();
    const auth = { roomId };
    const blocked = [
      a.agent({ ...who.dot }, "request_access", auth),
      a.agent(owner, "request_access", auth),
      b.agent(who.dot, "request_access", auth),
      b.initialize(owner, meeting),
      a.agent(contexts.issue({ ...principals.dot, officeId: "office-syn-b" }), "request_access", auth),
      a.agent(contexts.issue({ ...principals.dot, environment: "production" }), "request_access", auth),
      service(0, scope(), false).operate(owner, "status", auth),
    ];
    for (const result of await Promise.allSettled(blocked)) {
      assert.equal(result.status, "rejected");
      assert.equal(result.reason.status, 403);
    }
    assert.deepEqual(await driver.snapshot(), before);
    await a.operate(owner, "open", { roomId, confirm: true });
    const saved = await driver.snapshot();
    await assert.rejects(a.agent(who.dot, "request_access", { roomId: principals.dot.grantId }), conflict);
    await assert.rejects(a.agent(who.dot, "request_access", { roomId, grantId: principals.dot.grantId }), { status: 400 });
    assert.deepEqual(await driver.snapshot(), saved);
    const { session } = await a.agent(who.dot, "request_access", auth);
    await a.operate(owner, "approve", { roomId, grantId: session, confirm: true });
    now += 12 * 60 * 60 * 1000;
    const expired = await driver.snapshot();
    await assert.rejects(a.agent(who.dot, "get_packet", auth), forbidden);
    assert.deepEqual(await driver.snapshot(), expired);
    await a.operate(owner, "revoke", { roomId, grantId: session });
    now = NOW;
    const revoked = await driver.snapshot();
    await assert.rejects(a.agent(who.dot, "get_packet", auth), forbidden);
    assert.deepEqual(await driver.snapshot(), revoked);
  }],
  ["shape-valid but unreachable states cannot disclose responses or mutate storage", async driver => {
    const { service, who, owner } = bind(driver);
    const a = service(), b = service(1);
    const { id: roomId } = await a.initialize(owner, meeting);
    await a.operate(owner, "open", { roomId, confirm: true });
    const { session: grantId } = await a.agent(who.dot, "request_access", { roomId });
    await a.operate(owner, "approve", { roomId, grantId, confirm: true });
    const submission = { roomId, phase: "proposal", text: "Private until proposal is complete" };
    await a.agent(who.dot, "submit", submission);
    // Test-only writes via the storage port preserve the normal scoped envelope.
    const storage = driver.openStore(0)({ ...scope(), enabled: true });
    const { state: good } = await storage.transaction(tx => tx.get("meeting-state"));
    const put = state => storage.transaction(tx => tx.put("meeting-state", { state }));
    const closedAudit = state => state.audit.push({ seq: state.audit.length + 1,
      at: new Date(NOW).toISOString(), action: "closed" });
    const cases = [
      ["early review discloses partial proposal", s => { s.phase = "review"; }],
      ["future reply", s => { s.rounds.review.dot = s.rounds.proposal.dot; }],
      ["full active round", s => {
        for (const seat of SEATS) s.rounds.proposal[seat] = { ...s.rounds.proposal.dot, seat };
      }],
      ["premature human handoff", s => { s.phase = "awaiting_human"; }],
      ["opened state marked unopened", s => { s.open = false; }],
      ["closed but open", s => { s.phase = "closed"; s.grants[grantId].status = "revoked"; closedAudit(s); }],
      ["closed but still approved", s => { s.phase = "closed"; s.open = false; closedAudit(s); }],
      ["closed with impossible prefix", s => {
        s.phase = "closed"; s.open = false; s.grants[grantId].status = "revoked";
        s.rounds.revision.dot = s.rounds.proposal.dot; closedAudit(s);
      }],
      ["two approvals for one seat", s => { s.grants[principals.claude.grantId] = { ...s.grants[grantId] }; }],
    ];
    for (const [name, corrupt] of cases) {
      const state = structuredClone(good);
      corrupt(state);
      await put(state);
      const stored = await driver.snapshot();
      for (const call of [
        () => b.agent(who.dot, "get_packet", { roomId }),
        () => b.agent(who.dot, "request_access", { roomId }),
        () => b.agent(who.claude, "submit", submission),
        () => b.operate(owner, "status", { roomId }),
        () => b.operate(owner, "open", { roomId, confirm: true }),
        () => b.operate(owner, "approve", { roomId, grantId, confirm: true }),
        () => b.operate(owner, "revoke", { roomId, grantId }),
        () => b.operate(owner, "close", { roomId }),
        () => b.initialize(owner, meeting),
      ]) {
        await assert.rejects(call, { status: 500, message: "Invalid persisted meeting state" }, name);
      }
      assert.deepEqual(await driver.snapshot(), stored, name);
    }
    await put(good);
    const packet = await b.agent(who.dot, "get_packet", { roomId });
    assert.deepEqual(packet.previousRounds, {});
    assert.equal(packet.alreadySubmitted, true);
    await b.operate(owner, "close", { roomId });
    const closed = await a.operate(owner, "status", { roomId });
    assert.equal(closed.phase, "closed");
    assert.equal(closed.open, false);
    assert.deepEqual(closed.counts, { proposal: 1, review: 0, revision: 0 });
    assert.equal(closed.grants[grantId].status, "revoked");
    await driver.restart();
    const recovered = bind(driver);
    assert.deepEqual(await recovered.service(1).operate(recovered.owner, "status", { roomId }), closed);
  }],
];
