// Local S2 prototype. Bind one adapter to one office partition on a single
// Durable Object. No Worker entry point uses it.
const ID = "[A-Za-z0-9][A-Za-z0-9._-]*";
const POSITION = "[1-9][0-9]*";
const RECIPIENT = "(?:dot|grok|claude|operator)";
const OFFICE_ID = new RegExp(`^${ID}$`);
const RECORD_KEYS = [
  "seq",
  "grant:grant-syn-[A-Za-z0-9._-]+",
  `task:${ID}`,
  `event:${POSITION}`,
  `idem:${ID}:${POSITION}:${ID}`,
  `inbox:${RECIPIENT}(?::${POSITION})?`,
  `outbox:${POSITION}:${RECIPIENT}`,
  "cursor:(?:ack|page)_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}",
  "audit-seq",
  `audit:${POSITION}`,
  "audit-count:(?:unauthenticated|overflow)",
];
const RECORD_KEY = new RegExp(`^(?:${RECORD_KEYS.join("|")})$`);
const MAX_KEY_BYTES = 2048;
const TASK_STATES = new Set([
  "assigned", "acknowledged", "in_progress", "blocked", "reported",
  "verified", "needs_work", "closed", "cancelled",
]);
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isId = value => typeof value === "string" && OFFICE_ID.test(value);
const isText = value => typeof value === "string" && value.trim().length > 0;
const isPositiveInteger = value => Number.isSafeInteger(value) && value > 0;

function validGrant(value) {
  return isObject(value) &&
    typeof value.revoked === "boolean" &&
    Number.isFinite(value.expiresAt) &&
    (value.kind === "operator" && value.seat === null ||
      value.kind === "agent" && ["dot", "grok", "claude"].includes(value.seat));
}

function validTask(record, value) {
  return isObject(value) &&
    value.schema === "ai-office.task.v1" && value.synthetic === true &&
    value.taskId === record.slice("task:".length) &&
    ["grok", "claude"].includes(value.assignee) &&
    TASK_STATES.has(value.state) &&
    isPositiveInteger(value.version) && isPositiveInteger(value.attempt) &&
    value.attempt <= value.version &&
    typeof value.lastEventAt === "string" && Number.isFinite(Date.parse(value.lastEventAt)) &&
    (value.reportEventId === null || isId(value.reportEventId)) &&
    (value.supersedes === undefined || isId(value.supersedes)) &&
    isText(value.title) &&
    Array.isArray(value.acceptance) && value.acceptance.length > 0 &&
    value.acceptance.every(item => isObject(item) && isId(item.id) && isText(item.check) && isText(item.evidence)) &&
    Array.isArray(value.dependsOn) &&
    value.dependsOn.every(item => isObject(item) && isId(item.taskId) && isText(item.needs));
}

/** Adapt DurableObjectStorage.transaction to the S1 model's transaction contract. */
export function createOfficeTaskStorage({ storage, environment, officeId } = {}) {
  if (
    typeof storage?.transaction !== "function" ||
    !["test", "production"].includes(environment) ||
    typeof officeId !== "string" ||
    !OFFICE_ID.test(officeId)
  ) {
    throw new TypeError("An explicit Durable Object storage, environment and office ID are required");
  }

  const prefix = `office:v1:${environment}:${officeId}:`;
  function requireOfficeKey(key) {
    const isScoped = typeof key === "string" && key.length <= MAX_KEY_BYTES && key.startsWith(prefix);
    const record = isScoped ? key.slice(prefix.length) : "";
    // All accepted characters are ASCII, so the length above is also the byte count.
    if (!isScoped || !RECORD_KEY.test(record)) {
      throw new TypeError("Invalid key for the office storage partition");
    }
    return record;
  }

  return Object.freeze({
    transaction(work) {
      // Let workerd serialize, retry or roll back the entire callback. Expose
      // only checked single-key access on its transaction handle.
      return storage.transaction(tx => work(Object.freeze({
        async get(key) {
          const record = requireOfficeKey(key);
          const value = await tx.get(key);
          // An absent key is legitimate. A malformed record must abort this
          // transaction before S1 can use it for authorization or state changes.
          if (value !== undefined && (
            record.startsWith("grant:") && !validGrant(value) ||
            record.startsWith("task:") && !validTask(record, value)
          )) {
            throw new TypeError("Invalid persisted office record");
          }
          return value;
        },
        async put(key, value) {
          requireOfficeKey(key);
          return tx.put(key, value);
        },
      })));
    },
  });
}
