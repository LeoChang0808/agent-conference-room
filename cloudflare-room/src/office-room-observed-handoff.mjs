// Default-off, local Test import boundary for a manual handoff that Dot or the
// operator observed in an agent's own app (for example Duet or Grok reporting in
// their desktop app). Imported by no Worker, route, runtime mode or MCP tool.
//
// `room` is a room task service or gate built with `observedHandoffs: true` and
// `enabled: true`; the caller is that room's host principal or server context.
// The stored event's actor is always that host. The lead who reported is payload
// data with fixed "operator_observed / agent_app / authenticated: false"
// provenance, so nothing here stands in for, grants or signs in as a real seat.
//
// Records go through the room's own transaction and lock; there is no second
// ledger. Neither write changes the task state or queues a recipient, so an
// observation never verifies, closes or notifies anything by itself.

const PROVENANCE = Object.freeze({ method: "operator_observed", channel: "agent_app", authenticated: false });
const WRITE = Object.freeze({ schema: "ai-office.write.v1", synthetic: true });
// Only a concurrent write moves the version; a replay is answered before it is compared.
const ATTEMPTS = 3;

export function createObservedHandoffImport({ room } = {}) {
  if (typeof room?.write !== "function" || typeof room?.readTask !== "function") {
    throw new TypeError("A room task service or gate with observed handoffs enabled is required");
  }
  async function atCurrentVersion(caller, taskId, build) {
    for (let attempt = 1; ; attempt++) {
      const { version } = await room.readTask(caller, { taskId });
      try {
        return await room.write(caller, build(version));
      } catch (error) {
        if (error?.code !== "E_VERSION_CONFLICT" || attempt >= ATTEMPTS) throw error;
      }
    }
  }

  return Object.freeze({
    /**
     * One observed report. `receiptId` (rcpt-…) is stable: the same receipt again
     * returns the stored result, a changed one is refused, and the ID cannot move
     * to another task or attempt. `observer` must be the caller ("dot" or "operator").
     */
    record(caller, { taskId, attempt, receiptId, observer, reportedBy, role, reportedStatus, reportedAt,
      artifactSha256, artifactDescription, summary, limitations = [] } = {}) {
      return atCurrentVersion(caller, taskId, expectedVersion => ({
        ...WRITE, taskId, attempt, eventId: receiptId, expectedVersion, type: "handoff.observed",
        payload: { schema: "ai-office.observed-handoff.v1", receiptId, provenance: { ...PROVENANCE, observer },
          reportedBy, role, reportedStatus, reportedAt, artifact: { sha256: artifactSha256, description: artifactDescription },
          summary, limitations },
      }));
    },
    /**
     * The host's own decision on one observation, from its own checks of every
     * acceptance criterion. It never changes the task state.
     */
    accept(caller, { taskId, attempt, receiptId, artifactSha256, decision, checks, note } = {}) {
      return atCurrentVersion(caller, taskId, expectedVersion => ({
        ...WRITE, taskId, attempt, eventId: "acc-" + receiptId, expectedVersion, type: "handoff.accepted",
        payload: { schema: "ai-office.observed-acceptance.v1", observation: { attempt, eventId: receiptId },
          artifactSha256, decision, checks, ...(note === undefined ? {} : { note }) },
      }));
    },
  });
}
