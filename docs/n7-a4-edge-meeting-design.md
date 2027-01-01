# N7-A4: meeting tools through the connector edge — design (v2, meeting tools implemented)

Status: the four meeting tools are implemented, default off, source only, on base `b582489` (A2 pushed). Dispatch over
the edge is designed but not built: it waits for A3's code (section 6). Aligned with A3's contract v3
(`n7-dispatch-contract.md`). Scope: `ops/connector-edge/*` and core's edge link (`ops/seat-test-runtime/edge-link.mjs` and its
tests and compose file). Not touched: `office-mcp-gateway.mjs`, `office-core-seat-gate.mjs`, `office-meeting-link*.mjs`,
`roles.mjs` meeting lines (A2/A3; A4 adds one argument to the `startEdgeLink` call only), Dockerfiles and `.dockerignore` (Dot's packaging worker).

## 1. What it does

The connector edge (Claude Duet and Dot's ChatGPT clients, one Unix socket, no TCP) gains the same four meeting tools the
MCP gateway serves (A2), and later A3's `office_meeting_dispatch`. It forwards them to core over the **existing** edge
link socket, exactly as N5 forwards triage. No new socket, port, route to the outside, volume, key, scope or grant.

```
provider client ─> connector edge (gateway, meetingTools) ─(edge link socket, edge link key, POST /internal/meeting/v1)─>
core edge link (route allowlist) ─> the same meeting link handler A2 runs on the gateway's link, with the edge identity
```

## 2. Switches (all default off; every one exactly "true" or absent)

| Where | Setting | Needs | Refused with |
|---|---|---|---|
| core | `AI_OFFICE_MEETING` (A2) | reviewed meeting function and EXECUTE | A2's `E_MEETING_UNAVAILABLE` |
| core | `AI_OFFICE_EDGE_LINK_MEETING` (new) | edge link on and `AI_OFFICE_MEETING` | `E_EDGE_LINK_SETTINGS` / `E_EDGE_LINK_MEETING`, before a pool or socket opens |
| core | `AI_OFFICE_MEETING_DISPATCH` (A3, v3) | `AI_OFFICE_MEETING` and `AI_OFFICE_TASK_TRIAGE` | (A3) |
| core | `AI_OFFICE_EDGE_LINK_MEETING_DISPATCH` (planned) | `AI_OFFICE_EDGE_LINK_MEETING` and `AI_OFFICE_MEETING_DISPATCH` | `E_EDGE_LINK_MEETING` |
| edge | `CONNECTOR_EDGE_MEETING` (new) | the Dot client (its key is bound to the Dot room, as N5) | `meeting`, `meeting_dot` |
| edge | `CONNECTOR_EDGE_MEETING_DISPATCH` (planned) | `CONNECTOR_EDGE_MEETING` | `meeting_dispatch` |

Override files: `ops/seat-test-runtime/compose.edge-link-meeting.json` and `ops/connector-edge/compose.connector-edge-meeting.json`
(dispatch flags in separate files, so the meeting and dispatch can be turned on one at a time).

## 3. Core's edge link (`edge-link.mjs`)

- The route allowlist gains `/internal/meeting/v1` only when `AI_OFFICE_EDGE_LINK_MEETING` is on; every other path
  stays a fixed 404.
- It runs a **second instance** of A2's `createMeetingLinkHandler` with the edge link's own identity (edge link key,
  bound to core's tenant and room), Host `core.edge-link`, its own nonce cache and in-flight bounds, and the same
  core-side `threads` and `inspect` as A2's gateway instance. A request signed for another tenant or room fails at the
  signature check, before any gate call.
- Core decides everything again, as on the gateway link: room equality, chair for open/decide, seat equals
  `inspect(bearer)`, then authority and phase inside the strict meeting transaction. `authorityStatus` is passed
  through as information only; no pin, generation or epoch crosses the link.
- Limits on the edge instance (`EDGE_LINK_MEETING_LIMITS`): body 16 KiB, 4 in flight, 10 s call, 5 s clock skew,
  4096 nonces. Its own nonce cache, separate from the gateway link's.
- Core's meeting source for the edge (`edge-link-meeting.mjs`): A2's PostgreSQL meeting threads and a P1 seat gate for
  `inspect`, on core's existing pool, room and checkpoint. Loaded only when the switch is on.
- Dispatch (planned, v3): the edge instance accepts `meetingDispatch` only with `AI_OFFICE_EDGE_LINK_MEETING_DISPATCH`;
  core then calls the same server-side `createPgMeetingDispatch` as A3's gateway path, with v3's exact input and answer
  allowlists. `createMeetingTask` is never reachable.
- **Seat gate lifecycle (fix):** whenever core's meetings are on (`AI_OFFICE_MEETING`), the edge link's seat gate uses
  the same meeting-only lifecycle as core's own link (`meetingTasks`, `meetingOnlyCreation`), whether or not the meeting
  tools are exposed on the edge: a fresh ordinary `task.created` is refused with `E_MEETING_ONLY_CREATION`, linked v2
  tasks read, older tasks' exact replays answer as before. Internal creation is never reachable. The meeting path on
  the edge link is refused without it.
- The kill switch and the edge link's body and time limits apply unchanged.

## 4. The connector edge (`edge.mjs`)

- With `CONNECTOR_EDGE_MEETING`, the edge builds A2's `createMeetingLinkClient` on the same edge link transport and
  identity as its seat gate client, for the Dot room, and hands the gateway `meetingTools: true` with the gate's
  meeting operations (A2's `meetingGateOperations`). The gateway already lists open/decide to Dot only and read/contribute
  to every seat; it checks shape only.
- Which seats use it: Dot (ChatGPT client) and Claude (Duet client), each with its own bearer; core inspects each bearer.
  Grok does not use this edge.
- With `CONNECTOR_EDGE_MEETING_DISPATCH` (planned), the gateway also lists `office_meeting_dispatch` (Dot only, v3
  section 5), same client. Client bounds (`EDGE_MEETING_CLIENT_LIMITS`): 4.5 s, 4 outstanding, 256 KiB response.
- No database setting, no new directory, no TCP, no new public path: the tools arrive on the edge's existing MCP path.

## 5. Tests (done for the meeting tools)

`ops/connector-edge/meeting-link.test.mjs`, offline, in memory (real edge config, no injected gate; real N7 core with
authority binding over an in-memory transaction; no database, TCP or network):
- One meeting from open through three phases to decision, with core events off and on: Dot sees all four tools, Claude
  sees read and contribute only, Claude's open is refused; core stored the decided thread; no pin, grant or bearer in
  the answer.
- Core decides again: after a seat is revoked a contribution is refused with nothing written and the meeting reads
  stale; a revoked bearer gets 401.
- Both switches needed: edge on and core off reaches no meeting and writes nothing; core on and edge off lists no tool.
- Switch values and prerequisites on both sides; `startEdgeLink` refuses a switch without a source and a source without
  the switch.
- Compose: both overrides are separate files; the plain files keep them off.

Not done: a PostgreSQL run through the edge (the PG meeting threads are A2's, tested by A2's integration), and dispatch.

## 6. Still needed from A3 (not changing the contract)

1. **Core handler option for dispatch.** v3 names the operation, input and answer, but not how A3 gives the dispatch
   to `createMeetingLinkHandler` (option name and shape). The edge link's second instance must pass the same thing.
2. **Gateway option name** for `office_meeting_dispatch` (v3 says it is listed with the three flags, not which gateway
   option turns it on). The edge passes the same option.
3. **`roles.mjs`:** A4 added one argument, `meeting:`, to the `startEdgeLink` call, next to A2's meeting lines. A3 should
   keep it when rebasing; the dispatch source would join it there.

## 7. New files (for Dot's packaging worker)

Image copy lists (not edited by A4):
- Core image (`ops/seat-test-runtime/Dockerfile` and its dockerignore): add `ops/seat-test-runtime/edge-link-meeting.mjs`.
- Edge image (`ops/connector-edge/Dockerfile`, its dockerignore and `image-smoke.sh`): add
  `cloudflare-room/src/office-meeting-link.mjs` and `cloudflare-room/src/office-meeting-link-client.mjs`
  (`office-meeting-mcp.mjs` is already there).
Other new files: `ops/seat-test-runtime/compose.edge-link-meeting.json`, `ops/connector-edge/compose.connector-edge-meeting.json`
(not in images), `ops/connector-edge/meeting-link.test.mjs`, this doc.
