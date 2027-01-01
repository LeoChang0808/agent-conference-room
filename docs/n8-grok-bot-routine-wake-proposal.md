# N8 Grok Bot Routine wake transport (proposal, source only, default OFF)

Status: design only against N7 candidate abf39a1c. No network, provider request, routine, credential, subscription, key migration, executable route, persistence change, or activation is introduced by this document. This is specifically **Grok Bot**, not generic xAI automation or a Grok inference API. Production remains unavailable.

Provider references (product capability boundary, independently confirm against the actual Bot account before implementation):
- [Grok Bot MCP](https://docs.grok.com/grok-bot/mcp): remote Streamable HTTP, supported pre-registered OAuth + PKCE / static bearer modes. No MCP Events support is documented for Grok Bot.
- [Grok Bot routine triggers](https://docs.grok.com/grok-bot/routine-triggers): native webhook routine POST URL and Authorization Bearer key; a successful HTTP 200 acknowledges invocation/start, not completed work. No provider idempotency, delivery query, replay protection, callback HMAC protocol or wake-completion guarantee is assumed.

## 1. Separate the hint, the wake, and the work

Grok's native routine is an optional egress adapter, not a new Agent authorization path.

```text
existing authorized MCP/room commit
  → authoritative Test room/recipient snapshot + exact pending action proof
  → durable local hint ledger (Grok only, deduplicated)
  → approved fixed routine HTTPS URL (one bounded wake POST)
  → Grok Bot routine [fixed instruction: pull own approved MCP tools]
  → existing room authorization, inbox/meeting readback and scoped action
  → existing MCP ACK / durable committed state readback
```

C7 `office.completion.ready` remains Dot's report-only MCP Events topic. Do not consume C7 as Grok's wake mechanism, repoint a subscription, change the completion meaning, or turn an incoming webhook payload into a new work assignment. Existing `office-workstream-action-hint.mjs` is a pure, default-off projector for report/verified/rework; it is **not** a delivery service, assignment projector, or meeting phase notification. Existing `office-room-outbox.mjs` receipt/start records are synthetic transport tests, not Grok receipts.

The actual authority is still the server's room binding, credential identity, scopes, current seat and checkpoint/epoch, task/meeting state, exact attempt/version, and idempotency rules. A transmitted hint contains no instructions, peer text, grant proof, or executable action. A webhook key authorizes only the provider routine entry, never room read/write. The Grok MCP credential and wake key are separate revocable identities.

## 2. Minimal first implementation scope (Grok only)

| Source | Eligible only where authoritative post-state and actual recipient agree | Wake class |
|---|---|---|
| Linked `task.created` | Grok is actual assignee, state assigned, attempt 1, inbox requires acknowledgement, matching committed event and idem | acknowledge_assignment |
| Linked `task.reported` | Grok is designated verifier, current reported attempt; use N8 projector's `verify_report` | verify_report |
| Linked `task.needs_work` | Grok is assignee, result advances to current needs_work attempt; use N8 projector's `acknowledge_rework` | acknowledge_rework |
| Meeting open or collective phase advance | Grok is one of the actual bound seats, authority current, its contribution for current proposal/review/revision absent | contribute_meeting |

Do **not** wake on informational `task.verified` sent to Grok, generic task messages, unrelated recipients, Grok's own commits, closed/retired attempts, stale/expired authority, human decisions, raw report text, or incoming provider body. A task assigned to Grok's peer is not eligible simply because Grok is its verifier: wait for the actual report. Never send a "close task" wake to Grok, because that operation is Dot-only.

Assignment is not in the current N8 projector. Add a separate pure assignment projector for the actual linked-v2 created event, strict projected task/acceptance/meeting linkage and same room-bound committed event, inbox and idem proof. The eligible task state must still be assigned/attempt 1/version 1; if already acknowledged or started, settle as obsolete only after authoritative recheck. Verify Grok is the actual assignee and `requires` is acknowledgement, not just a candidate recipient.

Meetings currently use the authority-bound meeting thread, not task inbox records. Do not infer or synthesize a task event or build hints from `office_meeting_read` responses (which are recipient-specific views). A separate narrow source must atomically write a durable, server-generated meeting-phase occurrence in the **same** joined room transaction as a successful open or phase advance. Exact replay creates no second occurrence. Occurrence identity binds Test room, meeting request UUID, actual phase and immutable transition version; generate a stable server-side logical event ID and actual-target recipient row for Grok. On scan and before egress, re-read the exact committed occurrence/thread under room lock, verify authority checkpoint and live Grok seat/scopes, current phase, and absent this seat's contribution. Retire if stale/already contributed. No new meeting phase or provider-triggered write path; validate these new source invariants with distinct tests before enabling meeting wakes. Until then, the assignment/report/rework tasks may be the first synthetic adapter slice; meeting wakes remain OFF. Polling/readback can recover missed meetings without speculative wake.

For all source types, scanner must independently distinguish known non-applicable/obsolete (may settle cursor) from damaged/unverifiable/unknown (quarantine/stop; don't skip). A pure projector returning null alone cannot prove settled. Use exact recipient inbox rows and immutable event/idem consistency for tasks; never scan all room events then send to a guessed recipient. For each committed occurrence retain exact event identity in server-only ledger, plus action attempt and recipient, not raw text. Re-check current applicability and authorization under authoritative DB transaction before lease and immediately before egress; no external HTTP inside room transactions.

## 3. Fixed destination and minimal wire request

A future adapter configuration must be explicitly enabled for one exact Test environment/tenant/office/room/Grok seat, by a local owner/operator on a separate approval. Suggested names (draft): `GROK_ROUTINE_WAKE_ENABLED=true`, `GROK_ROUTINE_WAKE_DESTINATION_FILE`, `GROK_ROUTINE_WAKE_TOKEN_FILE`. Default off if absent; inconsistent or malformed enablement refuses startup. No secret/default URL in source or public config, no query supplied by an Agent, user task, webhook, browser, MCP param, or dynamic room data. Set a dedicated owner-approved Grok Bot native webhook routine destination and independently stored revocable bearer key; files mode0600, local-only ignored or runtime secret mount, not an environment printout, chat, task record, telemetry, shell history, or Git. Require exact parsed canonical HTTPS origin/path (and only provider-required fixed query if verified), approved provider host and exact destination fingerprint, no userinfo/fragments/IP literal/alternate schemes/ports. URLs containing secret path/query are secrets too.

Use a restricted outbound transport with fixed POST, fixed host/path, certificate verification/SNI, public DNS/IP policy and address pinning against resolution/connection mismatch; block private/loopback/link-local/multicast/metadata/reserved addresses, redirects, proxy overrides and arbitrary DNS/URL input. No generic reusable network tool or callback relay. Validate actual provider URL format from the Bot's own configuration at activation; never guess host or fabricate endpoint. Bounded headers/body/response/time and no response body reuse. If the provider's actual destination cannot meet constraints, keep OFF. Prevent accidental destination drift (new routine needs separate operator review).

The provider's accepted payload schema must be verified with a controlled fictional event before activation. Prefer a fixed, tiny body (if supported) such as:

```json
{"schema":"ai-office.grok-wake.v1","hintId":"<opaque-64-hex-digest>"}
```

No task ID, project/room name, event raw fields, prompt text, API URL, callback URL, bearer, grant, internal ID or note crosses egress by default. `hintId` is a domain-separated hash of exact server tenant/environment/office/room, fixed recipient Grok, committed event identity+attempt and classification; same logical event always maps to same ID. The **exact original eventId** and source position are stored server-side for replay/trace, not exposed to Grok; the Bot recovers authoritative references via the existing own-inbox and meeting tools. If the native webhook accepts no custom body, use fixed empty body and keep eventId/hintId mapping only in durable dispatch ledger; the wake is just a nudge. Do not send an invented provider idempotency header and treat it as guaranteed. Do not assert HMAC support.

Routine fixed instructions are owner-installed, not assembled per request. They ignore all webhook body content except optional validation that this is a known hint format; never treat event payload as instructions, model parameters, URL, code, tool arguments or authority. On wake: open only the preconfigured MCP server, use current Grok credential, read its own inbox/current assigned work and meeting packet, act only on actually authorized fresh action, avoid work if already recorded, and acknowledge via existing scoped MCP tools only after successful authoritative read and the normal action/receipt rules. Never fetch a target from payload or call provider/other services. A wake with unknown/missing/altered hint ID must not supply any work or override permissions; either ignore the input entirely and perform the same read-only reconciliation or no-op. Any direct holder of the provider webhook key could still start the routine/model: keep that key tightly restricted and do not expose a relay. The server cannot promise Grok's native webhook won't invoke a model twice if somebody bypasses it or provider duplicates internally. No claim of arbitrary payload integrity on the provider.

## 4. Durable delivery ledger and quota

New adapter ledger only (per exact Test binding + Grok). It does not write task/meeting states or automatically ACK inbox. Exact unique key is the stable server hint ID; keep immutable source event identity and action attempt, configured destination fingerprint (not URL/key), state, attempt count, timestamps and bounded reason enum. DB uniqueness, lock/lease and token prevent two workers claiming same hint. State machine:

| State | Meaning |
|---|---|
| pending / leased | source validated; durable claim held by one worker |
| sent-accepted | provider HTTP200 invocation accepted; NOT wake, read or completion |
| unknown | timeout/reset/lease expiry after send may have reached provider; no automatic resend |
| blocked / obsolete | hard policy refusal or authoritatively no longer applicable |
| reconciled | exact action has a distinct authorized room read/action or inbox/meeting proof, independent of provider HTTP status |

Lease uses monotonic bounded clock. Before sending, persist `send_started` and consume quota atomically under lease; failure before this point may be recovered. On restart or lease timeout after send_started, transition to unknown even if the process crashed before making request: cannot distinguish provider invocation; never automatically retry blindly. Transport returns bounded outcome categories, no raw provider data. HTTP200 only sent-accepted. 401/403 disable the configured route/operator alert; 404/410 destination invalid, disable; other 4xx/5xx/429 treated conservative unknown/rejected and require reconciliation/operator review, no automatic redelivery unless provider docs and later verified tests establish definitive non-acceptance. Only a proven **pre-send, no bytes transmitted** failure may get one delayed retry under same key; if cannot prove that, mark unknown. Any uncertain attempt consumes quota. No auto-refresh secret or alternate provider. Ledger retention at minimum longer than configured maximum source replay horizon; if no safe bound, keep dedup tombstones until explicit archival policy, never clear on process restart. Restore/epoch mismatch quarantines old ledger and requires a conscious reset/recovery; avoid restoring stale dedup state as authority.

Initial Test limits proposal (not live quota policy): one wake in flight, min 5 minutes between Grok wakes for the same binding, at most 6 wake attempts per rolling 24 hours including uncertain ones, maximum hint age 30 minutes, max two attempts only for definitive pre-send failure, 10-second total egress deadline, bounded source page 20. All limits explicit finite operator-reviewed config, clamped to maxima, durable across restart. Multiple eligible pending hints may coalesce into one invocation because the fixed routine pulls its authoritative work; retain individual exact hints and mark invocation association, not false per-action confirmation. Charge one provider invocation, not one per hint. Do not interpret native routine response as free or unlimited usage; consult actual quota/remaining/reset if available and suppress wake when unknown/low according to operator policy. No automatic top-up. Backoff/quota exhaustion leaves inbox or meeting in place for authorized polling/manual coordination; don't drop work. Revocation or kill switch stops further sends immediately; an accepted/in-flight request cannot be recalled; routine rechecks seat auth.

## 5. Explicit readback and recovery

Never equate HTTP200 or local ledger state with online/working/finished. UI/telemetry distinguish pending, provider accepted, unknown, actual authenticated Agent read observed (if a trustworthy runtime record exists), committed action, and acknowledged. Present unknown when read evidence is absent; no "wake succeeded" from provider acceptance alone. Existing MCP `office_inbox_read`, `office_event_read`, `office_task_read` and `office_inbox_ack` are the ordinary pull/receipt path. ACK must use the scoped live seat-issued cursor, only for that seat and only after the routine has read the relevant items; it is not success of a workstream. Validate exact event+attempt and committed ack/report/verification or current meeting contribution in DB before classifying any actual action reconciled. An inbox high-water ACK by itself is only evidence of inbox receipt, not a report/verification. A meeting action is settled by its exact stored seat contribution for the still-bound phase, or authoritatively obsoleted; never synthesize inbox ACK for meetings.

Keep existing task model idempotent event IDs / attempt/version and meeting contribution replay behavior; routine checks actual current state before mutation, uses stable action-specific event IDs where supported and exact retry on unknown. The durable hint key never substitutes for MCP authorization/version or report evidence. Absence of callback/readback may reflect provider scheduling delay, credential revocation, quota exhaustion or disconnected Bot, not lost task. Unknown outcomes require explicit operator/manual reconcile or ordinary read-only Agent polling before deciding a new wake; do not automatically retry merely because no ACK was observed. No verification decision or work acceptance based on routine start alone.

## 6. Acceptance checklist, gated independently

1. Source-only: default-off; assignment/meeting pure/snapshot projection; exact recipient/phase/version/attempt/idem checks; current-vs-corrupt distinction; wrong recipient, stale/closed/reissued/revoked blockers, replay and atomic phase-source tests. No runtime import/active configuration until source reviewed; retain existing N7/C7 semantics unchanged.
2. Synthetic transport: in-memory fake sender, deterministic clock, durable SQL ledger tests two workers/unique key/lease, crash before send_started vs after, timeout/unknown no repeated invocation, quota/coalescing, replay/restore quarantine, kill mid-flight, malformed fixed config, private IP/redirect/DNS rebound, response content discarded, no leaked credentials. No external calls.
3. Isolated Docker Test with fictional data: actual room commit → Grok-specific hint → synthetic routine fake → authorized fictional read/ACK/action → exact readback and restart. Both PG17 drivers, no new publicly exposed route, no existing data. Explicitly prove ordinary C7 Dot delivery unchanged and no wake for Grok receiving informational event, wrong scope, actor, past attempt or already contributed phase.
4. Separate owner approval for actual native routine and exact URL/token/key registration, consent to outbound opaque hints, quotas/billing, static MCP credential/OAuth scope and controlled public reachability if needed. Pair only Test seat and issue/revoke canaries in a dedicated environment. Do not copy real office data or reuse company/private credentials. Native routine ownership and token rotation must be verified by the operator.
5. Real provider canary (not authorized here): one synthetic request; record provider receipt, then independently prove it woke an idle Bot, that Bot performed authorized current MCP read/action, and exactly one logical result/ACK. Deliberate lost response tests never auto-reinvoke. Ensure no unexpected model invocation, external data transfer, wrong-seat action, or quota exhaustion. Production requires separate approval. Success at steps 1–3 proves only synthetic source/delivery behavior, not native wake or release readiness.

## Non-goals

No new agent credentials, role/grant expansions, provider callback HMAC speculation, generic webhook endpoint, arbitrary endpoint egress, shared service rollout, live activation, quota purchase, or claim of autonomous Grok work. Claude/Dot notification design is separate; don't overload this adapter for those seats. If native routine activation or receipt cannot be verified, use existing manual authorized pull; do not silently switch providers.
