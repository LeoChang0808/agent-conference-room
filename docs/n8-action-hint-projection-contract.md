# N8 action-ready hint projection (pure prototype, default OFF)

Source: `cloudflare-room/src/office-workstream-action-hint.mjs`; no runtime imports, configuration flags, persistence, subscription, grant, callback or provider changes. Existing C7 `office.completion.ready` remains report-only. The candidate new topic name `office.workstream.action.ready.v1` and payload schema `ai-office.workstream-action-hint.v1` are an internal draft, not a public API.

## Classification

| Committed type | Actual inbox recipient (excluding the event actor) | Fixed hint |
| --- | --- | --- |
| task.reported | designated verifier | verify_report |
| task.reported | Dot, if not verifier | report_coordination |
| task.verified | Dot (unless Dot is actor); Dot as assignee also receives only one hint | close_coordination |
| task.verified | another actual assignee | verification_information |
| task.needs_work | actual assignee, including Dot | acknowledge_rework |
| task.needs_work | Dot, if not assignee | rework_coordination |

A current task mints no hint for itself or a third seat. The recipient's actual `requires` must match (verification/acknowledgement only where the model requires it, null elsewhere). A Dot close hint only asks Dot to evaluate and close through normal authorization; it is not closure, permission or proof the action ran.

## Pure server-internal contract

`createWorkstreamActionHintProjector({ enabled: false, binding: { tenant, environment: "test", officeId, roomId }, recipient })` returns `project(source)`. Only explicit boolean true admits projection; known seats and exact fixed Test scope only. Source must be server-collected plain JSON from **one committed room-locked/snapshot read**, not app, webhook or provider input: `{ inbox, event, task, idem, report }`. Each row is `{ environment, officeId, roomId, record, value }` with actual database keys; `task.value` is the existing room-record v2 envelope, other rows are raw committed values. Inbox is the actual recipient-bound position, event is exact seq, idem is exact task/attempt/event ID and matching event/result/content hash. For verification/rework, report is the referenced earlier report idem row; null for a report. This pure function cannot establish that rows really came from the SQL store, were read together or represent current authorization. The caller must ensure those conditions; canonical digest is integrity consistency, not a cryptographic authorization/signature.

The prototype strictly opens the existing linked v2 task, validates event/decision payload shapes with the existing read codec, binds source and prior report attempt/actor/version/acceptance criteria, and rejects malformed, foreign, wrong recipient, wrong requires, retired attempt, or already settled state. For rework, the source event is attempt N and its authoritative resulting current task is N+1; both are represented exactly. Older pending notifications are not actionable simply because they were committed once. Known credential-shaped IDs are refused rather than copied. Payload/evidence, actor, grantRef, request/meeting pin, raw records and internal version counters do not leave the projector.

Output only `{ schema, topic, idempotencyKey, recipient, taskId, eventId, attempt, actionAttempt, classification }` (SHA-256 over topic + server tenant/environment/office/room + recipient + exact task/event/attempt, deterministic independent of object key order). `attempt` is the committed source event's attempt; `actionAttempt` is the current actionable one. This is an opaque reference to pull through the authorized room API, not permission to use IDs in another room. Null is **not** a delivery acknowledgement or a settled cursor result: it may mean disabled, stale, damaged, wrong scope or wrong recipient. A future scanner must independently distinguish confirmed stale/non-applicable (may settle) from corrupt/unknown (stop/quarantine and diagnose); never skip an unresolved mutation merely because this pure function returned null.

## Remaining gates before activation

1. Review projector and source assembly against real PG room transaction and recipient inbox, including restart/replay, source/idem consistency, stale attempt race and corrupted record. Check real live recipient, current credentials/scopes, checkpoint, expiry/revocation, and egress kill before emit and again at delivery; no synthetic or real permission changes without separate explicit approval.
2. Define separate per-recipient topic/subscription authority, record schema, delivery dedupe/ACK and retention. Decide approved payload/transport and data privacy. Do not add v1 completion topic semantics or grant extra permissions by implication. Revalidate current action on delivery; callback hint never replaces authorized read or mutation.
3. Synthetic Test E2E and image closure only with approved integration. Actual provider receipt, idle-agent wake, subsequent authorized read/action, no duplicate or lost progress are separate gates. No production, public endpoint, external wake behavior or deployed feature is proven by this pure prototype.

The focused tests enumerate 54 assignee/verifier/type/recipient combinations, plus default off, foreign/corrupt/stale source, old attempts, invalid reports, secret-shaped references, deterministic scope separation and fixed output shape. They use only fictional JSON records.
