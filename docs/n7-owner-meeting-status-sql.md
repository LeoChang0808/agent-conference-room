# N7 owner meeting status: the SQL source (B5, option A) — source only, not activated

Status: B5 implementation with fixture evidence; N7 operator wiring landed in `d9aa839`. Source wiring is not proof
of a running grant, migration or mounted route. The actual `EXECUTE` grant, operator migration and default-off runtime
switch remain separate operations for an approved Test deployment.

## What is in source

`cloudflare-room/src/office-account-meeting-status-pg.mjs`:

- `account_synthetic.read_owner_meeting_status(p_environment, p_account_office_id, p_office_id, p_room_id, p_token_hash,
  p_request_id) RETURNS text`: SECURITY DEFINER, VOLATILE, plpgsql, `search_path = pg_catalog, pg_temp`, owned by the
  task-request table's owner, `EXECUTE` revoked from PUBLIC and granted to nobody by its migration.
- `migrateOwnerMeetingStatus({ pool })` (operator only, explicit, idempotent, refuses an unexpected shape),
  `checkOwnerMeetingStatusFunction({ pool })` and `ownerMeetingStatusFunctionState(client)` (the exact-shape check).
- `createPgOwnerMeetingStatusSource(...)`: B3's reader, `read({ tokenHash, requestId })`, on the Account service's own
  `seat_account` pool.
- `OWNER_MEETING_STATUS_ROLE_ENTRY`: the exact reviewed entry in `ACCOUNT_FUNCTIONS` since `d9aa839` in
  `ops/seat-test-runtime/db-roles.mjs`. It is Account-only, not in `CORE_FUNCTIONS`. An absent function is skipped;
  a present but unexpected function or unavailable check fails closed. Listing does not itself grant privileges.

`portable-account-server.mjs`: B3's route now passes the reader `{ tokenHash, requestId }`, after the owner's own list
has shown the request. The digest goes only to this service's own database; the reader must be that, never another
service.

## What the function checks, in one statement

One `SELECT ... INTO`, so one snapshot, with every condition together:

1. Arguments: environment `test`, real-seat office and room patterns, a 64-hex session digest, a lower-case UUID.
2. Session and owner: a live, unrevoked session (absolute and idle expiry against the database clock), an unrevoked
   account, an unrevoked `owner` membership of exactly this Account office, and that office's binding row to exactly this
   real-seat office and room (the same checks as N1's list and N3's owner read).
3. Request: the request row is this account's, in this Account office, office and room.
4. Only then, by exact key in that room: `meeting-thread:<requestId>` and `seat-generation`.

Any refusal is NULL (one answer for who, where and which). A missing thread is `{"found": false}`.

## What leaves the function

One row, built field by field: `found, schema, agenda, phase, version, submitted, decision, generationAdvanced`.

- `submitted`: seat names of the current round only, in seat order; a round with any other key is refused.
- `decision` (B5.1): checked in SQL at every level, with exact keys, types and bounds (summary 1 to 4000, titles 1 to 200,
  criteria and evidence text 1 to 400, unresolved items 1 to 500, no control characters but tab and line feed; 3 to 9
  evidence entries covering all three seats; 1 to 6 workstreams with unique IDs, a verifier other than the owner, Codex
  only under Dot and at least one lead-owned; 1 to 8 criteria with unique IDs; exactly three unresolved entries in seat
  order with 0 to 8 items), then rebuilt field by field. B6.1 adds consistency of the allowed fields themselves: a decision is stored exactly
  when the phase is `decided`; an active phase's round holds fewer than three contributions; the version (and Dot's
  `decidedAt`) is a positive integer of at most 9007199254740991. Anything inconsistent returns the same NULL. A malformed decision refuses the whole answer, so no extra or
  secret field can leave the function, even to a direct `seat_account` call.
- `generationAdvanced`: for v2, the room's seat generation (numeric, in P1's own record for this room) is above the
  thread's pin. Only the boolean leaves, never either number.
- Never: contributions' text, the log, the `authority` pin, epochs, scope columns, credentials, grants, digests.
- A record in another room's envelope, for another request, of an unknown schema, with a non-numeric pin, a v1 record
  carrying a pin, or a decision with other keys is refused.

The reader maps it: v1 `unbound`; v2 `stale` when the generation moved (P1 only raises it, so the pin can never match
again); otherwise `unconfirmed`. Never `current`: that needs the core's live all-seat check.

## Fixture evidence (`test/office-account-meeting-status-pg.integration.mjs`, throwaway PG cluster)

- Migration needs N1's table; then creates the exact function, `EXECUTE` only for its owner; changing PUBLIC `EXECUTE`,
  SECURITY DEFINER, `search_path` or volatility reads as unexpected and the migration refuses it.
- B5.1, the exact ACL: only two ACLs read as current, owner only (as migrated) and owner plus `seat_account` `EXECUTE`
  granted by the owner without a grant option (after the approved step). Another role, a grant option for anyone, another
  owner, and default privileges for functions in the schema or database-wide all read as unexpected.
- B5.1, called directly as `seat_account` before any JavaScript: 36 corrupted records (extra keys such as a grant
  reference at every nesting level, wrong types, oversized text and lists, control characters, duplicate IDs, self
  verification, wrong delegates, wrong seat order, a non-integer time) each return NULL; a good record's rebuilt decision
  equals the stored one key for key.
- The real role migration (`migrateRole`) in that cluster: with the reviewed entry explicitly excluded from its fixture
  list, `seat_account` gets `42501`; using today's unmodified default `ACCOUNT_FUNCTIONS` accepts exactly one new
  `EXECUTE`, and the entry's `check` reads the function as current.
- As `seat_account`, with a real N7 meeting through the strict PG adapter and real P1 seats: the owner's own request
  shows its phase, submitted seats and later the decision (`unconfirmed`); a P1 reissue makes it `stale`; a v1 record is
  `unbound`; no thread is `null`.
- Refused: another owner in the same office, an owner of another office, a viewer, a revoked session, an idle-expired
  session, an unknown session, another office or room, a foreign request, and malformed input (each caller's own
  request has a thread, so only the check under test refuses it).
- `seat_account` still selects no `meeting-thread:` or `seat-credential:` record directly and writes nothing.
- Damaged or foreign records are refused, never partly shown.
- The owner-role, session, request-ownership, envelope, round, pin, decision-key and generation checks were each removed in turn (11 mutations); every removal failed the suite.

## Activation boundaries (source wiring, not a live operation)

1. Operator: after prerequisite migrations, run the explicit `account meeting-status migrate` command for the approved
   Test project. This creates the reviewed function without granting it.
2. Separately run `account roles` and verify the effective-privilege report; the exact entry is already in the reviewed
   Account allowlist. A mismatching function shape or ACL refuses the operation.
3. Use the explicit meeting-status compose override, which requires the exact flag and `AI_OFFICE_TASK_TRIAGE`, then
   verify the service's read-only boot checks. The account runtime cannot migrate or grant the function itself.

Without the runtime switch, the owner route remains absent. Even with it enabled, authority stays `unbound`, `stale` or
`unconfirmed`; the owner reader cannot claim live `current` authority.
