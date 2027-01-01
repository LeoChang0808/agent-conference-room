# N7-EXT-C: Cloudflare Worker + Workers VPC single-service ingress (design only, v5: aligned with the C2.2 source)

Status: proposed, design only. v1 on `e790a36`; v2 (this text) on `abf39a1` corrects the provider facts from official
documentation Leo pointed to, drops the containment claim until negative tests exist, adds Grok Bot's webhook routine as
a separate wake route, and aligns limits with session A's relay (`n7-ext-a-https-edge-transport-e790a36.patch`). Nothing here was provisioned, installed, registered, deployed or
tested live: no Cloudflare account was opened, no Worker, VPC Service, tunnel, token, route, DNS record, certificate or
OAuth registration exists, and no money was spent. Zero secrets. This refines option A of
`docs/n7-external-connector-ingress-adr.md`; the edge-side private HTTPS-to-Unix transport is session A's design, and
this document stops at the interface it expects from that transport (section 4). Norton quarantined ngrok: it is not
part of any path here and must not be restored.

## 1. Summary

```
provider cloud (Dot / Claude Duet / Grok Bot)
   │ public HTTPS (Cloudflare certificate, approved hostname)
   ▼
Worker "ai-office-ingress"  ── the only public surface; fixed route table, header and body limits, no storage, no secret
   │ env.EDGE.fetch(...)  (Workers VPC Service binding; the Worker cannot name any other destination)
   ▼
VPC Service "ai-office-edge-ingress"  (type http, https_port only, verify_full, private CA, client certificate)
   │ Cloudflare network → dedicated remotely-managed tunnel (outbound from home, QUIC/7844)
   ▼
cloudflared (home) ── outbound limited to Cloudflare by tested egress controls (section 3.3; not proven yet)
   │ HTTPS, mTLS, internal name only, no host port
   ▼
session A's private HTTPS adapter ──(Unix socket 0600)──► existing connector edge (gateway, OAuth front, default off, kill file)
   │ signed edge link (existing, package M)
   ▼
home core + PostgreSQL (sole authority: seats, grants, room, idempotency, events)
```

What changes compared with the README's direct tunnel ingress (`service: unix:/run/connector-edge/edge.sock`): a
Worker sits in front and drops everything outside the edge's exact route table before it reaches the home tunnel;
the tunnel has no public hostname or ingress rule of its own; and because a VPC Service targets a host and port, not
a Unix socket (section 2), one private TCP hop inside the home Docker networks is added, which session A designs.

The Worker decides nothing about identity. It holds no credential, grants nothing and stores nothing. The edge's OAuth
front and per-seat bearers, and core's checks, stay exactly as they are.

## 2. Platform facts this design rests on (public Cloudflare docs, read 2027-01-01)

| Fact | Consequence here | Source |
|---|---|---|
| Workers VPC is **beta**; "Features and APIs may change before general availability." Available on Free and Paid plans; free during beta, standard Workers pricing for requests and CPU. | Pin behavior in tests; re-check before each gate. After-beta price is not published. | [overview], [pricing] |
| A **VPC Service** binds a Worker to **one host and port** in the private network, reached through a Cloudflare Tunnel; a **VPC Network** binds a whole tunnel/virtual network and the runtime URL picks the destination. | Use one VPC Service only. Never bind a VPC Network (it is a general proxy to everything the tunnel reaches). | [overview], [vpc-services] |
| VPC Service host is a hostname or IPv4/IPv6; **Unix sockets are not mentioned**. | The existing edge socket cannot be the VPC target; a private TCP listener (session A) is required. | [vpc-services], [tunnel] |
| "The host provided in the `fetch()` operation is not used to route requests"; it sets the `Host` header, and for https also the SNI. "The port provided in the `fetch()` operation is ignored." | The Worker cannot redirect the request elsewhere by changing the URL; Host and SNI are whatever the Worker's fixed URL says. | [vpc-services] |
| `https` scheme: the tunnel verifies the origin certificate; `verify_full` (default) checks chain and hostname; an uploaded custom CA is allowed; a client certificate (mTLS) can be presented to the origin; on mismatch "the connection fails instead of falling back". Setting only `https_port` enforces https. | Tunnel → adapter is TLS with a private CA, verify_full, plus a client certificate so only this tunnel can call the adapter. | [vpc-services] |
| Ingress rules "are not required for Workers VPC as routing is handled by the VPC Service configuration"; remotely-managed tunnel recommended; cloudflared 2025.7.0+ with QUIC; replicas are for availability only. | The tunnel carries no public hostname and no ingress rule. | [tunnel] |
| Roles: creating a VPC Service needs Connectivity Directory Admin; binding an existing one needs Connectivity Directory Bind. | Whoever deploys the Worker needs Bind only. Admin is a one-time operator step. | [tunnel] |
| Workers limits: Free 10 ms CPU per request (excludes network wait), 100,000 requests/day then error 1027; no wall-clock limit while the client stays connected; 100 MB body; 6 simultaneous outgoing connections waiting for headers. | A pass-through Worker fits Free CPU. The daily cap is a hard availability ceiling (and a cost ceiling). | [limits] |
| Rate Limiting binding: approximate, per Cloudflare location, period 10 or 60 s, any string key. | Useful as a coarse shield only; real limits stay in the edge and core. | [ratelimit] |

**Not confirmed from the docs** (must be checked in the read-only feasibility step, section 10): whether the request
path and all request headers are forwarded unchanged through a VPC Service `fetch` (only Host is documented); whether
streamed (SSE) responses pass through unbuffered; how a VPC Service behaves when the tunnel is down beyond "fetch()
will throw"; whether the Rate Limiting binding is on the Free plan; Cloudflare Tunnel pricing; the exact post-beta terms;
whether a VPC Service can be restricted from targets other than its configured one if an Admin edits it.

## 3. Components

### 3.1 Worker `ai-office-ingress` (the only public surface)

- **Hostname:** one approved hostname. Either the account's `*.workers.dev` name or an approved custom domain; no
  wildcard, no second route. The edge's `CONNECTOR_EDGE_PUBLIC_HOST` is set to exactly this name, so the OAuth issuer
  and resource (`https://<host>`, `https://<host>/mcp`) match what providers see.
- **Bindings:** exactly one VPC Service binding (`EDGE`), optionally one Rate Limiting binding, one plain variable
  `INGRESS_ENABLED`. No KV, D1, R2, Durable Object, Queue, service binding, VPC Network, secret or environment secret.
- **Route table** (identical to the edge's, asserted by a test that reads `EDGE_PATHS` and the gateway's method rules):

  | Path | Methods | Content type in |
  |---|---|---|
  | `/mcp` | POST, DELETE | `application/json` (POST) |
  | `/.well-known/oauth-protected-resource/mcp` | GET | none |
  | `/.well-known/oauth-authorization-server` | GET | none |
  | `/authorize` | GET (query allowed), POST | `application/x-www-form-urlencoded` (POST) |
  | `/token` | POST | `application/x-www-form-urlencoded` |

  Anything else: 404 (unknown path) or 405 (known path, other method, with `Allow`) from the Worker itself, without a
  subrequest. A query string (even a bare `?`) is refused except on `GET /authorize`, as the edge does. GET `/mcp`
  answers 405 at the Worker (the gateway refuses SSE GET today: `sse_unresolved`). The OAuth paths exist only with
  `INGRESS_OAUTH="true"`.
- **Path normalization (limit of what the Worker can see):** WHATWG URL parsing, which builds `request.url`, removes dot
  segments and turns backslashes into slashes before Worker code runs (in Node; assumed for Workers, not confirmed). The
  Worker refuses a raw path that differs from the parsed one or has empty segments, dot segments, percent-encoding,
  other characters or a fragment, but only where the runtime leaves the raw path visible; it cannot prove exact raw
  rejection. How Cloudflare normalizes before the Worker must be confirmed in the feasibility step. The edge checks the
  exact path again behind the tunnel.
- **URL and query bounds:** the whole URL at most 4,096 characters (400), the `GET /authorize` query at most 2,048
  characters (414); both refused before any subrequest.
- **Headers in:** forward only the headers session A's relay forwards (`content-type`, `content-length`, `accept`,
  `authorization`, `mcp-session-id`, `mcp-protocol-version`; Host is set by the Worker's fixed URL), a subset of the
  gateway's `ALLOWED_HEADERS`; each value at most 4,096 characters. Refuse (400) a comma-joined, so duplicated,
  `authorization`, `content-length`, `content-type`, `mcp-session-id`, `mcp-protocol-version` or `host`; any hop-by-hop or
  proxy header (`transfer-encoding`, `upgrade`, `te`, `trailer`, `keep-alive`, `proxy-connection`,
  `proxy-authorization`); and any `connection` value other than `keep-alive`/`close`, so no header (Authorization
  included) can be nominated as hop-by-hop. Drop every other header, including `cookie`, all `x-forwarded-*`, `forwarded`, `via`,
  `x-real-ip`, `true-client-ip` and every `cf-*` header the client sent. The Worker adds none of the forwarded headers:
  the adapter sets `x-forwarded-proto` itself after its own TLS (section 4), so no value from the internet can become it.
- **Body:** `content-length` required on POST and at most 16,384 bytes (the edge listener's own limit, as A's relay
  uses; v1 said 64 KiB, the gateway's inner limit, which the edge would refuse first); the Worker reads the body itself
  and refuses a body longer (413) or shorter than declared (400); a missing or malformed length is 411. No body on GET
  or DELETE, with or without a `content-length` other than `0` (400).
- **One deadline for the whole request:** 15 s covering reading the request, the binding call and reading the answer.
  It holds even when the binding or a stream ignores `AbortSignal`: at the deadline the Worker first sets an
  irrevocable expired state, then aborts the binding call, cancels open readers without waiting for the cancel to
  settle, and answers at once (see the status table). Every read result, the point after admission and the point just
  before the binding call check that state, so no binding call is ever made after a 408 (even when a cancel makes a
  pending read settle), no read result is used after the deadline, and a binding answer that arrives after the 502 has
  its body cancelled unread, without waiting, and left unlocked.
- **Response:** buffered and bounded at 262,144 bytes (as A's relay). The gateway answers JSON and refuses `GET /mcp`
  streams today, so nothing is streamed through; an over-long answer is never cut and forwarded (status table).
- **Headers out:** pass the edge's status and body unchanged; pass only the relay's list (`content-type`,
  `cache-control`, `pragma`, `mcp-session-id`, `www-authenticate`, `allow`, `location`, `content-security-policy`,
  `x-content-type-options`, `x-frame-options`, `referrer-policy`), `location` only on the one allowed redirect; always
  `cache-control: no-store`, and `x-content-type-options: nosniff` if missing. No `server`, no timing detail. Never
  rewrite `location` or the authorize page.
- **Kill switch:** unless `INGRESS_ENABLED` is exactly `"true"`, every request gets 503 with no subrequest.
- **Statuses the Worker itself gives** (all with a fixed JSON body `{"error": "<code>"}`, no detail, `no-store`):

  | Status | When | Reached the edge? |
  |---|---|---|
  | 503 `unavailable` | off or settings not exactly right | no |
  | 400 / 404 / 405 / 411 / 413 / 414 / 421 | refused while admitting the request (above) | no |
  | 408 `request_timeout` | deadline reached before anything was sent (for example a stalled request body) | no |
  | 502 `outcome_unknown` | after sending, for a request that may have changed state: every method on `/mcp` and `/token`, and every `/authorize` request (GET stores a pending pairing challenge, POST spends it): the binding threw, the deadline passed, the answer was over 256 KiB, a stream failed, a 1xx status, or a redirect other than the allowed one | maybe |
  | 502 `upstream_unavailable` | the same cases for the two metadata routes | maybe, changes nothing |

  Never "failed" for a request that may have been delivered (ADR invariant); never a retry; never a followed redirect
  (`redirect: "manual"`).
- **Statuses passed from the edge:** 200-299 and 400-599 as they are. 204, 205 and 304 pass without a body and without
  an exception. 1xx is refused (502 above). The only 3xx passed is a 302 from `POST /authorize` whose `Location` has the
  shape of a provider callback (`https://claude.ai/api/mcp/auth_callback` exactly, or any https path on a host on or
  under `chatgpt.com` or `openai.com`; no user info, port or fragment) and exactly one `iss` equal to
  `https://<public host>`. Any other redirect, including a 302 from `GET /authorize`, 303 or 307, becomes a 502.
- **Redirect trust boundary:** the Worker checks that shape only. It does not know which callback each client
  registered, so an unregistered https path under `chatgpt.com` would pass the Worker. The edge is what enforces the
  exact registered redirect URI for each client (RFC 6749 4.1.2.1) before it ever answers 302. The Worker keeps no list
  of registered callbacks, and none should be added without a reviewed contract.
- **Rate shield (optional):** key = route + first 16 hex of SHA-256(Authorization) for `/mcp`, route alone for OAuth
  paths; coarse, per location. The hash input is never logged or stored; the edge's per-seat limits remain the real ones.
- **Logging:** Workers observability off or limited to route, method, status, duration bucket and a random request ID.
  Never headers, bodies, query strings, IPs or tokens. No Logpush, no Tail in normal operation.
- **Caching:** none. Cache API unused; responses `no-store`.
- **Optional defense in depth, not authority:** source-range checks. Anthropic documents `160.79.104.0/21` [claude-auth];
  OpenAI publishes `chatgpt-connectors.json` and says ranges change and an allowlist is not authentication [openai-ip];
  Grok Bot publishes static egress IPs [grok-bot-mcp]. A range check could only be per provider and would need automatic
  refresh; the first Test does not use one.

### 3.2 VPC Service `ai-office-edge-ingress`

- `type: http`, **only `https_port`** set (forces https), host = the adapter's internal name (for example
  `edge-ingress.ai-office.internal`) with a `resolver` of the home Docker DNS if needed, `tunnel_id` = the dedicated tunnel.
- TLS: `verify_full`, custom CA = the private CA that issued the adapter's server certificate (public trust not needed),
  client certificate = one issued by the same private CA to "ai-office-tunnel" only (mTLS).
- One VPC Service, one binding. No VPC Network binding anywhere in the account for this tunnel.

### 3.3 Dedicated tunnel and cloudflared

- A new, dedicated, remotely-managed tunnel used for nothing else (no Zero Trust app, no public hostname, no ingress
  rule, no private network/CIDR route, no WARP routing). cloudflared pinned by digest, 2025.7.0 or later, QUIC.
- **Containment is not claimed.** v1 said the Docker layout contains cloudflared. It does not prove that: a Docker
  egress bridge normally routes to the home LAN and to the host, so a VPC Service pointed elsewhere (by mistake or by a
  compromised Cloudflare account) could reach whatever that bridge reaches. Before any live step, one of these is
  required and independently tested:
  1. **Target-only outbound controls** on the tunnel's network: allow only Cloudflare's tunnel endpoints (UDP/TCP 7844
     and the documented hostnames) and the relay; deny RFC 1918, link-local, the host's addresses and everything else,
     enforced outside the container (host firewall or a dedicated egress proxy), or
  2. **A dedicated narrow relay**: cloudflared runs where the only reachable destination is A's relay (for example in
     the relay's own network namespace, as A proposes: `network_mode: service:<tunnel>` with the relay on loopback).
  Either way: no host port, no WARP routing, no private network or CIDR route, no VPC Network binding. Negative tests
  (from inside the tunnel container: LAN address, host address, core, db, a public non-Cloudflare address, all refused)
  come before any claim that the tunnel can reach only the relay.
- Tunnel token in an owner-only file, never in an environment variable, compose file, image, log or repository.

## 4. Interface expected from session A's transport (the boundary)

The ingress needs exactly this from the adapter; anything beyond it is A's design.

1. **Listener:** reachable only by the tunnel: A proposes loopback in the tunnel's network namespace or a 0600 Unix
   socket for cloudflared; whether a VPC Service can target loopback there is a feasibility question (A's section 6).
   No `ports:`, no `expose` to the host, not on `core`/`db`.
2. **TLS:** server certificate from a private CA; **mutual TLS required**, accepting only the tunnel's client
   certificate; TLS 1.2+; no plaintext listener.
3. **Host and name:** the server certificate carries the public hostname as SAN so `verify_full` passes with the
   Worker's fetch URL `https://<public host>/...`, and Host reaches the edge unchanged (agreed with A: Host is never
   rewritten, 421 otherwise).
4. **Forwarded proto:** strips any inbound `x-forwarded-*`/`forwarded` and sets `x-forwarded-proto: https` itself only
   after a completed mTLS handshake (the edge requires it).
5. **Routes and limits:** accepts only the section 3.1 route table and header allowlist, body 16 KiB, response 256 KiB,
   bounded concurrency and deadline; everything else refused before the edge socket is opened.
6. **Pass-through:** forwards to `/run/connector-edge/edge.sock` and returns status, headers and body unchanged,
   streamed; no buffering beyond the body limit; no retry.
7. **Fail closed:** default off, honors the edge's control directory (`run`/`kill`), answers a fixed 503 when the edge
   socket is missing; no health endpoint with detail, no debug route, no logging of headers or bodies.
8. **Identity:** the adapter authenticates only "this is our tunnel" (mTLS). It never reads or rewrites Authorization
   and never maps a provider identity to a seat; the edge and core do that.

## 5. TLS and authentication boundary, hop by hop

| Hop | Transport | Who is authenticated, how | Secrets on that hop |
|---|---|---|---|
| Provider → Worker | Public TLS, Cloudflare certificate for the approved host | Nobody at the Worker; the request's bearer or OAuth form is carried through | Bearer/OAuth code visible to Cloudflare in memory (TLS ends there) |
| Worker → VPC Service → tunnel | Cloudflare internal, "secure[ly] routed" and encrypted to the tunnel | Cloudflare account configuration (Bind role) | none added |
| cloudflared → adapter | TLS, private CA, `verify_full`, mTLS | Adapter proves its name; tunnel proves it holds the client certificate | Client key held by Cloudflare (uploaded to the VPC Service); adapter key at home |
| Adapter → edge | Unix socket 0600 in a 0700 directory | Filesystem ownership | none |
| Edge → core | Signed edge link over core's socket (package M) | Edge link key bound to tenant and room | Edge link key (existing) |
| Seat → core decisions | Per-seat bearer / OAuth access token checked by the edge and core | Core: seat, scopes, expiry, revocation, checkpoint on every operation | Existing seat grants |

Trust accepted by this design: Cloudflare terminates public TLS, so Cloudflare (and anyone controlling the Cloudflare
account) can see bearers in transit. Short bearer lifetimes, per-seat revocation and core's re-checks bound that. The
Worker and VPC Service never turn a Cloudflare-level fact (source IP, a header, a hostname) into a seat or grant.

## 6. OAuth passthrough

- The edge is the authorization server and resource server (`issuer = https://<host>`, S256 PKCE,
  `token_endpoint_auth_methods_supported: ["none"]`, pre-registered client per provider, pairing code on the authorize
  page, no registration endpoint). The Worker forwards the five routes byte for byte and adds nothing.
- **Dot (ChatGPT):** developer mode uses static client credentials "if provided", else CIMD or DCR [openai-dev]. The edge's
  Dot client ID and its exact callback on `chatgpt.com`/`openai.com` stay as configured (package L); the callback URL
  ChatGPT uses is not stated on that page and must be read from the connector setup screen at registration time.
- **Claude Duet:** hosted Claude apps call back to `https://claude.ai/api/mcp/auth_callback` and require S256 PKCE and
  RFC 9728 metadata whose `resource` equals the MCP URL [claude-auth]; the edge already serves both. **Corrected:** for a
  custom connector added by URL, Claude documents three ways to identify itself, one being "an OAuth client ID the
  customer registered with you and enters in the dialog", with the secret optional ("Require a client secret only for
  confidential clients") [claude-auth, "Custom connectors"]. That matches the edge's pre-registered public client
  (`token_endpoint_auth_methods_supported: ["none"]`). Whether Claude Duet exposes that dialog for this account is
  **unverified**. Static request headers (`static_headers`) are a beta; Leo reports the current docs list them for Pro
  (the copy fetched here, stored 2026-10-27, says "a limited set of organizations"). The docs say to treat such a key
  "as the organization's credential, not a person's", so a shared static token must never stand for a seat's identity
  here; Claude stays on OAuth with its own seat.
- **Grok Bot (corrected from official docs):** Streamable HTTP (default for remote servers, legacy SSE fallback);
  OAuth 2.1 + PKCE + refresh tokens with pre-registered clients (client ID / secret) or DCR, CIMD, and static bearer
  tokens or custom headers; requests come from published static egress IPs; MCP Events / `resources/subscribe` are "not
  yet supported" [grok-bot-mcp]. So Grok can use either the edge's stage 1 static bearer for the Grok seat (one seat,
  one bearer, not shared) or a pre-registered OAuth client like Dot's; the Grok callback URL is **not stated** and must
  be read at registration. The third-party article (v1's [composio-grok]) is no longer relied on.
- The Worker must not cache `/.well-known/*`, must not follow or rewrite redirects, and must keep the authorize page's
  CSP (`frame-ancestors 'none'`, `form-action` limited to the registered callback's origin).

## 7. Provider capability and idle-wake matrix (v2, official sources)

"Wake" means: with nobody in the provider's chat, a new committed AI Office event makes that seat start work. The ADR
rule holds: do not assume it; each route below is a separate gate after Leo's approval.

| | Dot (ChatGPT) | Claude Duet | Grok Bot |
|---|---|---|---|
| Reaches a public remote MCP server from its cloud | Yes (developer mode; SSE and streaming HTTP) [openai-dev] | Yes (custom connector by URL) [claude-auth] | Yes (Streamable HTTP, legacy SSE) [grok-bot-mcp] |
| Auth that fits the edge today | OAuth with the edge's pre-registered client (static credentials) [openai-dev] | OAuth with a customer-registered public client ID entered in the dialog [claude-auth]; Duet availability **unverified** | Static bearer (stage 1) or pre-registered OAuth + PKCE [grok-bot-mcp] |
| Published egress ranges | Yes, changes over time [openai-ip] | Yes, `160.79.104.0/21` [claude-auth] | Yes, published static egress IPs (the docs point to `https://cursor.com/docs/ips.json`) [grok-bot-mcp] |
| Push from the server | MCP Events: ChatGPT subscribes with a callback URL and secret, the server POSTs Standard Webhooks; available in eligible chats "with dots", processed asynchronously in the subscribed chat; draft spec [openai-events] | **None documented.** Cloud routines / check-ins are scheduled or interval based; no documented direct external webhook (per Claude Duet help, as Leo reports; not fetched here). Claude Code cloud automation is a different product and is not Duet | MCP Events **not yet supported** [grok-bot-mcp]. **Separate route:** a native **Webhook routine trigger**: POST to the routine's URL with `Authorization: Bearer <key>` and an optional JSON body; `200` means only that the webhook request was accepted: a configured filter may not match, and then no run starts; a run is shown only by a run ID in routine history, and never means finished; 200 runs/hour per routine, 300/hour overall, over-limit runs are not retried; bearer key only, no HMAC signing [grok-bot-triggers] |
| Idle wake status | **Unverified**: documented for eligible dots; workspace/account eligibility and an actual run with nobody present not yet seen | **Not available** as documented (only scheduled polling, which is not wake) | **Viable but unverified** through the webhook routine; not through MCP |
| What it needs beyond this ingress | Outbound delivery from home to OpenAI's callback (egress; C7's events transport), own review | n/a | Outbound POST from home to Grok's routine URL with a routine key (egress), own review |

### 7.1 Grok Bot webhook wake route (canonical: `docs/n8-grok-bot-routine-wake-proposal.md`)

The N8 proposal on `5c23295` is the canonical design for this route; this section only records how it meets the ingress
and replaces v2's own sketch, which wrongly put an event ID, event type and task ID in the body and allowed bounded
automatic retries. What this design relies on, from N8:

- **Outbound nudge only:** one fixed POST to the owner-approved routine URL with the routine's bearer key from an
  owner-only file. The body is at most the canonical opaque hint (`{"schema":"ai-office.grok-wake.v1","hintId":"<opaque
  64-hex digest>"}`) or empty if the routine takes no body: no task ID, room name, event fields, URL, bearer, grant or
  other secret. No invented HMAC or provider idempotency header.
- **HTTP 200 = request accepted only.** A configured filter may not match, and then no run starts. A run is proven only by
  a distinct run ID in routine history (which keeps 20 records), and work only by the actual Office task read, attempt,
  report and ACK seen in core through this ingress.
- **No automated retries.** Timeouts and unclear answers are recorded as unknown and left for reconciliation or ordinary
  polling; only a proven pre-send failure may be retried once, as N8 states.
- **Live proof,** only after separate authorization: one matched and one non-matched harmless control, each correlated by
  routine history ID; the matched case must show exactly one authorized Office read, attempt, report and ACK; the
  control must show no run and no Office action.
- **Ingress impact:** none inbound. Grok's routine calls AI Office through this ingress with its own MCP credential like any
  other call. The wake itself is a new **egress** path from home, with N8's fixed-destination transport rules and the same
  target-only controls as section 3.3. It is not created, keyed or called by this design.

## 8. Threat review

| Threat | Mitigation in this design | Remaining risk |
|---|---|---|
| Internet noise and abuse on a public hostname | Worker answers unknown paths/methods itself; body cap; optional coarse rate key; edge and core rate limits | Free-plan daily cap (100k) can be exhausted by anyone: the ingress then stops (availability). Accept for Test; a paid plan is a cost gate |
| Worker used as an open proxy / SSRF | Single VPC Service binding; fetch host and port do not route [vpc-services]; fixed path table | Misconfiguration of the VPC Service target by an Admin |
| Over-broad tunnel reach (VPC Network, CIDR routes, wrong target) | No VPC Network binding; no private routes or WARP; target-only outbound controls or a dedicated narrow relay (section 3.3) | **Open until negative tests pass**: a Docker bridge alone can reach the LAN and host |
| Header spoofing (forwarded proto, client IP, Host) | Worker drops all forwarded/cf headers; adapter sets proto only after mTLS; Host fixed by the Worker's URL | None known |
| Origin impersonation or a second caller on the internal network | `verify_full` with private CA; mTLS client cert; internal network has only cloudflared and the adapter | Private CA key custody is an operator task |
| Token theft from logs, caches or storage | No logging of headers/bodies/queries; no cache; no storage bindings; tokens never in URLs | Tokens visible to Cloudflare in memory (accepted, section 5) |
| Token replay / stolen bearer | Short per-seat lifetimes, single-use OAuth codes with PKCE, core re-checks revocation, expiry and checkpoint on every call | Window until revocation |
| Consent phishing on `/authorize` | Pairing code from the local operator terminal; fixed callback per client; CSP and frame-ancestors none | A user tricked into entering a pairing code elsewhere (pairing codes are short-lived, file-only) |
| Partial failure, duplicate writes | Worker never retries; unknown outcome on lost responses; core idempotency and exact replay | Provider-side retries with new IDs are the provider's behavior (unknown) |
| Beta API change | Feasibility re-check at each gate; tests pin path, header and stream behavior | Cloudflare may change behavior before GA |
| Hostname takeover / wrong issuer | One approved host; issuer equals it; no wildcard | Losing a custom domain; workers.dev name tied to the account |
| Cost overrun | Free plan only for Test; no Logpush, no paid add-ons; daily cap is a hard stop | Post-beta pricing unknown |
| Home exposure | No host port, no public hostname on the tunnel, edge has no network | Reachability of core/PG/LAN from the tunnel host is unproven until section 3.3's negative tests |
| Wake webhooks as a new egress (Grok routine, OpenAI events) | Separate gates; fixed destination from config; only the opaque hint or an empty body; no automated retries; local quota and kill switch (N8) | Routine key custody; no documented key rotation; a holder of the key can start the routine |
| Outbound event callbacks as SSRF | Out of this ingress; separate review of the events transport (HTTPS only, no private targets, no redirects, as OpenAI requires) | Not designed here |

## 9. Tests

**Offline, no account (can be done as source only next):**
- Worker module written as a plain ES module with a `fetch(request, env)` handler and no Cloudflare packages, so it runs
  under `node --test` with Node 22's `Request`/`Response` and a fake `env.EDGE.fetch`. No wrangler install needed for
  these tests.
- Done in `ops/connector-ingress-worker/worker.test.mjs` (23 tests, C2 + C2.1 + C2.2); the list below is what they cover.
- Route-table and redirect-target parity with the edge (`EDGE_PATHS`, `CLAUDE_HOSTED_REDIRECT_URI`,
  `OPENAI_REDIRECT_DOMAINS`); 404/405 without a subrequest; query refused
  except `GET /authorize`; header allowlist (every dropped header, including spoofed `x-forwarded-proto` and `cf-*`);
  body cap by streaming count with a lying `content-length`; `INGRESS_ENABLED` absent/other values give 503 and no
  subrequest; thrown `EDGE.fetch` gives 502 with "outcome unknown" on `/mcp`, `/token` and `/authorize`, no retry;
  response header allowlist and `no-store`; CSP passed unchanged; no `console` output; duplicated single headers,
  hop-by-hop headers and Connection nominations; raw paths where visible; bodies on GET/DELETE; URL and query bounds;
  204/205/304 bodyless and 1xx refused; 12 refused redirect shapes; the deadline against five stalls (inbound body
  stall, inbound overflow whose cancel never settles, a binding ignoring `AbortSignal`, a stalled response body,
  response overflow whose cancel never settles) with a 10 ms deadline racing 60 ms; no late effects after the deadline
  (a POST whose declared bytes arrive without end of stream, where the cancel ends the pending read; stalled bodyless GET
  and DELETE; a binding answer after the 502, with and without a cancel that never settles: no call after 408, the late
  body unread, cancelled once and unlocked); and the redirect trust boundary (an unregistered chatgpt.com path passes
  the Worker's shape check, which is the edge's to refuse).
- End-to-end offline: the fake `EDGE` forwards into the real connector edge over a temp Unix socket through a test copy
  of session A's adapter contract (once it exists), so OAuth discovery, authorize, token and an MCP `initialize` and
  `tools/list` pass through unchanged, with fictional clients and pairing.

**Live, only after the gates in section 10, one step at a time:**
1. Read-only feasibility (no resource created).
2. Tunnel + VPC Service + Worker with `INGRESS_ENABLED` unset: every request 503; then set, with the edge `kill` file
   present: edge refuses; then `run`: metadata routes answer.
3. Negative checks from outside: unknown paths, wrong methods, oversized body, spoofed forwarded headers, wrong Host,
   no/invalid bearer, revoked and expired bearers, wrong seat for Dot-only tools, tunnel stopped mid-request (unknown
   outcome), edge killed mid-request.
4. One provider at a time with a Test seat: discovery, OAuth or header, `tools/list`, one read, one Test write with
   committed readback in core. Record latency, errors and Worker request counts against the daily cap.
5. Idle wake is a separate test, only for a provider whose push is documented (Dot), only after the outbound events
   path is approved.

## 10. Rollback

Each step stops traffic by itself; do them in order and confirm after each:

1. Set `INGRESS_ENABLED` to anything but `"true"` (instant 503 at the Worker).
2. Remove the Worker route / disable the workers.dev subdomain; optionally delete the Worker.
3. Delete the VPC Service (the Worker then has no destination).
4. Stop cloudflared and delete the tunnel; revoke its token.
5. Write `kill` in the edge control directory; stop the adapter and the edge.
6. Revoke the Test seat grants and OAuth tokens; remove the custom connectors on the provider side.
7. Confirm: the hostname returns 404/503 or does not resolve, the edge refuses, core shows no new writes after the
   kill time. Historical PG records are kept.

## 11. Minimal next step

**Done in C-ext2, C2.1 and C2.2 (source only):** `ops/connector-ingress-worker/worker.mjs` with `worker.test.mjs` implements section 3.1
(without the optional rate shield and source-range checks, which stay out until a live need is shown), default off,
no imports, no deployment file; offline tests include the real edge and gateway behind a fake VPC binding. What follows
is what remains. These tests prove the Worker's own logic under Node only, not behavior on Cloudflare and not any
release or production readiness.

The first live action, when Leo wants it, is the read-only feasibility check: confirm in Leo's Cloudflare account that
Workers VPC (beta) is available, that a VPC Service forwards path, headers and bodies unchanged, how Cloudflare
normalizes request paths before the Worker, that the Workers runtime keeps the statuses and header joining the Worker
relies on, the plan's real limits and costs, the hostname to use, and, with each provider's own setup screen, the
callback and client registration each one needs (whether Claude Duet offers the pre-registered client dialog).

## 12. Authorization gates anticipated

1. **Account read access** for the feasibility check (Leo's Cloudflare account; no changes).
2. **Hostname choice**: workers.dev name or a custom domain (DNS change if custom).
3. **Tunnel creation and cloudflared install** at home (token custody, pinned image, Docker network change).
4. **Private CA and certificates** (adapter server cert, tunnel client cert uploaded to Cloudflare).
5. **VPC Service creation** (Connectivity Directory Admin) and Worker deploy with a Bind-only role.
6. **Public exposure**: turning on the Worker route (`INGRESS_ENABLED`) makes a public endpoint.
7. **OAuth client registration / connector setup** per provider, one at a time, with Test-only short-lived seats.
8. **Spend**: staying on Free; any paid plan, add-on or overage needs Leo's yes and a ceiling.
9. **Outbound wake paths**, each separate: Dot's MCP Events delivery (C7 events transport) and Grok's webhook routine
   (per `docs/n8-grok-bot-routine-wake-proposal.md`: routine and key by Leo, matched and non-matched controls), only if
   idle wake is pursued.
10. **Tunnel containment evidence**: target-only egress controls or narrow relay, with negative tests, before any live
    tunnel traffic.
11. **Production**: not part of this design; separate acceptance after Test.

## Sources (public documentation; retrieval dates are the fetch tool's stored copies)

- [overview] Workers VPC overview, https://developers.cloudflare.com/workers-vpc/ (retrieved 2026-12-30)
- [vpc-services] VPC Services, https://developers.cloudflare.com/workers-vpc/configuration/vpc-services/ (2026-12-19)
- [tunnel] Workers VPC Cloudflare Tunnel, https://developers.cloudflare.com/workers-vpc/configuration/tunnel/ (2026-12-24)
- [pricing] Workers VPC pricing, https://developers.cloudflare.com/workers-vpc/platform/pricing/ (2026-12-19)
- Workers VPC limits (1000 services per account; standard Workers limits), https://developers.cloudflare.com/workers-vpc/platform/limits/ (2026-12-31)
- [limits] Workers limits, https://developers.cloudflare.com/workers/platform/limits/ (2026-12-31)
- [ratelimit] Rate Limiting binding, https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/ (2027-01-01)
- [claude-auth] Claude connectors authentication, https://www.claude.com/docs/connectors/building/authentication (2026-10-27)
- [claude-custom] Claude custom connectors, https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors (search result, not read in full)
- [openai-dev] ChatGPT developer mode, https://developers.openai.com/api/docs/guides/developer-mode.md
- [openai-events] ChatGPT MCP Events, https://developers.openai.com/plugins/build/mcp-events.md (2026-12-31)
- [openai-ip] OpenAI IP egress ranges, https://developers.openai.com/api/docs/guides/ip-addresses.md (2026-12-16)
- [grok-connectors] Grok connectors, https://docs.grok.com/grok/connectors.md (2026-12-31)
- [grok-bot-mcp] Grok Bot MCP, https://docs.grok.com/grok-bot/mcp (retrieved 2027-01-01)
- [grok-bot-triggers] Grok Bot routine triggers, https://docs.grok.com/grok-bot/routine-triggers (2026-12-31)
- Claude Duet help on routines and check-ins: cited from Leo's message, not fetched in this session.
- v1 cited a third-party Composio article about Grok Bot; it is superseded by the official pages above and not relied on.
