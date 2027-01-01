// N7-A2, default off: the three seats' meeting on the runtime, only when AI_OFFICE_MEETING is exactly "true" on core
// and on the gateway (compose.meeting.json). Contract: docs/n7-protocol-contract.md (v2).
//
// Core: the meeting link path (/internal/meeting/v1) joins core's existing private link socket, next to the seat gate
// (and events); every other path reaches the existing handler unchanged. The meetings are Dot's strict PostgreSQL
// adapter (createPgRoomMeetingThreads, always authority-bound), unchanged. Core refuses to start (E_MEETING_UNAVAILABLE)
// unless Dot's reviewed function meeting_request_is_pending is in its exact shape and seat_core may execute it: this
// module runs no migration and grants nothing. With N3 triage also on, core's triage is decline-only (meetingTriage):
// an accept would assign execution without the meeting, so core refuses it until the decision-linked dispatch exists.
//
// Gateway: the four meeting tools (office-mcp-gateway.mjs, meetingTools: true), forwarded over the same link socket and
// key. The gateway has no room config of its own, so the operator names the room explicitly (AI_OFFICE_MEETING_OFFICE,
// AI_OFFICE_MEETING_ROOM); core refuses any other room. No new socket, port, route, volume, key, scope or grant, and
// nothing on the edge link.
import { randomBytes } from "node:crypto";
import { createMeetingLinkClient, meetingGateOperations } from "../../cloudflare-room/src/office-meeting-link-client.mjs";
import { checkMeetingRoom, createMeetingLinkHandler, MEETING_LINK_PATH } from "../../cloudflare-room/src/office-meeting-link.mjs";
import { createPgMeetingDispatch } from "../../cloudflare-room/src/office-room-meeting-dispatch-pg.mjs";
import { createPgRoomMeetingThreads, meetingRequestFunctionState } from "../../cloudflare-room/src/office-room-meeting-thread-pg.mjs";
import { TRIAGE_SIGNATURES, triageDecideFunctionState } from "../../cloudflare-room/src/office-room-task-request-triage.mjs";
import { createPgRoomStoragePort } from "../../cloudflare-room/src/office-room-storage-pg.mjs";
import { createSeatCredentialTaskGate } from "../../cloudflare-room/src/office-room-seat-credential.mjs";
import { GATE_LIMITS, LINK_HOST } from "./layout.mjs";

/** The link socket's listener caps every body at CORE_LIMITS.maxBodyBytes (16384); the meeting stays within it. */
export const MEETING_LINK_LIMITS = Object.freeze({ maxBodyBytes: 16384, maxInFlight: 8, callTimeoutMs: 10000, clockSkewMs: 5000,
  maxNonces: 8192 });
export const MEETING_CLIENT_LIMITS = Object.freeze({ timeoutMs: 12000, maxOutstanding: 8, maxResponseBytes: 262144 });
const FUNCTION = "account_synthetic.meeting_request_is_pending(text,text,text,text)";
const coded = code => Object.assign(new Error(code), { code });

export const meetingEnabled = env => env.AI_OFFICE_MEETING === "true";

/**
 * N7-A3: Dot's dispatch of a decided meeting (office_meeting_dispatch), only when AI_OFFICE_MEETING_DISPATCH is exactly
 * "true" together with AI_OFFICE_MEETING and AI_OFFICE_TASK_TRIAGE; the dispatch flag without both refuses the start
 * (E_MEETING_DISPATCH_PREREQ), on core and on the gateway alike.
 */
export function meetingDispatchEnabled(env) {
  if (env.AI_OFFICE_MEETING_DISPATCH !== "true") return false;
  if (env.AI_OFFICE_MEETING !== "true" || env.AI_OFFICE_TASK_TRIAGE !== "true") throw coded("E_MEETING_DISPATCH_PREREQ");
  return true;
}

/**
 * The server-only gate options while meetings are on (docs/n7-meeting-work-execution.md). The lifecycle gate, behind
 * every seat's task operations on the link socket, gets the linked lifecycle and Dot's strict meeting-only creation (no
 * fresh ordinary task.created with any ID; exact historical replays keep working), and no new operation.
 */
export const MEETING_LIFECYCLE_GATE = Object.freeze({ meetingTasks: true, meetingOnlyCreation: true });

/** Dot's reviewed predicate, in its exact shape, and seat_core's EXECUTE on it; checked READ ONLY on the core pool. */
export async function meetingFunctionReady(pool) {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY");
    const state = await meetingRequestFunctionState(client);
    const allowed = state === "current" ? (await client.query(
      "SELECT pg_catalog.has_function_privilege(current_user, $1, 'EXECUTE')::text AS allowed", [FUNCTION])).rows[0]?.allowed : "false";
    await client.query("ROLLBACK");
    return state === "current" && allowed === "true";
  } catch {
    broken = true;
    return false;
  } finally {
    client.release(broken);
  }
}

/** N3's reviewed decide function, in its exact shape, and seat_core's EXECUTE on it; checked READ ONLY on the core pool. */
export async function dispatchFunctionReady(pool) {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY");
    const state = await triageDecideFunctionState(client);
    const allowed = state === "current" ? (await client.query(
      "SELECT pg_catalog.has_function_privilege(current_user, $1, 'EXECUTE')::text AS allowed", [TRIAGE_SIGNATURES.decide])).rows[0]?.allowed : "false";
    await client.query("ROLLBACK");
    return state === "current" && allowed === "true";
  } catch {
    broken = true;
    return false;
  } finally {
    client.release(broken);
  }
}

/**
 * Core: the meeting link handler for core's own room, or E_MEETING_UNAVAILABLE. With `dispatch`, also Dot's dispatch
 * (C4/C5's createPgMeetingDispatch, unchanged: one joined N3 room transaction, the gate's internal creation on the
 * original room handle), or E_MEETING_DISPATCH_UNAVAILABLE when N3's decide function cannot be confirmed.
 */
export async function startCoreMeeting({ pool, room, checkpoint, identity, killSwitch, now, sleep, log = () => {}, dispatch = false }) {
  if (typeof dispatch !== "boolean") throw new TypeError("dispatch must be true or false");
  if (!(await meetingFunctionReady(pool))) throw coded("E_MEETING_UNAVAILABLE");
  if (dispatch && !(await dispatchFunctionReady(pool))) throw coded("E_MEETING_DISPATCH_UNAVAILABLE");
  const gate = { limits: GATE_LIMITS.limits, requestsPerMinute: GATE_LIMITS.requestsPerMinute, cursorTtlMs: GATE_LIMITS.cursorTtlMs, checkpoint };
  const threads = createPgRoomMeetingThreads({ pool, ...room, now, gate, enabled: true });
  // The same room's real-seat gate, for the declared-seat comparison before any meeting transaction.
  const seats = createSeatCredentialTaskGate({ openStore: scope => createPgRoomStoragePort({ pool, ...scope }), ...room, now, enabled: true,
    profile: "test-seat", ...gate });
  const scope = { environment: room.environment, officeId: room.officeId, roomId: room.roomId };
  return createMeetingLinkHandler({ enabled: true, killSwitch, identity, allowedHost: LINK_HOST, limits: MEETING_LINK_LIMITS,
    room: scope, threads, inspect: bearer => seats.inspect(bearer),
    ...(dispatch ? { dispatch: createPgMeetingDispatch({ pool, ...scope, now, gate, enabled: true }) } : {}),
    now, sleep, log: entry => log({ path: "meeting", ...entry }) });
}

/** Core's link socket: the meeting path to the meeting handler, every other request to the existing handler, unchanged. */
export function withMeetingPath(base, meeting) {
  if (typeof base?.handle !== "function" || typeof meeting?.handle !== "function") throw new TypeError("Two link handlers are required");
  return Object.freeze({
    handle: (request = {}, options = {}) => (request.path === MEETING_LINK_PATH ? meeting : base).handle(request, options),
  });
}

/**
 * N3 triage while meetings are on: list and decline unchanged (core decides them in their own transaction); an accept,
 * or anything that is not exactly a decline, is refused here, before any transaction (E_MEETING_REQUIRED).
 */
export function meetingTriage(triage) {
  if (typeof triage?.list !== "function" || typeof triage.decide !== "function") throw new TypeError("A triage is required");
  const required = () => Object.assign(new Error("E_MEETING_REQUIRED"), { code: "E_MEETING_REQUIRED", status: 409 });
  return Object.freeze({
    scope: triage.scope,
    list: bearer => triage.list(bearer),
    async decide(bearer, input) {
      const decline = input !== null && typeof input === "object" && !Array.isArray(input) && Object.hasOwn(input, "decision") &&
        input.decision === "decline";
      if (!decline) throw required();
      return triage.decide(bearer, input);
    },
  });
}

/** Gateway: the room the operator named for the meeting, exactly; anything else refuses the gateway's start. */
export function gatewayMeetingRoom(env) {
  const room = { environment: "test", officeId: env.AI_OFFICE_MEETING_OFFICE, roomId: env.AI_OFFICE_MEETING_ROOM };
  if (!checkMeetingRoom(room)) throw coded("E_MEETING_ROOM");
  return Object.freeze(room);
}

/** Gateway: the four meeting gate operations over the existing link socket and key. */
export function buildMeetingGate({ identity, transport, room, inspect, now = Date.now }) {
  const client = createMeetingLinkClient({ enabled: true, baseUrl: "http://" + LINK_HOST, identity, limits: MEETING_CLIENT_LIMITS, room, now,
    random: size => randomBytes(size), transport });
  return meetingGateOperations({ client, inspect });
}
