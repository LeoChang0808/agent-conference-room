// Synthetic S2 room partition contract. Default off, test only, imported by no
// Worker. The server picks the partition; callers name a record, never a key.
// Nothing here reads, migrates or falls back to office:v1 data.

const RECIPIENT = "(?:dot|grok|claude|operator)";
const ID = "[A-Za-z0-9][A-Za-z0-9._-]*";
const POSITION = "[1-9][0-9]*";
// The same record names as the S1 model writes below its own root.
const RECORD = new RegExp(`^(?:${[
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
].join("|")})$`);
const OFFICE_ID = /^office-syn-[A-Za-z0-9._-]+$/;
const ROOM_ID = /^room-syn-[A-Za-z0-9._-]+$/;
const MAX_ID_LENGTH = 128;
const MAX_KEY_BYTES = 2048;

// The type is checked first, so nothing is coerced into a matching string.
const matches = (pattern, value, limit) =>
  typeof value === "string" && value.length <= limit && pattern.test(value);

export function createOfficeRoomStorageFixture({ storage, environment, officeId, roomId, enabled = false } = {}) {
  if (
    typeof storage?.transaction !== "function" ||
    environment !== "test" ||
    !matches(OFFICE_ID, officeId, MAX_ID_LENGTH) ||
    !matches(ROOM_ID, roomId, MAX_ID_LENGTH)
  ) {
    throw new TypeError("A storage and an explicit synthetic test office and room are required");
  }
  // IDs cannot contain ":", so two partitions can never produce the same prefix.
  const prefix = `office:v2:test:${officeId}:${roomId}:`;

  return Object.freeze({
    async transaction(work) {
      if (enabled !== true) {
        throw Object.assign(new Error("E_FEATURE_DISABLED"), { code: "E_FEATURE_DISABLED", status: 403 });
      }
      return storage.transaction(async tx => {
        // Per attempt, because the backend may run the callback again.
        let open = true;
        let rejected = null;
        function keyFor(record) {
          if (!open) throw new TypeError("The transaction has ended");
          // All accepted characters are ASCII, so length is also the byte count.
          if (!matches(RECORD, record, MAX_KEY_BYTES - prefix.length)) {
            rejected ??= new TypeError("Invalid record name for the room partition");
            throw rejected;
          }
          if (rejected) throw rejected;
          return prefix + record;
        }
        try {
          const result = await work(Object.freeze({
            async get(record) {
              return tx.get(keyFor(record));
            },
            async put(record, value) {
              return tx.put(keyFor(record), value);
            },
          }));
          // Abort even if the callback caught the rejection and carried on.
          if (rejected) throw rejected;
          return result;
        } finally {
          open = false;
        }
      });
    },
  });
}
