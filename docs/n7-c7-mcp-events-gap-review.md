# C7 review: real eligible Dot MCP Events, plus the Grok Bot webhook wake route (docs only)

Status: read-only review of the MCP Events code on `abf39a1` (G1 `office-mcp-events.mjs`, G2 `office-mcp-events-delivery.mjs`,
G3 `office-mcp-events-transport.mjs`, package I/K wiring, `ops/seat-test-runtime/events.mjs`) and C7's
`n7-workstream-notification-semantics.md`. No code change, live request, regrant, new provider, secret or email.

Sources read on 2027-01-01, read-only:
- OpenAI, [MCP Events](https://developers.openai.com/plugins/build/mcp-events.md) (the fetch tool served a copy stored on 2026-12-31).
- Grok, [Bot MCP](https://docs.grok.com/grok-bot/mcp) and [routine triggers](https://docs.grok.com/grok-bot/routine-triggers).

**Unverified:** anything marked *unverified* below isn't settled by those pages or by a real run. Account or workspace
eligibility, and whether ChatGPT actually wakes Dot from an event, are unverified. So are whether Grok's webhook starts a
useful run and what the current quota is. The only callback proven so far is the synthetic one in the isolated Docker
fixture.

## 1. What the OpenAI page requires, and where C7 stands

| Requirement (OpenAI page) | Current code | Verdict |
|---|---|---|
| Eligible ChatGPT conversations (web or desktop, cloud tasks), dots; workspace plugin and event-task controls; Work Cloud on desktop | Nothing to implement server-side | **Unverified** for Leo's accounts and workspace |
| Streamable HTTP `initialize`, or MCP 2.0 `2026-07-28` with `server/discover` | Gateway negotiates `2025-06-18` or `2025-11-25`; no `server/discover` | Works only if ChatGPT accepts one of those versions (**unverified**). 2.0 discovery is a gap |
| Advertise `events`; `events/list`, `events/subscribe`, `events/unsubscribe` on the same authenticated endpoint; pagination | Yes, single page; list's outer field named `events` | Outer field name **unverified** (G1 notes the page didn't show it) |
| Return only events the account may discover; check authorization for event and arguments | Dot seat only, scope `office.inbox:read`, live authority plus exact-credential recheck | Meets it. There's no dedicated events scope (see 4) |
| `whsec_` secret decoding to 24 to 64 bytes | Yes; sealed with AES-256-GCM bound to the subscription ID; never returned or logged | Meets it |
| Deterministic subscription ID from principal, URL, name and canonical arguments; idempotent create | Yes (`sub_` + SHA-256), owner is the room's Dot seat, not a token | Meets it |
| Signed verification with `type: "verification"`, fresh single-use challenge, unique `webhook-id`, `X-MCP-Subscription-Id`; 2xx echoing the challenge, constant-time compare; bounded cache; `-32015` with `data.reason` | Yes: 256-bit challenge, `vrf_` ID, signed, constant-time compare, cache keyed by owner, URL and secret (10 minutes in the Test runtime), fixed reason set | The echo format is assumed to be a JSON body `{"challenge": …}`; a plain-text echo fails closed (**unverified** which one ChatGPT sends) |
| HTTPS only; resolve at connection time, connect to the validated IP with the hostname kept for TLS; block non-public addresses; no redirects, no proxies; same rules for verification and delivery; no credentials or fragments | Yes: DNS names only, port 443, every answer must be public (IANA special-purpose v4 and v6, NAT64, 6to4, Teredo, mapped, 2000::/3 only), pinned first answer, `remoteAddress` rechecked after connect, TLS 1.2+ with system CA, no proxy variables read, 3xx is an error | Meets it in code. Only the synthetic callback has run; the real transport and resolver have never reached the internet (see 3) |
| Standard Webhooks: `webhook-id` = `eventId`, `webhook-timestamp`, `v1,` HMAC-SHA256 over `id.timestamp.body`, exact bytes, both keys during rotation | Yes, checked against the Standard Webhooks test vector; rotation keeps the old key for `rotationMs` | Meets it. The receiver's timestamp tolerance isn't specified (receiver side) |
| Payload `eventId`, `name`, `timestamp`, `data`, `cursor`; one event per request; at most 262144 bytes | Yes; `data` is only `taskId` and `officeEventId`; oversized is refused locally | Meets it |
| 2xx is receipt; bounded exponential retries; same `eventId`, new timestamp and signature; no retry on 410 or 413; duplicates and reordering possible | Yes; 410 also suspends the subscription until refresh; 413 is final; durable leases; duplicates only on lease expiry | Meets it. `Retry-After` is ignored (gap, minor) |
| Refresh before `refreshBefore` with the last cursor; `ttlMs` rules; `ttlMs: null` only when granting no expiry; stop at expiry; replay with cursor or `truncated: true`; recheck access for the lifetime | Yes; `null` isn't granted (non-null `refreshBefore` returned, which the page allows); per-delivery authority recheck; epoch and generation fence | Meets it |
| Unsubscribe by `name`, `arguments`, `url`; idempotent; authorized | Yes, with the exact-credential recheck inside the owner transaction | Meets it |
| Subscriptions owned by the authenticated principal; user-authored text is data; no model instructions in payloads | Owner key includes tenant, room and Dot seat; payload carries IDs only | Meets it |

## 2. Gaps to close before any real provider step

Each fix below is small and source-only, and needs its own review. None of them is a reason to widen scope.

1. **Verification echo format (unverified):** confirm from a real ChatGPT verification, or from the OpenAI example code, whether
   the callback echoes JSON `{"challenge": …}` or the raw challenge. Until then keep the strict JSON form (fail closed).
   Proposal: accept exactly one documented form, never both by guesswork.
2. **`events/list` result field (unverified):** confirm the outer field name; keep `events` until then.
3. **MCP 2.0 `server/discover`:** not implemented. Only needed if ChatGPT uses `2026-07-28` without `initialize` (unverified).
4. **Per-seat scope:** subscriptions reuse `office.inbox:read`. Proposal: a dedicated `office.events:subscribe` scope on the
   Dot seat only, which changes P1 seat permissions and needs Leo's approval. Claude and Grok stay refused, as the Docker
   acceptance already showed for Claude.
5. **Callback URL at rest:** the URL (path and query may carry ChatGPT's own routing token, unverified) is stored in plain
   text in `sub:` records. It's never logged or returned. Proposal: treat it as secret-equivalent: seal it with the
   existing secret box, or at least keep it out of any backup or export that is readable by anyone but the operator.
6. **Callback host allowlist (unverified):** the page publishes no ChatGPT callback domain, so any public HTTPS host passes.
   Proposal: after one approved real verification, pin the observed host suffix in an operator-set allowlist, in addition
   to the public-address rules, never instead of them.
7. **`Retry-After`:** honour it for 429 and 503, capped by `maxBackoffMs`, still within `maxAttempts`.
8. **Record cleanup:** `dlv:` and `evt:` records grow without a bound beyond `maxReplayEvents`; add bounded retention.
9. **Egress containment (Leo's rule):** the real transport needs outbound public HTTPS 443 to arbitrary hosts. A Docker
   egress bridge is not proof that the process can't reach the home LAN or host. Before any real callback, choose one:
   - independently tested target-only outbound controls, or
   - a dedicated narrow relay.

   Either way: no exposed host port, no WARP or private-range routes, and no claim of containment until the negative tests
   in 3 pass. If the only egress is an HTTP proxy, the design needs CONNECT to the pinned IP with TLS kept end to end; that's
   a separate design, not a config change.
10. **Follow-on topic (C7):** `office.completion.ready` stays a committed-report hint only. The proposed action-ready topic
    in `n7-workstream-notification-semantics.md` is still a design; it needs its own review and no extra seats by default.

## 3. Proposed tests (offline unless marked; none run in this change)

- **Verification:** real ChatGPT-shaped fixtures for the echo once the format is confirmed; replayed challenge refused;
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
  fix 7); a lost ACK produces exactly one duplicate with the same `webhook-id`.
- **Privacy:** the callback body holds only the two IDs; logs and stats contain no URL, secret, body or ID; the callback URL
  is sealed at rest (after fix 5).
- **Per-seat scopes:** Claude, Grok, a revoked Dot bearer and a reissued Dot bearer each refused at subscribe, at
  unsubscribe and at delivery.
- **Egress containment (isolated, approved fixture only):** from the delivery process, connections to RFC 1918 ranges, the
  Docker host gateway, the home LAN router address, `169.254.169.254`, IPv6 ULA and link-local all fail at the network
  layer, not only in the guard; one approved public test host succeeds. These are the negative tests Leo asked for.
- **Real run (only after Leo's approval, one at a time):** one verification from the actual ChatGPT workspace; one
  delivered event; Dot then reads its inbox with its own credential and takes the next step. A 2xx or an app notification
  alone is not proof of a wake.

## 4. Grok Bot: a separate webhook wake route (design only)

Grok Bot doesn't support MCP Events yet (its MCP page says subscriptions are "planned post-beta"). Its routine triggers page
documents a native **Webhook** trigger instead. That makes it a different route from Dot's: Office sends one POST, instead
of ChatGPT subscribing.

What the Grok pages say:
- **Request:** POST to the routine's URL with `Authorization: Bearer <key>`. The body is optional JSON, which the Bot receives
  with the routine's instruction.
- **Response:** `200` means the routine accepted the request and started a run, unless the routine's narrowing (body and
  headers) didn't match. It doesn't mean the run finished. Any other response means no run started.
- **Limits:** 200 runs per hour per routine, 300 per hour per account. A run over either limit fails with "Automation run rate
  limit exceeded" and isn't retried.
- **Not stated:** HMAC signing, deduplication, retries other than for rate limits, key rotation, body size, the URL's host and
  plan eligibility. Treat all of these as unverified.

Proposed shape (nothing created, no key obtained, no webhook called):
- **Trigger:** only a committed inbox item addressed to Grok (for example a designated-verifier report), the same committed
  proof as the emitter. Never a report alias or inferred presence.
- **Body:** fixed and minimal: an opaque event ID, task ID and event ID, and a fixed action class. No evidence, prompt text,
  grant or bearer. The routine's instruction tells Grok to read its own inbox with its existing scoped credential. The body is
  data, not instructions.
- **Dedup:** one durable record per exact source (tenant, room, Grok seat, source event, attempt) is written before the POST.
  A replay of the same source never sends twice.
- **ACK and outcome-unknown:** `200` marks the record `accepted` (a run started, not completed). Any other status marks it
  `refused` with a fixed reason. A timeout or connection loss after the request may have been sent marks it
  `outcome_unknown` and is **not** retried automatically, because Grok documents no dedup and a retry could start a second
  run. Grok's next pull of its inbox covers the gap.
- **Quota gate:** a local cap well under Grok's limits (for example 10 per hour per room), checked in the same transaction
  as the dedup record. Over the cap, don't send, and record `quota_deferred`. Never spend a paid overage.
- **Destination:** the same pinned HTTPS transport and public-address guard as G3, no redirects, no proxy. The exact URL host
  is operator-set once and must match.
- **Key handling:** the bearer key is a secret Office holds. Store it sealed, in core only, in an owner-only read-only file,
  never in env, logs, stats or task records. Rotation and revocation are manual (unverified in Grok's docs).
- **Kill switch and authority:** the same kill switch, plus a live check that Grok's seat is still active and the inbox item is
  still current, just before the POST.
- **Approval gates:** creating the routine, obtaining its key and the first real invocation are each Leo's explicit step.
  The first real run is one bounded, event-specific call with dedup, ACK and the quota gate in place.

Proposed offline tests: dedup under concurrent emits; `200` versus each non-200; timeout after write gives
`outcome_unknown` with no retry; quota deferral; a redirect refused; the key never appears in logs, stats or records; the
body holds only the fixed fields; the kill switch and a revoked seat each stop the send.

## 5. Claude Duet

Per Leo's reading of Claude Duet's official help (not re-read for this review), Duet documents scheduled and interval routines and check-ins, not a direct external webhook. So the Claude seat
wakes only by its own scheduled pull of its inbox. Claude Code's cloud automation is a different product and isn't a Duet
wake route; don't describe it as one.

## 6. Summary of routes

| Seat | Route | Status |
|---|---|---|
| Dot (ChatGPT) | MCP Events webhook, ChatGPT subscribes to Office | Code complete offline and in the synthetic Docker fixture; real eligibility, transport, egress and wake unverified |
| Grok Bot | Native routine webhook, Office POSTs with a bearer key | Design only (section 4) |
| Claude (Duet) | Scheduled pull of its own inbox | No push route documented |
