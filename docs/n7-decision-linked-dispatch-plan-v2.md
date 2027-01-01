# N7-C2/C3: meeting-decision-linked N3 dispatch — plan v2

> **C3 (current) replaces sections 2 to 4 and the task-creation step of section 5.** See "C3" at the end. The
> dual-task rule below (execution plus separate verification task) is kept only as the C2 record; it is incompatible
> with the final task model.

Status: source-only, default off, no runtime wiring. Base `85afe38` (N7 durable storage `f42a19b`, authority pin
`090c0a1`, Dot workstreams and the dispatch proof helper `b8c5c10`). Replaces the C1 plan (`0dc9fc7`, on `975d603`), whose stale-seat and Dot-workstream suggestions are out of
date. Code: `cloudflare-room/src/office-room-meeting-dispatch.mjs` (new) and a default-off `meetingMode` option in
`office-room-task-request-triage.mjs`.

## 1. What Leo decided (this plan follows it)

- No tasks before all three seats took part in proposal, review and revision and Dot decided. No early execution and
  no stale decision.
- Any seat revoked, reissued or expired makes an undispatched meeting stale, even if Dot is valid. All three active
  write grants are checked in the same transaction as the dispatch. A stale or v1 (unbound) thread stays as history;
  recovery is a fresh owner request.
- Dot may decline an intake with a reason and no execution. Requests accepted with meeting mode off stay historical.
- The 3-task cap stays; no broadened permission without a reviewed migration; no workaround around the constraints.
- Dot may own a coordination-only workstream or one or more Codex-implemented workstreams. Codex is not a seat. Each
  Dot-owned workstream has a stable execution ID, an auditable report and an independent verifier, and shows on the
  real task board. Verification is linked per workstream, never self-verification, and kept apart from Dot's final
  acceptance.
- Authority is proved only by the N7 server helper `readCurrentMeetingDecisionForDispatch({ scope, requestId, bearer,
  tx, expected? })` inside the transaction, never by a response's `authorityStatus`. The module calls the real helper.
- Dot's worker is adding a separate default-off task-model contract for truly Dot-owned execution and a designated
  verifier. Until it exists, dispatch refuses a plan it cannot represent exactly, rather than dropping or disguising
  a workstream (`docs/n7-dot-workstreams.md`).

## 2. The plan rule (deterministic)

For each decided workstream, in the decision's order:

| Workstream | Tasks, in order | Reports | Final acceptance |
|---|---|---|---|
| Owner Claude or Grok, verifier the other lead | execution task (owner); verification task (verifier) | owner on the execution task; verifier, independently, on the verification task | Dot (`task.verified`/`closed`) on each, citing the verifier's report |
| Owner Dot (Codex under Dot, or coordination only) | refused `E_PLAN_UNSUPPORTED` until Dot's task contract exists | — | — |
| Owner Claude or Grok, verifier Dot | refused `E_PLAN_UNSUPPORTED` (Dot's final acceptance would also be the verification) | — | — |

- Task IDs `tr-<requestId>-1..n` in that order; the same decision always gives the same IDs (N3's reviewed function
  requires exactly this form). Every task is created by Dot with `dependsOn: []`; the verification task carries the
  same acceptance checks as its execution task.
- Codex is never an owner, verifier, evidence seat or assignee.
- Plan hash = SHA-256 of `{ requestId, threadVersion, decidedAt, plan }`, stored in N3's existing decisions row.

## 3. Real limits (first Test)

- **3 tasks per request, 2 per lead workstream.** The only plan that fits today is one Claude or Grok workstream with
  the other lead verifying. Two lead workstreams need 4 tasks and are refused with `E_PLAN_TOO_LARGE` until a
  reviewed migration raises the cap.
- **Dot-owned workstreams** (coordination or Codex) are refused until Dot's task-model contract lands; the N7 decision
  itself already allows them (v2). Integration then follows that contract, with no task model of its own here.
- **Leads see only their own tasks.** Dot carries the author's report to the verifier (for example with
  `question.asked` on the verification task).

## 4. First demo plan (fits the cap)

- `ws-build`: owner Claude, verifier Grok → `tr-R-1` Claude (execution), `tr-R-2` Grok (verification).
- Dot's final acceptance: `task.verified` and `task.closed` on each task, after the matching report.

## 5. One transaction (inside N3's room-locked joined transaction)

1. Judge Dot now (`inspect`, `office.task:write`).
2. Read the stored thread as history only (`readMeetingThread` with the expected request ID); not decided, or no thread:
   `E_MEETING_REQUIRED`. Derive the plan; Dot's tasks must equal it (`E_PLAN_MISMATCH`); cap (`E_PLAN_TOO_LARGE`).
3. Call N3's reviewed decide function (binds and locks the pending owner request). Exact replay: answer the stored
   task IDs, write nothing, no helper call (history stays readable when stale). Another plan: `E_DECISION_CONFLICT`.
4. New dispatch only: call the real helper (current decided v2, fresh all-seat pin, Dot's write); its decision must
   equal the history read.
5. Create every task as Dot through the P1 gate.
6. Call the helper again with `expected: first`, then judge Dot once more; any failure rolls back the decision row and
   every task.

No new database grant: core needs only N3's existing decide function, the room store and the P1 gate.

## 6. Bypasses with meeting mode on

| Path | Result |
|---|---|
| N3 `office_task_request_decide` new accept | `E_MEETING_REQUIRED`, rolled back (`meetingMode: true`) |
| N3 decline | allowed (creates no task) |
| N3 replay of an accept made with the mode off | the stored answer, nothing written |
| Dispatch without a decided thread, with a stale or v1 thread, or with a changed plan | refused, nothing written |
| Dot's direct `office_task_write` `task.created` | **open**: must be refused by the meeting-mode runtime wiring (A2) at the core handler, while this module writes through the gate internally |

## 7. Held for wiring (after the helper's exact SHA)

- The PostgreSQL `runInRoom`: N3's `inRoomTransaction`; `get` from the room store with the N7 record check;
  `inspect` and `authority` from the P1 gate; `decideRequest` = N3's reviewed function; `createTask` = the gate's write
  as Dot (`eventId: "tr-created"`).
- `tx.authority` = the P1 gate's opt-in internal `meetingAuthority(bearer)`, never exposed as an operation.
- Transport, flags and the direct-creation guard belong to A2; owner presentation to B2.

## 8. Open questions

1. When Dot's task contract lands: is each Dot workstream one Dot-owned execution task plus one verification task for
   its verifier (2 tasks, like a lead workstream)?
2. Should verifier Dot on a lead's workstream stay refused in dispatch (as here), or be rejected earlier at the N7
   decision?
3. After a reviewed cap raise, which cap (2 tasks per workstream, up to 6 workstreams)?

## C3: one task per workstream (current; against Dot's N7-WORK gate interface)

Leo's answers (17:12 Taipei, relayed 11:17 UTC):

- Exactly **one durable task per meeting workstream**, Dot-owned included. The designated independent verifier attests
  the current report **in that same task** (`verificationEventId`), so verification takes no task of its own.
- Dot may verify a lead-owned workstream only when the decision names Dot and Dot is not its owner; never a Dot or
  Codex workstream. Dot's final close is separate and never stands in for the verifier's evidence.
- No migration or cap increase yet; unsupported plans are refused whole, with no partial writes.

**Rule.** Workstream `i` (decision order) → task `tr-<requestId>-<i>`, `ordinal = i`, `1 ≤ n ≤ 3`. Owner, verifier,
title, acceptance and Codex `delegate` all come from the decision; Dot's input (`{ requestId, tasks: [{ workstreamId,
assignee, verifier, title, acceptance }] }`) must equal that list exactly (`E_PLAN_MISMATCH`). More than 3 workstreams:
`E_PLAN_TOO_LARGE`, nothing written. Codex is never an owner, verifier, evidence seat or assignee.

**Task creation.** For each ordinal, `gate.createMeetingTask(bearer, { requestId, ordinal }, roomTx)` (internal only,
injected until N7-WORK lands): the gate re-validates Dot's write and the whole decided plan, derives every field from
the proof and writes an `ai-office.task.v2` record with its immutable `meeting` block, in the same `roomTx`, with no
nested commit. The caller passes no owner or verifier. Any exception propagates and rolls back the N3 decision row and
every earlier task. After the last task, `readCurrentMeetingDecisionForDispatch(..., expected: first)` proves the whole
plan again before the single commit.

**First real demo (inside the 3-task cap, one workstream per seat, cross-verified).**

| Ordinal | Workstream | Owner | Verifier |
|---|---|---|---|
| 1 | `ws-build` | Claude | Grok |
| 2 | `ws-data` | Grok | Dot (named in the decision) |
| 3 | `ws-fixture` (`delegate: "codex"`) | Dot | Claude |

Dot closes each task only after its verifier has attested the current report.

**Limits.** The cap is N3's existing 3 tasks (no migration). The N3 `meetingMode` guard stays; Dot's direct ordinary
task creation in strict mode is guarded by the gate (N7-WORK) and the runtime wiring (A2). Old `tr-` v1 records and
N3 replays are unchanged.

## C4: on the actual N7-WORK gate and PostgreSQL (current)

`office-room-meeting-dispatch-pg.mjs` runs the dispatch in one joined room transaction: N3's `inRoomTransaction`; the
real-seat P1 gate built on that transaction with `meetingTasks`, `internalMeetingTaskCreate` and
`internalMeetingAuthority`; the room port opened with `meetingTaskRecords` and the N7 meeting record check; N3's
reviewed decide function on the same connection. The original port transaction handle goes to
`createMeetingTask` unchanged (no copy or wrapper), so the gate's planned `meetingOnlyCreation` handle check can apply.
The dispatcher now takes `createMeetingTask` from the transaction (the gate is built per transaction), not from its
constructor. No new grant: core needs only its existing EXECUTE on N3's decide function.

## C5: strict gate (current)

On `80035a1` the dispatch gate also sets `meetingOnlyCreation: true`, so nothing in its transaction can take an
ordinary `task.created`; only the internal meeting creation passes. The joined room builder is exported as
`pgMeetingDispatchRoom` for the adapter and its tests only. Tests on the same real PostgreSQL fixture show: the strict
lifecycle gate refuses every fresh ordinary creation, whatever the ID; a historical ordinary creation still replays
exactly; a copied, wrapped, proxied or ended room transaction handle is refused by the gate, and the whole dispatch
(decision row and any earlier task) rolls back.
