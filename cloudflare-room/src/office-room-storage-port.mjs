// Portable core of the v2 room-scoped storage port: the synthetic test scope,
// record names, the grant and task envelope, and transaction / get / put.
// Plain JavaScript with no imports, so any backend adapter can sit under it.
// It is not a business entry point: it authorises no caller.
//
// The server picks the partition; callers name a record, never a key. Nothing
// here reads, migrates or falls back to office:v1 data.
//
// Grant and task records are stored inside an envelope stamped with the server's
// partition and record name. A missing record is legitimate; a damaged or foreign
// one aborts the transaction and is never overwritten.

const RECIPIENT = "(?:dot|grok|claude|operator)";
const ID = "[A-Za-z0-9][A-Za-z0-9._-]*";
const POSITION = "[1-9][0-9]*";
// The same record names as the S1 model writes below its own root.
const RECORD = new RegExp(`^(?:${[
  "seq",
  "meeting-state",
  "meeting-thread-index",
  "meeting-thread:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}",
  "grant:grant-syn-[A-Za-z0-9._-]+",
  "grant:grant-seat-[A-Za-z0-9][A-Za-z0-9._-]*",
  `task:${ID}`,
  `event:${POSITION}`,
  `idem:${ID}:${POSITION}:${ID}`,
  `inbox:${RECIPIENT}(?::${POSITION})?`,
  `outbox:${POSITION}:${RECIPIENT}`,
  "cursor:(?:ack|page)_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}",
  "audit-seq",
  `audit:${POSITION}`,
  "audit-count:(?:unauthenticated|overflow)",
  // Outbox dispatch and receiving side; office-room-outbox.mjs checks their values.
  `dispatch-cursor:${RECIPIENT}`,
  `dispatch:${POSITION}:${RECIPIENT}`,
  `receipt:${POSITION}:${RECIPIENT}`,
  `start:${ID}:${POSITION}:${ID}`,
  // Poll recovery and the simulated execution gate, for Dot only.
  "(?:recovery|execution)-cursor:dot",
  `ready:${ID}:${POSITION}:${ID}`,
  // Synthetic seat credentials and their per-seat rate window; office-room-seat-credential.mjs checks their values.
  "seat-credential:[0-9a-f]{64}",
  "seat-credential-active:(?:dot|grok|claude)",
  "seat-credential-index",
  "seat-rate:(?:dot|grok|claude)",
  `seat-cursor:(?:dot|grok|claude):(?:ack|page):${POSITION}`,
  // Real-seat Test only: the credential generation that the external checkpoint must match.
  "seat-generation",
  // Opt-in observed handoff receipts; office-task-model.mjs writes and checks them.
  `observed-receipt:rcpt-${ID}`,
].join("|")})$`);
const OFFICE_ID = /^office-syn-[A-Za-z0-9._-]+$/;
const ROOM_ID = /^room-syn-[A-Za-z0-9._-]+$/;
// The real-seat Test class. A partition is wholly one class, and each class holds only its own grants.
const TEST_OFFICE_ID = /^office-test-[A-Za-z0-9][A-Za-z0-9._-]*$/;
const TEST_ROOM_ID = /^room-test-[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_ID_LENGTH = 128;
const MAX_KEY_BYTES = 2048;

// The type is checked first, so nothing is coerced into a matching string.
const matches = (pattern, value, limit) =>
  typeof value === "string" && value.length <= limit && pattern.test(value);

const ENVELOPE = "ai-office.room-record.v2";
const TASK_STATES = new Set([
  "assigned", "acknowledged", "in_progress", "blocked", "reported",
  "verified", "needs_work", "closed", "cancelled",
]);
const WHOLE_ID = new RegExp(`^${ID}$`);
const isId = value => typeof value === "string" && WHOLE_ID.test(value);
const isText = value => typeof value === "string" && value.trim().length > 0;
const isPositiveInteger = value => Number.isSafeInteger(value) && value > 0;
const hasShape = (value, required, optional = []) =>
  value !== null && typeof value === "object" && !Array.isArray(value) &&
  required.every(key => Object.hasOwn(value, key)) &&
  Object.keys(value).every(key => required.includes(key) || optional.includes(key));
// Array.from turns holes into undefined, so a sparse list cannot skip the check.
const isList = (value, idKey, textKeys) =>
  Array.isArray(value) &&
  Array.from(value).every(item =>
    hasShape(item, [idKey, ...textKeys]) && isId(item[idKey]) && textKeys.every(key => isText(item[key]))) &&
  new Set(value.map(item => item[idKey])).size === value.length;

function validGrant(value) {
  return hasShape(value, ["kind", "seat", "expiresAt", "revoked"]) &&
    typeof value.revoked === "boolean" &&
    Number.isFinite(value.expiresAt) &&
    (value.kind === "operator" && value.seat === null ||
      value.kind === "agent" && ["dot", "grok", "claude"].includes(value.seat));
}

function validTask(value, taskId, allowMeeting = false) {
  const linked = value?.schema === "ai-office.task.v2";
  const fields = [
    "schema", "synthetic", "taskId", "attempt", "title", "assignee", "acceptance",
    "dependsOn", "reportEventId", "version", "lastEventAt", "state",
  ];
  if (linked) fields.push("meeting", "verificationEventId");
  const common = hasShape(value, fields, linked ? [] : ["supersedes"]) &&
    (value.schema === "ai-office.task.v1" || linked && allowMeeting) && value.synthetic === true &&
    value.taskId === taskId &&
    (linked ? ["dot", "grok", "claude"] : ["grok", "claude"]).includes(value.assignee) &&
    TASK_STATES.has(value.state) && isPositiveInteger(value.version) && isPositiveInteger(value.attempt) &&
    value.attempt <= value.version &&
    typeof value.lastEventAt === "string" && Number.isFinite(Date.parse(value.lastEventAt)) &&
    (value.reportEventId === null || isId(value.reportEventId)) &&
    (!Object.hasOwn(value, "supersedes") || isId(value.supersedes)) &&
    isText(value.title) && isList(value.acceptance, "id", ["check", "evidence"]) && value.acceptance.length > 0 &&
    isList(value.dependsOn, "taskId", ["needs"]);
  if (!common || !linked) return common;
  const link = value.meeting;
  if (!hasShape(link, ["requestId", "workstreamId", "ordinal", "decisionVersion", "verifier"], ["delegate"]) ||
    typeof link.requestId !== "string" || !MEETING_UUID.test(link.requestId) ||
    !isId(link.workstreamId) || !isPositiveInteger(link.decisionVersion) ||
    !isPositiveInteger(link.ordinal) || link.ordinal > 3 ||
    taskId !== "tr-" + link.requestId + "-" + link.ordinal ||
    !["dot", "claude", "grok"].includes(link.verifier) || link.verifier === value.assignee ||
    (Object.hasOwn(link, "delegate") && !(value.assignee === "dot" && link.delegate === "codex")) ||
    value.dependsOn.length !== 0 || !(value.verificationEventId === null || isId(value.verificationEventId))) return false;
  if (value.verificationEventId !== null && value.reportEventId === null) return false;
  if (["assigned", "acknowledged", "in_progress", "blocked", "needs_work"].includes(value.state)) {
    return value.reportEventId === null && value.verificationEventId === null;
  }
  if (value.state === "reported") return value.reportEventId !== null && value.verificationEventId === null;
  if (value.state === "verified" || value.state === "closed") return value.reportEventId !== null && value.verificationEventId !== null;
  return value.state === "cancelled";
}

/** The value check for a record name, or null for records that are stored as given. */
const MEETING_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
function checkFor(record, partition, meetingRecordCheck, meetingTaskRecords = false) {
  if (record === "meeting-thread-index") return value => Array.isArray(value) && value.length <= 20 &&
    Array.from(value).every(id => typeof id === "string" && MEETING_UUID.test(id)) && new Set(value).size === value.length;
  if (record.startsWith("meeting-thread:")) return value => {
    try { return meetingRecordCheck(value, partition, record.slice("meeting-thread:".length)) === true; } catch { return false; }
  };
  if (record === "meeting-state") return value => hasShape(value, ["state"]) &&
    value.state !== null && typeof value.state === "object" && !Array.isArray(value.state);
  if (record.startsWith("grant:")) return validGrant;
  if (record.startsWith("task:")) return value => validTask(value, record.slice("task:".length), meetingTaskRecords === true &&
    typeof partition?.officeId === "string" && partition.officeId.startsWith("office-test-") &&
    typeof partition?.roomId === "string" && partition.roomId.startsWith("room-test-"));
  return null;
}

function openRecord(stored, partition, record, check) {
  const ours = hasShape(stored, [...Object.keys(partition), "record", "value"]) && stored.record === record &&
    Object.entries(partition).every(([key, expected]) => stored[key] === expected);
  return ours && check(stored.value) ? stored.value : undefined;
}

/** Validate a meeting envelope obtained by an independent read-only query. */
export function openSyntheticMeetingRecord(stored, { officeId, roomId }) {
  return openRecord(stored, { schema: ENVELOPE, environment: "test", officeId, roomId },
    "meeting-state", checkFor("meeting-state"));
}

/**
 * Validate a task envelope obtained by the owner's independent read-only query.
 * Only task records can be opened this way. (Event records are stored as given,
 * keyed by the same room columns; office-account-task-board.mjs checks them.)
 */
export function openSyntheticTaskRecord(stored, { officeId, roomId, meetingTaskRecords = false }, record) {
  if (!matches(RECORD, record, MAX_KEY_BYTES) || !record.startsWith("task:")) return undefined;
  const partition = { schema: ENVELOPE, environment: "test", officeId, roomId };
  return openRecord(stored, partition, record, checkFor(record, partition, undefined, meetingTaskRecords));
}

// Private provenance for live transaction handles only. No token or authority
// counter is returned, and no caller can manufacture a registered wrapper.
// This does not prove the orchestrator has also locked its Account request;
// that remains the existing N3 joined-transaction contract.
const liveRoomTransactions = new WeakMap();
export function isLiveMeetingRoomTransaction(handle, scope) {
  if (!handle || typeof handle !== "object") return false;
  const state = liveRoomTransactions.get(handle);
  return !!state && state.meetingTaskRecords === true && state.meetingCodec === true &&
    state.environment === scope?.environment && state.officeId === scope?.officeId && state.roomId === scope?.roomId;
}

/**
 * `storage.transaction(work)` is the backend adapter. See ROOM-STORAGE-PORT.md
 * for what it must guarantee.
 */
export function createRoomStoragePort({ storage, environment, officeId, roomId, enabled = false, meetingRecordCheck, meetingTaskRecords = false } = {}) {
  if (
    typeof storage?.transaction !== "function" ||
    environment !== "test" ||
    !(matches(OFFICE_ID, officeId, MAX_ID_LENGTH) && matches(ROOM_ID, roomId, MAX_ID_LENGTH) ||
      matches(TEST_OFFICE_ID, officeId, MAX_ID_LENGTH) && matches(TEST_ROOM_ID, roomId, MAX_ID_LENGTH))
  ) {
    throw new TypeError("A storage and an explicit synthetic test office and room are required");
  }
  if (typeof meetingTaskRecords !== "boolean" || meetingTaskRecords && !officeId.startsWith("office-test-"))
    throw new TypeError("Meeting task records need the explicit real-seat Test partition");
  // IDs cannot contain ":", so two partitions can never produce the same prefix.
  const prefix = `office:v2:test:${officeId}:${roomId}:`;
  const grantPrefix = officeId.startsWith("office-test-") ? "grant:grant-seat-" : "grant:grant-syn-";
  const partition = { schema: ENVELOPE, environment: "test", officeId, roomId };
  function open(stored, record, check) {
    return openRecord(stored, partition, record, check);
  }

  return Object.freeze({
    async transaction(work) {
      if (enabled !== true) {
        throw Object.assign(new Error("E_FEATURE_DISABLED"), { code: "E_FEATURE_DISABLED", status: 403 });
      }
      return storage.transaction(async tx => {
        // Per attempt, because the backend may run the callback again.
        let ended = false;
        let rejected = null;
        const pending = [];
        const reject = message => {
          rejected ??= new TypeError(message);
          throw rejected;
        };
        function keyFor(record) {
          // All accepted characters are ASCII, so length is also the byte count.
          if (!matches(RECORD, record, MAX_KEY_BYTES - prefix.length) ||
            record.startsWith("grant:") && !record.startsWith(grantPrefix) ||
            record.startsWith("meeting-thread") && (!officeId.startsWith("office-test-") || typeof meetingRecordCheck !== "function")) {
            reject("Invalid record name for the room partition");
          }
          return prefix + record;
        }
        // Any failed operation poisons the attempt, whether or not the caller awaits it.
        function run(operation) {
          if (ended) return Promise.reject(new TypeError("The transaction has ended"));
          const result = (async () => {
            if (rejected) throw rejected;
            return operation();
          })().catch(error => {
            rejected ??= error;
            throw error;
          });
          result.catch(() => {});
          pending.push(result);
          return result;
        }
        async function read(key, record, check) {
          const stored = await tx.get(key);
          if (stored === undefined) return undefined;
          return open(stored, record, check) ?? reject("Invalid persisted room record");
        }
        const handle = Object.freeze({
          get: record => run(async () => {
            const key = keyFor(record);
            const check = checkFor(record, partition, meetingRecordCheck, meetingTaskRecords);
            return check ? read(key, record, check) : tx.get(key);
          }),
          put: (record, value) => run(async () => {
            const key = keyFor(record);
            // Copied before the first await, so later changes by the caller do not apply.
            const copy = structuredClone(value);
            // get() returns undefined for a missing record, so it cannot be stored.
            if (copy === undefined) reject("Invalid room record value");
            const check = checkFor(record, partition, meetingRecordCheck, meetingTaskRecords);
            if (!check) return tx.put(key, copy);
            if (!check(copy)) reject("Invalid room record value");
            // A damaged record stays as evidence instead of being replaced.
            const prior = await read(key, record, check);
            // A v2 link and its assignment/acceptance are immutable, even if a
            // future internal caller bypasses the task transitions accidentally.
            if (prior && record.startsWith("task:") && [prior.schema, copy.schema].includes("ai-office.task.v2")) {
              const fixed = task => JSON.stringify([task.schema, task.taskId, task.title, task.assignee, task.acceptance, task.dependsOn, task.meeting]);
              if (fixed(prior) !== fixed(copy)) reject("Invalid persisted meeting task replacement");
            }
            if (rejected) throw rejected;
            return tx.put(key, { ...partition, record, value: copy });
          }),
        });
        liveRoomTransactions.set(handle, { environment, officeId, roomId, meetingTaskRecords,
          meetingCodec: typeof meetingRecordCheck === "function" });
        let result;
        try {
          result = await work(handle);
        } finally {
          liveRoomTransactions.delete(handle);
          ended = true;
          await Promise.allSettled(pending);
        }
        // Abort even if the callback caught the rejection and carried on.
        if (rejected) throw rejected;
        return result;
      });
    },
  });
}
