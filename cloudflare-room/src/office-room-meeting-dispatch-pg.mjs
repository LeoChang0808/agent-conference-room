// N7-C4 draft, default off: the meeting dispatch (office-room-meeting-dispatch.mjs) on PostgreSQL, in ONE joined room
// transaction: N3's room lock (inRoomTransaction), the real-seat P1 gate built on that same transaction with the
// internal N7-WORK options (meetingTasks, internalMeetingTaskCreate, internalMeetingAuthority) and the strict
// meetingOnlyCreation (so no ordinary task.created can pass in this transaction), the room port opened
// with meetingTaskRecords and the N7 meeting record check, and N3's reviewed decide function on the same connection.
// The original port transaction handle is passed to the gate unchanged (no copy or wrapper). Nothing is committed
// until the dispatch returns; any throw rolls back the decision row and every task together.
//
// Not imported by any runtime, route, tool or connector. No new grant, scope, credential or provider call; the
// internal gate methods are never exposed. Core needs only its existing EXECUTE on N3's decide function.
import { createMeetingDispatch } from "./office-room-meeting-dispatch.mjs";
import { readMeetingThread } from "./office-room-meeting-thread.mjs";
import { createSeatCredentialTaskGate } from "./office-room-seat-credential.mjs";
import { inRoomTransaction, TRIAGE_SIGNATURES } from "./office-room-task-request-triage.mjs";
import { TEST_SEAT_OFFICE, TEST_SEAT_ROOM } from "./office-account-test-seat-board.mjs";

const DECIDE = TRIAGE_SIGNATURES.decide.split("(")[0];
const OUTCOMES = Object.freeze(["decided", "replayed", "conflict", "not_found"]);
const meetingRecordCheck = (value, partition, id) => readMeetingThread(value, partition, id) === value;

function checkOptions({ pool, environment, officeId, roomId, now, gate }) {
  if (typeof pool?.connect !== "function" || environment !== "test" || typeof officeId !== "string" || !TEST_SEAT_OFFICE.test(officeId) ||
    typeof roomId !== "string" || !TEST_SEAT_ROOM.test(roomId) || typeof now !== "function" || typeof gate?.checkpoint?.read !== "function" ||
    typeof gate.limits?.maxTextLength !== "number") {
    throw new TypeError("A PostgreSQL pool, one real-seat Test room, its clock and the gate options are required");
  }
}

/**
 * The joined room transaction the dispatcher runs in: runInRoom(work), where work gets the dispatcher's tx. Exported
 * for the adapter below and its tests only; not a route, tool or runtime entry.
 */
export function pgMeetingDispatchRoom({ pool, environment, officeId, roomId, now, gate } = {}) {
  checkOptions({ pool, environment, officeId, roomId, now, gate });
  const scope = Object.freeze({ environment, officeId, roomId });
  return work => inRoomTransaction(pool, scope, async ({ query, openStore }) => {
    const seatGate = createSeatCredentialTaskGate({ openStore, ...scope, now, limits: gate.limits, requestsPerMinute: gate.requestsPerMinute,
      cursorTtlMs: gate.cursorTtlMs, checkpoint: gate.checkpoint, enabled: true, profile: "test-seat", meetingTasks: true,
      internalMeetingTaskCreate: true, internalMeetingAuthority: true, meetingOnlyCreation: true });
    const port = openStore({ ...scope, enabled: true, meetingTaskRecords: true, meetingRecordCheck });
    return port.transaction(roomTx => work({
      get: roomTx.get,
      inspect: bearer => seatGate.inspect(bearer),
      authority: bearer => seatGate.meetingAuthority(bearer),
      roomTx,
      createMeetingTask: (bearer, input, handle) => seatGate.createMeetingTask(bearer, input, handle),
      async decideRequest({ requestId, planHash, taskIds }) {
        const { rows } = await query(`SELECT ${DECIDE}($1, $2, $3, $4, 'accepted', $5, $6::text[], '') AS result`,
          [environment, officeId, roomId, requestId, planHash, `{${taskIds.join(",")}}`]);
        const outcome = rows.length === 1 ? JSON.parse(rows[0].result ?? "null") : null;
        if (!OUTCOMES.includes(outcome?.outcome)) throw Object.assign(new Error("E_UNEXPECTED_RESULT"), { code: "E_UNEXPECTED_RESULT" });
        return outcome;
      },
    }));
  });
}

/**
 * One real-seat Test room's dispatch on the core pool. `gate` holds the seat gate's own options (limits,
 * requestsPerMinute, cursorTtlMs, checkpoint). `faults.afterTask(ordinal)` is a test seam only.
 */
export function createPgMeetingDispatch({ pool, environment, officeId, roomId, now, gate, enabled = false, faults } = {}) {
  const runInRoom = pgMeetingDispatchRoom({ pool, environment, officeId, roomId, now, gate });
  return createMeetingDispatch({ runInRoom, environment, officeId, roomId, enabled, faults });
}
