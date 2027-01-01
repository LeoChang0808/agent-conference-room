// N7-A2 runtime wiring, offline: the exact switches, the path split on core's link socket, decline-only triage while
// meetings are on, the gateway's explicit room, and the compose override. ops/seat-test-runtime/meeting-pg.integration.mjs
// runs the same wiring on real PostgreSQL.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { MEETING_LINK_PATH } from "../../cloudflare-room/src/office-meeting-link.mjs";
import { dispatchFunctionReady, gatewayMeetingRoom, MEETING_LIFECYCLE_GATE, meetingDispatchEnabled, meetingEnabled, meetingFunctionReady, meetingTriage, startCoreMeeting, withMeetingPath } from "./meeting.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const code = promise => promise.then(() => "ok", error => error.code);

test("the switch is exactly \"true\"; anything else is off", () => {
  assert.equal(meetingEnabled({ AI_OFFICE_MEETING: "true" }), true);
  for (const value of [undefined, "", "TRUE", "1", "yes", " true"]) assert.equal(meetingEnabled({ AI_OFFICE_MEETING: value }), false, String(value));
});

test("core's link socket: only the meeting path reaches the meeting handler; everything else is unchanged", async () => {
  const seen = [];
  const base = { handle: request => { seen.push(["base", request.path]); return { status: 200 }; } };
  const meeting = { handle: request => { seen.push(["meeting", request.path]); return { status: 201 }; } };
  const router = withMeetingPath(base, meeting);
  for (const path of [MEETING_LINK_PATH, "/internal/seat-gate/v1", "/internal/mcp-events/v1", "/internal/meeting/v2", "/internal/meeting/v1/"]) {
    await router.handle({ path });
  }
  assert.deepEqual(seen, [["meeting", MEETING_LINK_PATH], ["base", "/internal/seat-gate/v1"], ["base", "/internal/mcp-events/v1"],
    ["base", "/internal/meeting/v2"], ["base", "/internal/meeting/v1/"]]);
  assert.throws(() => withMeetingPath(base, null), TypeError);
});

test("triage while meetings are on: list and decline pass; an accept, or anything not exactly a decline, never reaches N3", async () => {
  const calls = [];
  const triage = { scope: { environment: "test", officeId: "office-test-a", roomId: "room-test-a" },
    list: async bearer => { calls.push(["list", bearer]); return { requests: [] }; },
    decide: async (bearer, input) => { calls.push(["decide", input.decision]); return { status: "declined" }; } };
  const wrapped = meetingTriage(triage);
  assert.equal(wrapped.scope, triage.scope, "the seat gate still checks the same room");
  await wrapped.list("b");
  assert.equal((await wrapped.decide("b", { requestId: "x", decision: "decline", reason: "No" })).status, "declined");
  for (const input of [{ requestId: "x", decision: "accept", tasks: [] }, { requestId: "x" }, null, [], "accept",
    Object.create({ decision: "decline" })]) {
    await assert.rejects(wrapped.decide("b", input), { code: "E_MEETING_REQUIRED", status: 409 }, JSON.stringify(input));
  }
  assert.deepEqual(calls, [["list", "b"], ["decide", "decline"]]);
});

test("the gateway's room is named explicitly and exactly, as a real-seat Test room", () => {
  assert.deepEqual(gatewayMeetingRoom({ AI_OFFICE_MEETING_OFFICE: "office-test-a", AI_OFFICE_MEETING_ROOM: "room-test-a" }),
    { environment: "test", officeId: "office-test-a", roomId: "room-test-a" });
  for (const env of [{}, { AI_OFFICE_MEETING_OFFICE: "office-test-a" }, { AI_OFFICE_MEETING_OFFICE: "office-syn-a", AI_OFFICE_MEETING_ROOM: "room-test-a" },
    { AI_OFFICE_MEETING_OFFICE: "office-test-a", AI_OFFICE_MEETING_ROOM: "room-prod-a" }]) {
    assert.throws(() => gatewayMeetingRoom(env), { code: "E_MEETING_ROOM" }, JSON.stringify(env));
  }
});

test("core refuses to start when the reviewed function cannot be confirmed; nothing is written", async () => {
  const queries = [];
  const pool = state => ({ connect: async () => ({ query: async text => {
    queries.push(text);
    if (state === "broken") throw new Error("connection lost");
    if (/to_regclass/.test(text)) return { rows: [{ ready: state === "absent" ? "false" : "true" }] };
    if (/FROM pg_catalog.pg_proc/.test(text)) return { rows: [] };
    return { rows: [] };
  }, release: () => {} }) });
  for (const state of ["absent", "missing", "broken"]) assert.equal(await meetingFunctionReady(pool(state)), false, state);
  assert.equal(await code(startCoreMeeting({ pool: pool("absent"), room: {}, checkpoint: {}, identity: {}, killSwitch: () => false,
    now: Date.now, sleep: async () => {} })), "E_MEETING_UNAVAILABLE");
  assert.ok(queries.every(text => !/\b(INSERT|UPDATE|DELETE|CREATE|GRANT|ALTER|DROP)\b/i.test(text)), "read only");
  assert.ok(queries.some(text => /READ ONLY/.test(text)));
});

test("compose: meetings only through compose.meeting.json; the gateway's room must be named", () => {
  const base = readFileSync(join(here, "compose.json"), "utf8");
  assert.doesNotMatch(base, /AI_OFFICE_MEETING/, "off in the base file");
  const override = JSON.parse(readFileSync(join(here, "compose.meeting.json"), "utf8"));
  assert.deepEqual(Object.keys(override), ["services"]);
  assert.deepEqual(Object.keys(override.services), ["core", "mcp-gateway"], "no volume, port, network or other service");
  assert.deepEqual(override.services.core, { environment: { AI_OFFICE_MEETING: "true" } });
  const gateway = override.services["mcp-gateway"];
  assert.deepEqual(Object.keys(gateway), ["environment"]);
  assert.equal(gateway.environment.AI_OFFICE_MEETING, "true");
  assert.match(gateway.environment.AI_OFFICE_MEETING_OFFICE, /^\$\{AI_OFFICE_MEETING_OFFICE:\?/);
  assert.match(gateway.environment.AI_OFFICE_MEETING_ROOM, /^\$\{AI_OFFICE_MEETING_ROOM:\?/);
});

test("gate options: the lifecycle gate gets the linked lifecycle and strict creation, never internal create", () => {
  assert.deepEqual(MEETING_LIFECYCLE_GATE, { meetingTasks: true, meetingOnlyCreation: true });
  assert.equal(Object.hasOwn(MEETING_LIFECYCLE_GATE, "internalMeetingTaskCreate"), false);
  const roles = readFileSync(join(here, "roles.mjs"), "utf8");
  assert.doesNotMatch(roles, /internalMeetingTaskCreate|createMeetingTask/, "the runtime builds no internal creation itself");
  const meeting = readFileSync(join(here, "meeting.mjs"), "utf8");
  assert.doesNotMatch(meeting, /internalMeetingTaskCreate|createMeetingTask/, "only C4/C5's createPgMeetingDispatch builds it");
});

test("dispatch: exactly \"true\" together with meetings and triage; the flag alone refuses the start", () => {
  assert.equal(meetingDispatchEnabled({}), false);
  assert.equal(meetingDispatchEnabled({ AI_OFFICE_MEETING_DISPATCH: "TRUE", AI_OFFICE_MEETING: "true", AI_OFFICE_TASK_TRIAGE: "true" }), false);
  assert.equal(meetingDispatchEnabled({ AI_OFFICE_MEETING_DISPATCH: "true", AI_OFFICE_MEETING: "true", AI_OFFICE_TASK_TRIAGE: "true" }), true);
  for (const env of [{ AI_OFFICE_MEETING_DISPATCH: "true" }, { AI_OFFICE_MEETING_DISPATCH: "true", AI_OFFICE_MEETING: "true" },
    { AI_OFFICE_MEETING_DISPATCH: "true", AI_OFFICE_TASK_TRIAGE: "true" }]) {
    assert.throws(() => meetingDispatchEnabled(env), { code: "E_MEETING_DISPATCH_PREREQ" }, JSON.stringify(env));
  }
  const override = JSON.parse(readFileSync(join(here, "compose.meeting-dispatch.json"), "utf8"));
  assert.deepEqual(override, { services: { core: { environment: { AI_OFFICE_MEETING_DISPATCH: "true" } },
    "mcp-gateway": { environment: { AI_OFFICE_MEETING_DISPATCH: "true" } } } });
  assert.doesNotMatch(readFileSync(join(here, "compose.json"), "utf8"), /AI_OFFICE_MEETING_DISPATCH/);
});

test("dispatch: N3's decide function must be confirmed READ ONLY; anything unclear refuses", async () => {
  const queries = [];
  const pool = fails => ({ connect: async () => ({ query: async text => {
    queries.push(text);
    if (fails) throw new Error("connection lost");
    return { rows: [] };
  }, release: () => {} }) });
  assert.equal(await dispatchFunctionReady(pool(false)), false);
  assert.equal(await dispatchFunctionReady(pool(true)), false);
  assert.ok(queries.every(text => !/\b(INSERT|UPDATE|DELETE|CREATE|GRANT|ALTER|DROP)\b/i.test(text)));
});
