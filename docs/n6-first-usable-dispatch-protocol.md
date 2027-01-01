# N6: first usable real dispatch protocol (Dot, Claude, Grok)

Status: contract notes only. No code, no new authorization, no new data model. Every step uses a call that already
exists on the real-seat Test path: the owner's task request (N1), Dot's triage (N3), and the five seat-gate task tools
of `cloudflare-room/src/office-mcp-gateway.mjs` over `cloudflare-room/src/office-task-model.mjs`. Anything the
existing calls cannot do is listed under Gaps, not invented.

**This is a task-only workaround, not a full meeting.** The three seats must discuss, decide and divide the work
together before anything is assigned for execution; Dot chairs, plans and coordinates, and may hand suitable
implementation to Codex working under Dot (Codex is not a seat). The existing calls can carry that discussion only
through Dot, one lead at a time (section 4). A shared meeting thread where all three seats contribute in one place is
missing; see Gaps.

## 1. How it differs from the legacy 3-round meeting

| | N6 workaround (this document) | Legacy 3-round meeting |
|---|---|---|
| Code | `office-mcp-gateway.mjs` + seat gate + task model; N3 triage tools | `portable-meeting-mcp.mjs` + `core.mjs` |
| Tools | `office_task_requests_pending`, `office_task_request_decide` (Dot only), `office_task_write`, `office_task_read`, `office_event_read`, `office_inbox_read`, `office_inbox_ack` | `request_access`, `get_packet`, `submit` |
| Rounds | The same three rounds (proposal, review, revision), expressed as events on one planning task per lead | Fixed phases `proposal`, `review`, `revision` on one operator-approved packet |
| Tied to | One owner request; real versioned tasks visible on the owner's board | A synthetic packet; no owner request, no task state |
| Credentials | Real-seat Test bearers (`aot_…`), scopes `office.task:*`, `office.inbox:*` | Synthetic scopes `room:read`, `room:submit` |

N6 never calls the meeting tools, and a meeting phase is never a task event.

## 2. Preconditions (all existing, all default off)

- The owner's intake (N1) and Dot's triage (N3, `compose.task-triage.json`) are on, and both migrations have run.
- The operator has issued one real-seat credential each to `dot`, `claude` and `grok` with the four task scopes (at
  most 24 hours; an expired or revoked credential is refused inside the write's transaction).
- Each seat opens its own MCP session: `initialize` with `Authorization: Bearer <its own credential>`, then the returned
  `Mcp-Session-Id` and `MCP-Protocol-Version` on every request, then `tools/call`. A seat never puts a credential,
  cursor or grant reference into a payload (refused as credential content). Codex has no credential and never calls.

## 3. Rules every write follows

`office_task_write` takes exactly `{ schema: "ai-office.write.v1", synthetic: true, taskId, attempt, eventId,
expectedVersion, type, payload }`.

- **Roles.** Host is `dot`. Assignee is the task's lead, always `claude` or `grok`; Dot can never be an assignee.
  Host-only: `task.created`, `verified`, `needs_work`, `closed`, `cancelled`. Assignee-only: `task.acknowledged`,
  `started`, `blocked`, `unblocked`, `reported`, `progress.posted`, `handoff.proposed`. Either: `question.asked` (to
  `dot`, `operator` or the task's assignee, never to oneself), `question.answered` (only by the question's target),
  `next_step.set`, `event.corrected`.
- **Visibility.** Dot reads every task in its room; a lead reads only its own tasks (`E_FORBIDDEN` otherwise).
- **Version.** `expectedVersion` equals the task's current version (0 to create); each event adds 1. A mismatch
  answers `E_VERSION_CONFLICT` with `currentVersion`: read again and decide, never resend with a guessed version.
- **Attempt.** Starts at 1; only `task.needs_work` adds 1; every write carries the current attempt (`E_STALE_ATTEMPT`).
- **Event ID.** Chosen by the writer, unique within `(taskId, attempt)`. The same ID and body answers the stored result
  (safe after a timeout); the same ID with another body is `E_IDEMPOTENCY_MISMATCH`. Form used below:
  `<seat>-<step>-<attempt>`.
- **Inbox.** Each event queues an item for the other party (lead ↔ Dot; a question to its target; an answer to the
  asker) with `eventRef {taskId, attempt, eventId}`, `seq` and `requires` (`acknowledgement`, `answer`, `attention`,
  `verification` or none). Seats poll `office_inbox_read` and then `office_inbox_ack`.
- **Evidence.** Every write leaves an `ai-office.event.v1` record (`seq`, `taskId`, `attempt`, `eventId`, `version`,
  `type`, `actor {kind, seat, grantRef}`, `committedAt`, `payload`), readable with `office_event_read`. The actor is
  always the seat that called; nobody can write as another seat. Dot's triage leaves one decisions row (decision,
  plan hash, task IDs, time). Text fields hold at most 400 characters; lists at most 8 items.

## 4. The flow: discuss and decide first, then execute

Names: owner request `R`; planning tasks `P1 = tr-R-1` (Claude) and `P2 = tr-R-2` (Grok), made when Dot accepts;
execution tasks `E1`, `E2`; review tasks `V1`, `V2`. `v` is the task version after the step. P2 follows the same
steps as P1 with Grok's seat and `gk-` event IDs.

### Phase A: shared planning (before any execution task exists)

| # | Seat | Call and key arguments | Attempt / expectedVersion → v | State | Evidence |
|---|---|---|---|---|---|
| A0 | owner | Account `POST /api/task-requests` (not MCP) | — | request pending | owner `GET /api/task-requests`: `pending` |
| A1 | Dot | `office_task_requests_pending {}` | — | — | `R` listed |
| A2 | Dot | `office_task_request_decide {requestId: R, decision: "accept", tasks: [{assignee: "claude", title: "Plan R: approach, your share, risks", acceptance: [{id: "plan", check: "States the approach, the part this seat takes, what it needs from the others, and risks", evidence: "Report text"}]}, {assignee: "grok", …same…}]}` | P1, P2: 1 / 0 → 1 | assigned | decisions row `taskIds [tr-R-1, tr-R-2]`; events `tr-created` by `dot`; owner GET shows `accepted` |
| A3 | Claude | `office_inbox_read {cursor: null, limit: 10}`, `office_task_read {taskId: P1}`, `office_inbox_ack {ackCursor}`; then `task.acknowledged` `cl-ack-1`, `task.started` `cl-start-1` | P1: 1 / 1 → 2, 2 → 3 | in_progress | two events |
| A4 | Claude | **Round 1, proposal:** `task.reported` `cl-report-1`, `{checklist: [{criterionId: "plan", selfReported: "pass", inlineEvidence: "<Claude's proposal>"}], limitations: []}` | P1: 1 / 3 → 4 | reported | Claude's own words, actor `claude`; Dot item `requires: verification` |
| A5 | Dot | **Round 2, review:** reads both reports with `office_event_read`, then `question.asked` on P1 `dot-q-1`, `{to: "claude", blocking: true, text: "Dot's plan: …; Grok's proposal (P2, gk-report-1): …; which split do you accept?"}` (and the same on P2 with Claude's proposal) | P1: 1 / 4 → 5 | reported | Dot's own proposal, actor `dot`; Claude item `requires: answer` |
| A6 | Claude | `question.answered` `cl-a-1`, `{question: {attempt: 1, eventId: "dot-q-1"}, text: "<review of both, objections>"}` | P1: 1 / 5 → 6 | reported | Claude's review, actor `claude`. A5 and A6 may repeat while the seats disagree |
| A7 | Dot | **Round 3, revision:** `task.needs_work` `dot-nw-1`, `{reason: "Restate the agreed split in your own words", reportEventId: "cl-report-1"}` | P1: 1 / 6 → 7; attempt → 2 | needs_work | Claude item `requires: acknowledgement` |
| A8 | Claude | `task.acknowledged` `cl-ack-2`, `task.started` `cl-start-2`, `task.reported` `cl-report-2` with the agreed split as `inlineEvidence` | P1: 2 / 7 → 8, 8 → 9, 9 → 10 | reported | the agreement in Claude's own words |
| A9 | Dot | **Decision:** `task.verified` `dot-ver-2`, `{schema: "ai-office.verification.v1", synthetic: true, reportEventId: "cl-report-2", checks: [{criterionId: "plan", result: "pass", method: "Agreed: P1 cl-report-2, P2 gk-report-2, Dot dot-q-1; Dot's part: <scope>, delegated to Codex"}]}`, then `task.closed` `dot-close-2` | P1: 2 / 10 → 11, 11 → 12 | closed | Dot's decision names all three seats' evidence events |

A lead whose round-1 proposal already matches the agreed split may be verified at A9 without A7 and A8.

### Phase B: execution, with independent evidence

| # | Seat | Call and key arguments | Attempt / expectedVersion → v | State | Evidence |
|---|---|---|---|---|---|
| B1 | Dot | `task.created` for `E1` (Claude's agreed part) and `E2` (Grok's), each with `dependsOn: [{taskId: P1, needs: "agreed plan"}, {taskId: P2, needs: "agreed plan"}]` and acceptance taken from the agreed split | E1, E2: 1 / 0 → 1 | assigned | `task.started` on E1 or E2 is refused (`E_DEPENDENCY_NOT_READY`) until P1 and P2 are verified or closed |
| B2 | Claude, Grok | ack, start, optional `progress.posted` and questions to Dot, then `task.reported` on their own E task | 1 / 1 → 2, 2 → 3, 3 → 4 | reported | each lead's own report |
| B3 | Dot | For each report, `task.created` review task `V1` for the other lead (Claude's work → Grok, Grok's work → Claude), acceptance copying the claim to check; `dependsOn: []` | V: 1 / 0 → 1 | assigned | the reviewer is never the author |
| B4 | Dot + Codex | Dot's own part is done by Codex under Dot, outside the task model. Dot creates review task `V2` for a lead, with the Codex output named as text (path and SHA-256) and the checks to run | V2: 1 / 0 → 1 | assigned | Codex is never an actor; Dot does not verify Codex's work itself |
| B5 | reviewer | ack, start, `task.reported` on its V task with pass or fail per check | V: 1 / 1 → 2, 2 → 3, 3 → 4 | reported | the independent evidence, actor = the reviewing seat |
| B6 | Dot | `task.verified` and `task.closed` on each V task; then on each E task `task.verified` citing the matching V verified event in `method`, or `task.needs_work` (attempt 2, the author repeats B2) | E: 1 / 4 → 5, 5 → 6 | closed | Dot's decision rests on another seat's review |
| B7 | owner | Account `GET /api/task-requests`, `GET /test-seat/board` | — | — | request `accepted` with `[tr-R-1, tr-R-2]`; the board shows P, E and V tasks and their events |

### Pass checks for the first usable run

1. No execution task starts before both planning tasks are verified (B1 refusal observed once).
2. Each planning task holds a proposal and a revision by its lead and at least one Dot question with the lead's
   answer; every event's `actor.seat` is the seat that made the call.
3. Every E task and Dot's Codex work has a V task reported by a different seat before it is verified.
4. Claude's and Grok's tool lists lack the two triage tools; Claude reading Grok's task (and the reverse) is
   `E_FORBIDDEN`.
5. Resending a write with the same body answers the same version; a stale `expectedVersion` answers
   `E_VERSION_CONFLICT`; after `task.needs_work`, `attempt: 1` is `E_STALE_ATTEMPT`.

## 5. Gaps (not possible with existing calls)

1. **No shared meeting thread.** Claude and Grok cannot read each other's tasks, reports or answers, and cannot ask
   each other. Every exchange goes through Dot, who copies the other seat's words (400 characters per field). A lead
   cannot check that Dot quoted the other lead correctly.
2. **No single decision record.** Dot's decision lives in two `task.verified` events whose `method` text names the
   other events; nothing in the data ties the three seats' contributions to one decision or to `R`.
3. **Dot's workstream is not a task.** Dot can never be an assignee, so Dot's own part, and Codex's work under Dot,
   has no task state, report or version. It appears only through the review task a lead runs on it.
4. **No Codex identity.** Codex never calls; any Codex output reaches the room only as text that Dot writes.
5. **Follow-up tasks are not linked to the request.** The owner's decision lists only `tr-R-1` and `tr-R-2`; E and V
   tasks show on the board by name only.
6. **Questions to the owner have no answer path.** `question.asked` may target `operator`, but nothing can write the
   answer; owner input has to come as a new request.
7. **No wake.** `GET /mcp` is refused and nothing pushes; seats poll `office_inbox_read`. No presence may be shown.
8. **No proposal decision event.** `handoff.proposed` has no accept or reject; Dot's answer is a later task or a
   question.
9. **Limits.** 60 requests a minute per seat at the gate, credentials at most 24 hours (reissued by the operator),
   6000 bytes per write. Observed handoffs are off on the seat gate and are not part of N6.
