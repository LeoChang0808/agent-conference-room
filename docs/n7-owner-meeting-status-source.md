# N7 owner meeting status: the status source (B3) — plan for review, not activated

Status: plan only, superseded in part by B5 (`docs/n7-owner-meeting-status-sql.md`): the function now checks the session and
owner itself, and the reader gets `{ tokenHash, requestId }`. Nothing here is migrated, granted, wired into the runtime or
turned on. The Account page and its
reader contract (B3) are in source and default off; with no source mounted they never show a meeting.

## What the owner page needs

For one request the signed-in owner made, the Account server's `GET /api/task-requests/<requestId>/meeting` asks the
mounted `meetingStatus.read({ requestId })` for one owner status (`office-meeting-status.mjs`):

```
{ requestId, agenda, phase, version, submitted, authorityStatus, decision }   or   null (no thread recorded)
```

The server asks only after the owner's own list (N1's reviewed `list_task_requests`, with its session, owner, office and
room checks) has shown that request, and passes the request ID alone: no cookie, session digest or bearer. Any other
answer from the source reads as unknown. `authorityStatus` is a label for display and never authorizes anything.

## Why no source is turned on in B3

Every path found needs a new SQL grant or a new internal credential, which B3 may not add:

1. **Account reads the thread itself.** `seat_account` sees `room_records` only through row-level security, limited
   to `task:`, `event:` and `seat-generation` records (package F). Meeting records are out of its reach by design, and
   Dot's storage note says Account should not get raw meeting records. A narrow reviewed function would work (below),
   but its `EXECUTE` grant to `seat_account` is a new grant.
2. **Core answers for the owner.** The Account service has no link to core today (it talks only to PostgreSQL as
   `seat_account`). A new private link would need its own key, and core's live authority check
   (`meetingAuthority(bearer)`) needs an acting seat's bearer; an owner read must never act as a seat. A bearer-free
   authority snapshot would be a change to the P1 gate, which is Dot's.

So B3 stops at this plan.

## Proposed source (option 1), for review

A reviewed SECURITY DEFINER function, owned by the operator (the migrating role), `search_path` pinned to
`pg_catalog, pg_temp`, `EXECUTE` revoked from PUBLIC, migrated only by an explicit operator step, in the same style as
N1's and N3's functions:

```sql
account_synthetic.read_owner_meeting_status(p_environment text, p_account_office_id text,
  p_office_id text, p_room_id text, p_request_id text) RETURNS text
```

Body, in outline:

1. Refuse (NULL) unless `p_environment = 'test'`, the office and room match the real-seat patterns and
   `p_request_id` is a UUID.
2. Require the binding: a row in `account_task_requests` for this request, this Account office, this real-seat office
   and room, joined to `account_test_seat_rooms` for the same pair (the same join as `meeting_request_is_pending`).
   The owner's session was already checked by `list_task_requests` in the same server call; the function needs no
   session digest.
3. Read the one record `office_synthetic.room_records` where `record = 'meeting-thread:' || p_request_id` in that
   room. None: return `'null'`.
4. Return only this object, built in SQL from the stored JSON:
   `{ schema, agenda, phase, version, submitted, decision }`, where `submitted` is the list of seat keys under
   `contributions -> <phase>` when the phase is a round and `[]` otherwise. Never the contributions' content, the log,
   the `authority` pin (generation, epochs), the scope columns or any other record.

Then, in the Account service only:

- `db-roles.mjs`: `ACCOUNT_FUNCTIONS` gets the function's signature, so `account roles` grants `seat_account`
  `EXECUTE` on it and its effective-privilege check covers it. Row-level security on `room_records` stays as it is.
- A reader `createPgOwnerMeetingStatusSource({ pool, environment, accountOfficeId, officeId, roomId, enabled })`:
  `read({ requestId })` calls the function in a READ ONLY transaction and converts the row with
  `ownerStatusFromStoredProjection(row, requestId)` (in B3's source already): a v1 thread reads as `unbound`, a v2
  thread as `unconfirmed`. Anything malformed is `{ available: false }`.
- `ops/seat-test-runtime/account.mjs`: mounted only when a new flag is exactly `"true"` and the function is in its
  reviewed shape, beside `AI_OFFICE_TASK_TRIAGE`.

### Authority shown by this source

`unbound` for a v1 thread (it has no pin, and the core reads it the same way), and `unconfirmed` for every v2 thread.
This source never says `current` or `stale`: those need the core's live all-seat check in the room transaction.
The page still shows the recorded phase and the historical decision, with that label.

## Tests to add with the migration

On a throwaway PostgreSQL, as `seat_account` after the grant: the owner's own request returns its status; another
owner's request, another office or room, an unbound room, a bad UUID and a request with no thread return nothing
useful; the output never holds contribution text, the log, `generation`, `epochs`, a digest or a grant reference;
`seat_account` still cannot select meeting records directly; the function's shape check fails closed on any change,
as N1's and N3's do.

## The owner board's meeting-linked tasks (in B3's source, default off)

`createPgTestSeatBoardReader({ ..., meetingTasks: true })` lets the owner board's allowlist projection open N7-WORK's
`ai-office.task.v2` records through the room codec's opt-in
(`openSyntheticTaskRecord(stored, { ...scope, meetingTaskRecords: true }, record)`) and show the link: the v1 fields minus
`supersedes`, plus `meeting` and `verificationEventId`, and the linked `task.created` payload with its `meeting`. Grant
references, envelopes and schema markers are dropped as before. This needs **no SQL grant**: these are `task:` and
`event:` records, which the owner board's statement and `seat_account`'s row-level security already select. Without the
option, a v2 record still makes the board unavailable, exactly as before. Turning it on in the runtime
(`ops/seat-test-runtime/account.mjs`) is left for review with the rest.

## Packaging (for Dot's packaging worker; B3 does not edit the Dockerfile)

The seat-test runtime image's file list (`ops/seat-test-runtime/Dockerfile` COPY lines and `Dockerfile.dockerignore`) must
add `cloudflare-room/src/office-meeting-status.mjs` (imported by `portable-account-server.mjs` since B2) and
`cloudflare-room/src/office-meeting-view.mjs` (served by it as a page script since B3). `runtime.test.mjs`'s import-graph
check also lists `cloudflare-room/src/office-room-meeting-thread.mjs`, imported by `office-room-seat-credential.mjs` since
N7-WORK; it is already missing at 80035a1.

## Not in this plan

Live `current` / `stale` for the owner, the owner transcript (N7 open question 5), any write, and any change to A2's
gateway or edge wiring, Dot's task model or P1 gate, or C2's N3 writes.
