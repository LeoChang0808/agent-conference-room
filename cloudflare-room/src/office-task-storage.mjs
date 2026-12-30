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
  }

  return Object.freeze({
    transaction(work) {
      // Let workerd serialize, retry or roll back the entire callback. Expose
      // only checked single-key access on its transaction handle.
      return storage.transaction(tx => work(Object.freeze({
        async get(key) {
          requireOfficeKey(key);
          return tx.get(key);
        },
        async put(key, value) {
          requireOfficeKey(key);
          return tx.put(key, value);
        },
      })));
    },
  });
}
