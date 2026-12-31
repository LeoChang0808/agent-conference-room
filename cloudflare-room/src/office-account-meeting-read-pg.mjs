// One authoritative snapshot across the synthetic Account and meeting schemas.
// The caller supplies only a session digest. The fixed scope never grants an
// operator context, and this adapter exposes no raw records or identities.
import { catalogEntry, ROOM_ID, validRoom } from "./core.mjs";
import { createPgAccountMeetingReadSource } from "./office-account-read-pg.mjs";
import { liveSession, monotonicClock, sound } from "./office-account-read.mjs";
import { withinDeadline } from "./office-account-refresh.mjs";
import { readMeetingState } from "./office-room-meeting-service.mjs";
import { openSyntheticMeetingRecord } from "./office-room-storage-port.mjs";
import { meetingSnapshot } from "./portable-office-preview.mjs";
import { projectTaskBoard, TASK_BOARD_LIMITS } from "./office-account-task-board.mjs";

const UNKNOWN = Object.freeze({ available: false });
// A damaged task or event record makes only the board unknown, never the meeting
// read, and never a partial board.
function boardOf(snapshot, scope) {
  try {
    return { available: true, ...projectTaskBoard({ taskRows: snapshot.taskRecords, eventRows: snapshot.eventRecords, scope }) };
  } catch {
    return { available: false };
  }
}
const fixed = (value, pattern) => typeof value === "string" && value.length <= 128 && pattern.test(value);

export function createPgAccountOfficeSnapshot({ pool, environment, officeId, roomId, meetingId,
  now, timeoutMs = 3000, enabled = false, taskBoard = false } = {}) {
  if (environment !== "test" || !fixed(officeId, /^office-syn-[A-Za-z0-9._-]+$/) ||
      !fixed(roomId, /^room-syn-[A-Za-z0-9._-]+$/) || meetingId === ROOM_ID || !validRoom(meetingId) ||
      typeof now !== "function" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000) {
    throw new TypeError("A fixed synthetic meeting scope and clock are required");
  }
  // The synthetic task board is off unless this explicit Test option is true.
  const board = taskBoard === true;
  const source = createPgAccountMeetingReadSource({ pool, ...(board ? { board: TASK_BOARD_LIMITS } : {}) });
  const clock = monotonicClock(now);
  const scope = Object.freeze({ environment, officeId, roomId });

  return Object.freeze({
    scope,
    async read(tokenHash) {
      if (enabled !== true || typeof tokenHash !== "string" || !/^[0-9a-f]{64}$/.test(tokenHash)) return UNKNOWN;
      try {
        return await withinDeadline(timeoutMs, async signal => {
          const at = clock();
          const snapshot = sound(await source.read({ ...scope, tokenHash, at, signal }));
          const checkedAt = clock();
          if (signal.aborted || !liveSession(snapshot, checkedAt) || snapshot.membership?.role !== "owner" ||
              snapshot.membership.revokedAt !== null || snapshot.mappedRoomId !== roomId ||
              snapshot.room?.synthetic !== 1 || typeof snapshot.meetingRecord !== "string") return UNKNOWN;

          const envelope = JSON.parse(snapshot.meetingRecord);
          const state = readMeetingState(openSyntheticMeetingRecord(envelope, scope));
          const meeting = meetingSnapshot({ ...catalogEntry(state), grants: state.grants }, meetingId, checkedAt);
          return { available: true, meeting, task: null, quota: [],
            ...(board ? { board: boardOf(snapshot, scope) } : {}) };
        });
      } catch {
        return UNKNOWN;
      }
    },
  });
}
