// N7-A4, default off: core's meeting sources for the edge link's meeting path (edge-link.mjs), only when
// AI_OFFICE_EDGE_LINK_MEETING is exactly "true" beside AI_OFFICE_MEETING. The same strict PostgreSQL meetings and the
// same room's real-seat gate inspection as A2's gateway path (meeting.mjs), built again for the edge link's own handler
// instance. Core's start has already required Dot's reviewed meeting function (A2's startCoreMeeting); this module runs
// no migration, grants nothing and opens nothing of its own.
import { createPgRoomMeetingThreads } from "../../cloudflare-room/src/office-room-meeting-thread-pg.mjs";
import { createPgRoomStoragePort } from "../../cloudflare-room/src/office-room-storage-pg.mjs";
import { createSeatCredentialTaskGate } from "../../cloudflare-room/src/office-room-seat-credential.mjs";
import { GATE_LIMITS } from "./layout.mjs";

/** { threads, inspect } for core's own room: Dot's strict meetings and the room's seat gate inspection. */
export function edgeLinkMeetingSource({ pool, room, checkpoint, now }) {
  if (typeof pool?.connect !== "function" || typeof checkpoint?.read !== "function" || typeof now !== "function") {
    throw new TypeError("Core's pool, checkpoint and clock are required");
  }
  const gate = { limits: GATE_LIMITS.limits, requestsPerMinute: GATE_LIMITS.requestsPerMinute, cursorTtlMs: GATE_LIMITS.cursorTtlMs, checkpoint };
  const threads = createPgRoomMeetingThreads({ pool, ...room, now, gate, enabled: true });
  const seats = createSeatCredentialTaskGate({ openStore: scope => createPgRoomStoragePort({ pool, ...scope }), ...room, now, enabled: true,
    profile: "test-seat", ...gate });
  return Object.freeze({ threads, inspect: bearer => seats.inspect(bearer) });
}
