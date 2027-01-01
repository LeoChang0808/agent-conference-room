# N7 task B6: owner meeting status in the Account service (runtime plan, source only, not activated)

Status: source/runtime wiring and fixture evidence, including the explicit operator wiring added in `d9aa839`. This
document does not establish any current live migration, grant or route activation. It builds on B5 (`n7-owner-meeting-status-sql.md`) and its B5.1 security fix.

## What the wiring does

- `ops/seat-test-runtime/account.mjs` reads `AI_OFFICE_ACCOUNT_MEETING_STATUS`. Only the exact string `"true"` turns the
  owner meeting status on; anything else (unset, `"TRUE"`, `"1"`, `"yes"`, empty) leaves it off, with no route.
- Only `compose.account-meeting-status.json` sets it. The base `compose.json` doesn't name it, so the service is off unless
  an operator adds that override on purpose.
- With it on, the service refuses to start (`E_MEETING_STATUS_UNAVAILABLE`) unless all of these hold, checked on its own
  `seat_account` pool before it listens:
  0. (B6.1) The connection is exactly `seat_account` (session and current user), and the role still meets the invariant
     the role migration keeps (`checkSessionRole` in `db-roles.mjs`, the same `safeRole` check `migrateRole` uses): no
     role membership in either direction in any mode (INHERIT, SET or admin option), so none indirect; NOINHERIT; no
     superuser, create-role, create-database, replication or RLS-bypass attribute; its exact connection limit. It only
     reads the catalog, so drift after the migration (for example a child role given `seat_account`) refuses to start.
  1. Dot's decisions are on (`AI_OFFICE_TASK_TRIAGE`), since the owner route sits under the owner's task requests.
  2. `account_synthetic.read_owner_meeting_status(text,text,text,text,text,text)` exists in its exact reviewed shape,
     including B5.1's exact ACL (owner only, or owner plus `seat_account` `EXECUTE` without a grant option, and no default
     function privileges).
  3. The connected role may `EXECUTE` it, and holds no grant option on it, directly or inherited.
- With it on, the owner board also opens meeting-linked v2 task records through the room codec's opt-in.
- The service never migrates or grants the function. It says `seat_runtime_account_meeting_status_on` once ready.

## What it never does

- It never returns `current`: B5 shows `unbound`, `stale` (when the seat generation moved past the thread's pin) or
  `unconfirmed`. Only the meeting core's own live check can say `current`.
- The session digest goes only to the Account database, inside the one SQL call that also checks the owner, session,
  binding and request. It isn't sent to any other service or written anywhere.
- No real credentials, tunnel, provider call or new live access.

## The explicit Test operator steps (separate authorization and evidence)

1. Apply B5 + B5.1's migration (`account meeting-status migrate`) to the approved Test Account database, as its owner.
2. Run the role migration (`account roles`), which grants `seat_account` only the exact reviewed
   `OWNER_MEETING_STATUS_ROLE_ENTRY` (already included in `ACCOUNT_FUNCTIONS` by `d9aa839`) and verifies effective privileges.
3. Add `compose.account-meeting-status.json` to the account service's compose files.

Until step 2, turning the flag on makes the service refuse to start rather than run without the check.

## Packaging

`account.mjs` now imports `cloudflare-room/src/office-account-meeting-status-pg.mjs`, so the account image's import graph
needs it (the ops import-graph test reports it missing from the Dockerfile and `.dockerignore`). That file and
`compose.account-meeting-status.json` are for Dot's packaging worker; this change doesn't touch the Dockerfile,
`.dockerignore` or closure manifests.

## Tests

- `ops/seat-test-runtime/account-meeting-status-pg.integration.mjs` (throwaway PostgreSQL, fictional data): off by
  default and for every non-exact value; refuses when the function is absent, present but not granted, without Dot's
  decisions, with a grant option (direct, or inherited through the owner's role), with PUBLIC `EXECUTE`, with a changed
  `search_path` and after `EXECUTE` is revoked; starting grants nothing. After the isolated grant step it serves the
  owner's own request (`unconfirmed`, then `stale` after a new seat generation), refuses another owner's request and a
  missing session, shows nothing private, and the owner board shows a meeting-linked v2 task.
- B6.1 in the same file: a child role given `seat_account` (INHERIT, SET-only, admin-only), `seat_account` made a
  member of another role (each mode), an indirect chain, and each attribute drift all refuse to start, while the default
  off service still starts; the exact role starts and serves again afterwards.
- `ops/seat-test-runtime/account-meeting-status.test.mjs`: the override's exact content, the flag absent from
  `compose.json`, the exact comparison, and no migration or grant in `account.mjs`.

## Operator wiring

The explicit Test operator command is now `node ops/seat-test-runtime/ops.mjs --project <unique-test-project> account meeting-status migrate`. Run only after account binding, requests and triage migrations. This creates the reviewed function without granting it. A subsequent explicit `account roles` grants only the existing exact function entry; the service remains default off and cannot migrate/grant itself. Both absent and migrated-but-ungranted boot refusals, then actual successful operator grant/startup, are tested in the disposable PG17 full-ingress fixture.
