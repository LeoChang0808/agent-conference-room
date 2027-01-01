# C7 review: real eligible Dot MCP Events, plus the Grok Bot webhook wake route (docs only)

Status: read-only review of the MCP Events code on `abf39a1` (G1 `office-mcp-events.mjs`, G2 `office-mcp-events-delivery.mjs`,
G3 `office-mcp-events-transport.mjs`, package I/K wiring, `ops/seat-test-runtime/events.mjs`) and C7's
`n7-workstream-notification-semantics.md`. No code change, live request, regrant, new provider, secret or email.

Sources read on 2027-01-01, read-only:
- OpenAI, [MCP Events](https://developers.openai.com/plugins/build/mcp-events.md), fetched again for the follow-up (the fetch tool
  served its copy stored on 2026-12-31 04:25 UTC, not a fresh live read).
- Grok, [Bot MCP](https://docs.grok.com/grok-bot/mcp) and [routine triggers](https://docs.grok.com/grok-bot/routine-triggers).
- Follow-up: `docs/n8-grok-bot-routine-wake-proposal.md` on the pushed docs head `5c23295` is the canonical Grok design;
  section 4 defers to it.

**Unverified:** anything marked *unverified* below isn't settled by those pages or by a real run. Account or workspace
eligibility, and whether ChatGPT actually wakes Dot from an event, are unverified. So are whether Grok's webhook starts a
useful run and what the current quota is. The only callback proven so far is the synthetic one in the isolated Docker
fixture.

## 1. What the OpenAI page requires, and where C7 stands

| Requirement (OpenAI page) | Current code | Verdict |
|---|---|---|
| Eligible ChatGPT conversations (web or desktop, cloud tasks), dots; workspace plugin and event-task controls; Work Cloud on desktop | Nothing to implement server-side | **Unverified** for Leo's accounts and workspace |
| Streamable HTTP `initialize`, or MCP 2.0 `2026-07-28` with `server/discover` | Gateway negotiates `2025-06-18` or `2025-11-25` over `initialize`; no `server/discover` | The page accepts either path, so `initialize` is enough and 2.0 is optional. Whether ChatGPT accepts those two version strings is **unverified** |
| Advertise `events`; `events/list`, `events/subscribe`, `events/unsubscribe` on the same authenticated endpoint; pagination | Yes, single page; result field `events` | Meets it: the page's example result puts the definitions in `result.events` |
| Return only events the account may discover; check authorization for event and arguments | Dot seat only, scope `office.inbox:read`, live authority plus exact-credential recheck | Meets it. There's no dedicated events scope (see 4) |
| `whsec_` secret decoding to 24 to 64 bytes | Yes; sealed with AES-256-GCM bound to the subscription ID; never returned or logged | Meets it |
| Deterministic subscription ID from principal, URL, name and canonical arguments; idempotent create | Yes (`sub_` + SHA-256), owner is the room's Dot seat, not a token | Meets it |
| Signed verification with `type: "verification"`, fresh single-use challenge, unique `webhook-id`, `X-MCP-Subscription-Id`; 2xx echoing the challenge, constant-time compare; bounded cache; `-32015` with `data.reason` | Yes: 256-bit challenge, `vrf_` ID, signed, constant-time compare, cache keyed by owner, URL and secret (10 minutes in the Test runtime), fixed reason set | Meets it: the page's example response is the JSON body `{"challenge": "…"}` (no content type stated). The verifier needs a JSON object whose `challenge` field matches; other fields beside it are accepted, which the page doesn't forbid |
| HTTPS only; resolve at connection time, connect to the validated IP with the hostname kept for TLS; block non-public addresses; no redirects, no proxies; same rules for verification and delivery; no credentials or fragments | Yes: DNS names only, port 443, every answer must be public (IANA special-purpose v4 and v6, NAT64, 6to4, Teredo, mapped, 2000::/3 only), pinned first answer, `remoteAddress` rechecked after connect, TLS 1.2+ with system CA, no proxy variables read, 3xx is an error | Meets it in code. Only the synthetic callback has run; the real transport and resolver have never reached the internet (see 3) |
| Standard Webhooks: `webhook-id` = `eventId`, `webhook-timestamp`, `v1,` HMAC-SHA256 over `id.timestamp.body`, exact bytes, both keys during rotation | Yes, checked against the Standard Webhooks test vector; rotation keeps the old key for `rotationMs` | Meets it. The receiver's timestamp tolerance isn't specified (receiver side) |
| Payload `eventId`, `name`, `timestamp`, `data`, `cursor`; one event per request; at most 262144 bytes | Yes; `data` is only `taskId` and `officeEventId`; oversized is refused locally | Meets it |
| 2xx is receipt; bounded exponential retries; same `eventId`, new timestamp and signature; no retry on 410 or 413; duplicates and reordering possible | Yes; 410 also suspends the subscription until refresh; 413 is final; durable leases; duplicates only on lease expiry | Meets it. `Retry-After` is ignored (gap, minor) |
| Refresh before `refreshBefore` with the last cursor; `ttlMs` rules; `ttlMs: null` only when granting no expiry; stop at expiry; replay with cursor or `truncated: true`; recheck access for the lifetime | `null` isn't granted (non-null `refreshBefore` returned, which the page allows); per-delivery authority recheck; epoch and generation fence. **Baseline `abf39a1` did not meet the cursor rule:** each envelope carried its own event's seq, so while an earlier event waited for a retry, a later accepted one told ChatGPT to resume past it | Met only with the fix: `c5bfe35` signs each envelope with the committed frontier (tests: out-of-order retry, concurrent in-flight send, refresh, restart, bounded scan) |
| Unsubscribe by `name`, `arguments`, `url`; idempotent; authorized | Yes, with the exact-credential recheck inside the owner transaction | Meets it |
| Subscriptions owned by the authenticated principal; user-authored text is data; no model instructions in payloads | Owner key includes tenant, room and Dot seat; payload carries IDs only | Meets it |

## 1a. Source fixes since this review (evidence, source only, default off)

The table above describes `abf39a1` plus these commits, not `abf39a1` alone. Each was reviewed and tested separately; none
is live.
- `c5bfe35`: envelope cursor is the committed ack frontier (the baseline violated the cursor rule, see the table).
- `53166c1`: the exact committed attempt is bound into the report check and the source identity, so a rework attempt that
  reuses an event id is notified.
- `0156b1a`, `596a1be`, `59b8af6`: a damaged, rewired or falsy source pointer, or a damaged lower-attempt record, is refused
  as `source_damaged` instead of read as a duplicate or absence.
- `b53d7c5`, `5239a76`: the default-off sealed callback URL mode (blocker 3 below, once enabled) and the checks before any
  verification traffic: exact credential and kill switch before the challenge and after its DNS pin, and an existing
  record that doesn't open in the current mode is refused before any lookup or challenge.

## 2. Gaps to close before any real provider step

Follow-up corrections: the page settles two items the first version listed as gaps. Its `events/list` example uses
`result.events`, and its verification example echoes `{"challenge": "…"}` as JSON, so the current code already matches both
and no change is proposed for either. The rest is split into blockers (must be settled before a real callback) and optional
items. Each fix is small, needs its own review, and none widens scope or adds a migration.

**Blockers before any real provider step:**
1. **Egress containment:** the real transport needs outbound public HTTPS 443 to arbitrary hosts. A Docker egress bridge is
   not proof that the process can't reach the host, the home LAN, metadata or IPv6 local ranges. Before any real callback,
   choose one:
   - independently tested target-only outbound controls, or
   - a dedicated narrow relay.

   Either way: no exposed host port, no WARP or private-range routes, and no claim of containment until the negative tests
   in 3 pass. If the only egress is an HTTP proxy, the design needs CONNECT to the pinned IP with TLS kept end to end; that's
   a separate design, not a config change.
2. **Eligibility and version acceptance (unverified):** the account or workspace must be eligible (cloud tasks, dots,
   workspace controls, Work Cloud on desktop), and ChatGPT must accept one of the gateway's protocol versions over
   `initialize`. Only an approved real verification can settle both.
3. **Callback URL at rest:** in the default test-only mode the URL (its path and query may carry ChatGPT's own routing token,
   unverified) is stored in plain text in `sub:` records; it's never logged or returned. The sealed mode (`b53d7c5`) stores
   it only encrypted. Remaining step: a real callback must run with `callbackUrlMode: "sealed"`, which needs its own approval.

**Optional (not blockers):**
4. **MCP 2.0 `server/discover`:** the page accepts Streamable HTTP with `initialize` as an alternative, so 2.0 is a later
   option, not a requirement.
5. **Dedicated subscribe scope:** subscriptions reuse `office.inbox:read` on the Dot seat only. A separate
   `office.events:subscribe` scope would change P1 seat permissions, so it needs its own approval; not proposed now.
6. **Callback host allowlist (unverified):** the page publishes no ChatGPT callback domain. After one approved real
   verification, an operator-set host suffix could be added on top of the public-address rules, never instead of them.
7. **`Retry-After`:** honour it for 429 and 503, capped by `maxBackoffMs`, still within `maxAttempts`.
8. **Record retention:** `dlv:` and `evt:` records grow without a bound beyond `maxReplayEvents`; add bounded retention.
9. **C7 follow-on topic:** `office.completion.ready` stays a committed-report hint only. The action-ready topic in
   `n7-workstream-notification-semantics.md` is still a design that needs its own review, with no extra seats by default.

## 3. Proposed tests (offline unless marked; none run in this change)

- **Verification:** the documented echo `{"challenge": "…"}` accepted, with and without a JSON content type, and with extra
  fields beside it (accepted today; the page doesn't require refusing them); a plain-text echo and a wrong-case field name
  refused; replayed challenge refused;
  challenge from another subscription refused; slow, oversized, 3xx, non-2xx and TLS-name-mismatch answers each map to a
  fixed reason with nothing stored.
- **Address and rebinding:** a resolver that returns public then private on the second lookup (the check happens per
  connection, so the second attempt is refused); mixed answers; every blocked v4 and v6 range; `remoteAddress` differing from
  the pin; IPv4-mapped and NAT64 forms of the metadata address `169.254.169.254`.
- **Redirects and proxies:** 301, 302, 307 and 308 with `Location` to a public and to a private host are never followed;
  proxy variables set in the process have no effect.
- **Signing:** Standard Webhooks vectors; rotation dual signatures; a signature over re-serialized bytes never matches.
- **Subscription and refresh:** canonical-argument idempotency; refresh keeps the epoch; new secret triggers a new
  verification; expiry stops delivery; a cursor from another epoch returns `truncated: true`; `ttlMs: null` gets a non-null
  `refreshBefore`.
- **Retry and replay:** the same `eventId` over retries with new timestamps; no retry on 410 and 413; `Retry-After` (after
  optional item 7); a lost ACK produces exactly one duplicate with the same `webhook-id`.
- **Privacy:** the callback body holds only the two IDs; logs and stats contain no URL, secret, body or ID; the callback URL
  is sealed at rest (after blocker 3).
- **Per-seat scopes:** Claude, Grok, a revoked Dot bearer and a reissued Dot bearer each refused at subscribe, at
  unsubscribe and at delivery.
- **Egress containment (isolated, approved fixture only):** from the delivery process, connections to RFC 1918 ranges, the
  Docker host gateway, the home LAN router address, `169.254.169.254`, IPv6 ULA and link-local all fail at the network
  layer, not only in the guard; one approved public test host succeeds. These are the negative tests Leo asked for.
- **Real run (only after Leo's approval, one at a time):** one verification from the actual ChatGPT workspace; one
  delivered event; Dot then reads its inbox with its own credential and takes the next step. A 2xx or an app notification
  alone is not proof of a wake.

## 4. Grok Bot: a separate webhook wake route (design only)

The canonical design is `docs/n8-grok-bot-routine-wake-proposal.md` on `5c23295`. This section only records how it relates to
C7 and corrects the first version of this review where it differed.

What Grok's official pages say:
- **MCP:** Grok Bot's MCP page lists MCP subscriptions and Events as not yet supported ("planned post-beta"). So Dot's MCP
  Events route doesn't apply to Grok, and C7's `office.completion.ready` must not be reused as Grok's wake.
- **Routine webhook:** a native Webhook trigger takes a POST to the routine's URL with `Authorization: Bearer <key>`.
- **HTTP 200 (corrected):** `200` means only that the webhook request was accepted. If the routine's configured filter
  doesn't match the request, no run starts. A run is shown only by a distinct run ID in the routine's history, which keeps
  20 records, and even that is a started run, not completed work.
- **Not stated:** HMAC signing, deduplication, replay protection, delivery queries, retries other than for rate limits, key
  rotation and body size. None of these is assumed.

How the route works, per the canonical proposal:
- **Nudge only:** the outbound body carries no secrets, task IDs, room names or text, only the canonical opaque hint
  (`{"schema":"ai-office.grok-wake.v1","hintId":"<opaque digest>"}`, or an empty body if the routine takes none). The
  routine's owner-installed instruction ignores the body as instructions and has Grok pull its own inbox and meeting packet
  with its existing scoped credential.
- **No invented HMAC and no automated retries:** a timeout or anything after the send started is `unknown` and is never
  resent automatically. Only a proven pre-send failure with no bytes transmitted may get one delayed retry under the same
  key.
- **Dedup, ledger and quota:** one durable ledger row per stable server hint ID, with the state machine, quota and
  coalescing in the canonical proposal (section 4). The first version's "10 per hour" example is withdrawn in favour of its
  limits.
- **Live proof (not authorized here):** only after separate authorization, one matched and one non-matched harmless control
  request. For each, record the HTTP receipt, then check routine history for a distinct run ID, captured promptly because
  only 20 are retained. The matched case must show the actual Office task read, the exact attempt, the committed report or
  action and the ACK; the control must show no run and no Office action. HTTP 200 alone proves neither.
- **Approvals:** creating the routine, obtaining its key, and any real request are each Leo's separate step. Nothing here
  creates, obtains or calls anything.

## 5. Claude Duet

Claude Duet's official help documents scheduled and interval routines and check-ins, and no direct external webhook. So the
Claude seat wakes only by its own scheduled pull of its inbox. (Not re-fetched for this review.) Claude Code's cloud
automation is a different product and isn't a Duet wake route; don't describe it as one.

## 6. Summary of routes

| Seat | Route | Status |
|---|---|---|
| Dot (ChatGPT) | MCP Events webhook, ChatGPT subscribes to Office | Code complete offline and in the synthetic Docker fixture; real eligibility, transport, egress and wake unverified |
| Grok Bot | Native routine webhook, Office POSTs an opaque hint with a bearer key | Design only (canonical: `n8-grok-bot-routine-wake-proposal.md`) |
| Claude (Duet) | Scheduled pull of its own inbox | No push route in Duet's official help |


## Independent offline acceptance (final source series)

On 2027-01-01, the final seven source commits above were independently reconstructed. The exact source-only event fixture passed Node 131 tests (one archive-history gate, zero failures), and the complete PostgreSQL 17 fixture passed 191 tests on each of two drivers (one archive-history gate each, zero failures). Independent negatives covered pending cursor/frontier, repeated event IDs across attempts, damaged source references, falsy pointers, malformed lower attempts, and the sealed-mode legacy refresh with no DNS, challenge or cache write. The full combined product harness passed 10/10 per PostgreSQL driver with fictional seats and signed synthetic callbacks. The combined full Node and operations suites recorded 766 and 155 passes respectively, one gated check each, zero failures. No actual provider callback, grant, public ingress, credential migration, live service, or Production activation is asserted.
