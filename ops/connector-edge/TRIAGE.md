# Dot triage through the connector edge (N5, default off)

N3's triage of owner task requests (`office_task_requests_pending`, `office_task_request_decide`) can now reach Dot through the
real-provider connector edge as well as the internal MCP gateway. It is off unless three switches are all on:

| Where | Setting | Override file |
|---|---|---|
| core | `AI_OFFICE_TASK_TRIAGE="true"` (N3: core runs the triage; reviewed functions in their exact shape) | `ops/seat-test-runtime/compose.task-triage.json` |
| core | `AI_OFFICE_EDGE_LINK_TRIAGE="true"` (this package: the triage is also served on the edge link) | `ops/seat-test-runtime/compose.edge-link-triage.json` |
| edge | `CONNECTOR_EDGE_TASK_TRIAGE="true"` (this package: the edge lists the two tools, to Dot only) | `ops/connector-edge/compose.connector-edge-triage.json` |

- `AI_OFFICE_EDGE_LINK_TRIAGE` is refused without the edge link (`E_EDGE_LINK_SETTINGS`), with any value but `"true"`
  (`E_EDGE_LINK_TRIAGE`), and without core's own triage (`E_EDGE_LINK_TRIAGE`, before core opens a pool or a socket).
- `CONNECTOR_EDGE_TASK_TRIAGE` is refused with any value but `"true"` (`task_triage`) and without the Dot client
  (`task_triage_dot`): the edge's key is then bound to the Dot room.
- The edge only checks the tools' shape and lists them to the Dot seat. Core's triage decides everything again in one
  transaction: Dot only, the tool's scope, the credential's revocation, expiry and epoch, the checkpoint and the room.
  The edge has no database setting and reaches core only over the edge link socket (no TCP path); with core events on,
  the events route keeps running beside it.
- Nothing here starts a provider, a grant, a seat or a deployment.

Tests: `ops/connector-edge/triage-link.test.mjs` (in memory, core events on and off), `ops/seat-test-runtime/edge-link-triage.test.mjs`
(switches, offline) and `ops/seat-test-runtime/edge-link-triage-pg.integration.mjs` (PostgreSQL, non-root, needs a second group for the
edge link; core events off).
