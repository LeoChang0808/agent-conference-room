# N7-EXT-C: Cloudflare Worker + Workers VPC single-service ingress (design only)

Status: proposed, design only. Base `e790a36`. Nothing here was provisioned, installed, registered, deployed or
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
cloudflared (home) ── only on tunnel-egress + one internal network shared with the adapter alone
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

  Anything else: 404 (unknown path) or 405 (known path, other method) from the Worker itself, without a subrequest.
  A query string is refused except on `GET /authorize`, as the edge does. GET `/mcp` answers 405 at the Worker (the
  gateway refuses SSE GET today: `sse_unresolved`).
- **Headers in:** forward only the gateway's `ALLOWED_HEADERS` (`authorization`, `content-type`, `content-length`,
  `accept`, `accept-encoding`, `accept-language`, `user-agent`, `sec-fetch-mode`, `mcp-session-id`,
  `mcp-protocol-version`). Drop every other header, including `cookie`, all `x-forwarded-*`, `forwarded`, `via`,
  `x-real-ip`, `true-client-ip` and every `cf-*` header the client sent. The Worker adds none of the forwarded headers:
  the adapter sets `x-forwarded-proto` itself after its own TLS (section 4), so no value from the internet can become it.
- **Body:** refuse over 65,536 bytes (the gateway's `maxBodyBytes`) with 413, counting while streaming, not trusting
  `content-length`. Request deadline for non-streaming calls: shorter than the edge's own (proposed 15 s).
- **Headers out:** pass the edge's status and body unchanged; pass only `content-type`, `cache-control`,
  `x-content-type-options`, `content-security-policy`, `location` (authorize redirect only), `www-authenticate`,
  `mcp-session-id`, `retry-after`, `allow`; add `cache-control: no-store` if missing. No `server`, no timing detail.
  Never rewrite `location` or the authorize page: the edge already fixes redirects to the registered callback.
- **Kill switch:** unless `INGRESS_ENABLED` is exactly `"true"`, every request gets 503 with no subrequest.
- **Errors:** if `EDGE.fetch` throws (tunnel down, TLS failure) the answer is 502 with a fixed body; for a POST to
  `/mcp` or `/token` that may already have reached home, the body says the outcome is unknown (ADR invariant), never
  "failed", and the Worker never retries.
- **Rate shield (optional):** key = route + first 16 hex of SHA-256(Authorization) for `/mcp`, route alone for OAuth
  paths; coarse, per location. The hash input is never logged or stored; the edge's per-seat limits remain the real ones.
- **Logging:** Workers observability off or limited to route, method, status, duration bucket and a random request ID.
  Never headers, bodies, query strings, IPs or tokens. No Logpush, no Tail in normal operation.
- **Caching:** none. Cache API unused; responses `no-store`.
- **Optional defense in depth, not authority:** source-range checks. Anthropic documents `160.79.104.0/21` [claude-auth];
  OpenAI publishes `chatgpt-connectors.json` and says ranges change and an allowlist is not authentication [openai-ip];
  no range is documented for Grok Bot. A range check could only be per provider and would need automatic refresh; the
  first Test does not use one.

### 3.2 VPC Service `ai-office-edge-ingress`

- `type: http`, **only `https_port`** set (forces https), host = the adapter's internal name (for example
  `edge-ingress.ai-office.internal`) with a `resolver` of the home Docker DNS if needed, `tunnel_id` = the dedicated tunnel.
- TLS: `verify_full`, custom CA = the private CA that issued the adapter's server certificate (public trust not needed),
  client certificate = one issued by the same private CA to "ai-office-tunnel" only (mTLS).
- One VPC Service, one binding. No VPC Network binding anywhere in the account for this tunnel.

### 3.3 Dedicated tunnel and cloudflared

- A new, dedicated, remotely-managed tunnel used for nothing else (no Zero Trust app, no public hostname, no ingress
  rule, no private network/CIDR route, no WARP routing). cloudflared pinned by digest, 2025.7.0 or later, QUIC.
- Containment comes from the Docker layout, not from Cloudflare settings: cloudflared joins only `tunnel-egress`
  (its outbound network) and one new `internal: true` network shared with the adapter and nothing else. It does not
  mount the edge socket any more (the adapter does), and it is not on `core`, `db` or the host network. So even a VPC
  Service pointed somewhere else by mistake can only reach the adapter.
- Tunnel token in an owner-only file, never in an environment variable, compose file, image, log or repository.

## 4. Interface expected from session A's transport (the boundary)

The ingress needs exactly this from the adapter; anything beyond it is A's design.

1. **Listener:** TCP on the internal network only (no `ports:`, no `expose` to the host, not on `core`/`db`), fixed name
   and port (for example `edge-ingress.ai-office.internal:8443`).
2. **TLS:** server certificate from a private CA; **mutual TLS required**, accepting only the tunnel's client
   certificate; TLS 1.2+; no plaintext listener.
3. **Host and name:** either (preferred) the server certificate carries the public hostname as SAN so `verify_full`
   passes with the Worker's fetch URL `https://<public host>/...`, and Host reaches the edge unchanged; or (fallback)
   the Worker fetches `https://edge-ingress.ai-office.internal/...` and the adapter replaces Host with its configured
   public host. Open question for A; the preferred option keeps a single value of Host end to end.
4. **Forwarded proto:** strips any inbound `x-forwarded-*`/`forwarded` and sets `x-forwarded-proto: https` itself only
   after a completed mTLS handshake (the edge requires it).
5. **Routes and limits:** accepts only the section 3.1 route table and header allowlist, body 64 KiB, bounded
   concurrency and deadline; everything else refused before the edge socket is opened.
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
  RFC 9728 metadata whose `resource` equals the MCP URL [claude-auth]; the edge already serves both. Claude documents DCR
  and CIMD as the default ways to get a client; whether a user-added custom connector can use the edge's pre-registered
  client ID (no DCR) is **unconfirmed** and is the first thing to check. A static-header option exists but is a limited
  beta [claude-auth].
- **Grok Bot:** a remote server is added by URL with an API key sent as a header, or through OAuth with a connect card
  [composio-grok]; the server must be publicly reachable [grok-connectors]. This matches the edge's stage 1 (static
  bearer for the Grok seat). OAuth details for Grok are **unknown**.
- The Worker must not cache `/.well-known/*`, must not follow or rewrite redirects, and must keep the authorize page's
  CSP (`frame-ancestors 'none'`, `form-action` limited to the registered callback's origin).

## 7. Provider capability and idle-wake matrix

"Wake" means: with nobody in the provider's chat, a new committed AI Office event makes that seat start work. The ADR
rule holds: do not assume any provider supports it.

| | Dot (ChatGPT) | Claude Duet | Grok Bot |
|---|---|---|---|
| Reaches a public remote MCP server from its cloud | Yes (developer mode; SSE and streaming HTTP) [openai-dev] | Yes (custom connectors) [claude-custom] | Yes, by URL; must be public [grok-connectors], [composio-grok] |
| Auth that fits the edge today | OAuth with the edge's pre-registered client (static credentials) | OAuth via `claude.ai` callback; pre-registered client use **unconfirmed** | Static bearer header (stage 1) |
| Published egress ranges | Yes, changes over time [openai-ip] | Yes, `160.79.104.0/21` [claude-auth] | **Unknown** |
| Server-to-provider push | MCP Events: ChatGPT subscribes with a callback URL and secret, server POSTs Standard Webhooks; based on a draft spec [openai-events] | **None documented** for a connector to start a conversation; MCP notifications only inside an open session | **None documented** |
| Idle wake | **Unconfirmed.** Docs say ChatGPT "processes the event asynchronously" and follows the user's instructions; that a run starts with nobody present is an inference | **Not supported as far as documented.** A scheduled task that polls would be polling, not wake | **Unknown** |
| What wake would add to this ingress | Nothing inbound: `events/subscribe` already arrives on `/mcp`. Delivery is **outbound** from home to an OpenAI callback (egress, not ingress), a separate gate | n/a | n/a |

So the ingress is enough for seats that are in a conversation to call AI Office. It does not give idle wake to any seat.
Dot's event delivery needs an outbound HTTPS path from home (the events runtime's callback transport) with its own
review; it does not go through this Worker.

## 8. Threat review

| Threat | Mitigation in this design | Remaining risk |
|---|---|---|
| Internet noise and abuse on a public hostname | Worker answers unknown paths/methods itself; body cap; optional coarse rate key; edge and core rate limits | Free-plan daily cap (100k) can be exhausted by anyone: the ingress then stops (availability). Accept for Test; a paid plan is a cost gate |
| Worker used as an open proxy / SSRF | Single VPC Service binding; fetch host and port do not route [vpc-services]; fixed path table | Misconfiguration of the VPC Service target by an Admin |
| Over-broad tunnel reach (VPC Network, CIDR routes, wrong target) | No VPC Network binding; no private routes; cloudflared only on egress + adapter network | Cloudflare account compromise could add routes, but the tunnel host reaches only the adapter |
| Header spoofing (forwarded proto, client IP, Host) | Worker drops all forwarded/cf headers; adapter sets proto only after mTLS; Host fixed by the Worker's URL | None known |
| Origin impersonation or a second caller on the internal network | `verify_full` with private CA; mTLS client cert; internal network has only cloudflared and the adapter | Private CA key custody is an operator task |
| Token theft from logs, caches or storage | No logging of headers/bodies/queries; no cache; no storage bindings; tokens never in URLs | Tokens visible to Cloudflare in memory (accepted, section 5) |
| Token replay / stolen bearer | Short per-seat lifetimes, single-use OAuth codes with PKCE, core re-checks revocation, expiry and checkpoint on every call | Window until revocation |
| Consent phishing on `/authorize` | Pairing code from the local operator terminal; fixed callback per client; CSP and frame-ancestors none | A user tricked into entering a pairing code elsewhere (pairing codes are short-lived, file-only) |
| Partial failure, duplicate writes | Worker never retries; unknown outcome on lost responses; core idempotency and exact replay | Provider-side retries with new IDs are the provider's behavior (unknown) |
| Beta API change | Feasibility re-check at each gate; tests pin path, header and stream behavior | Cloudflare may change behavior before GA |
| Hostname takeover / wrong issuer | One approved host; issuer equals it; no wildcard | Losing a custom domain; workers.dev name tied to the account |
| Cost overrun | Free plan only for Test; no Logpush, no paid add-ons; daily cap is a hard stop | Post-beta pricing unknown |
| Home exposure | No host port, no public hostname on the tunnel, edge has no network, core/PG unreachable from the tunnel host | None known |
| Outbound event callbacks as SSRF | Out of this ingress; separate review of the events transport (HTTPS only, no private targets, no redirects, as OpenAI requires) | Not designed here |

## 9. Tests

**Offline, no account (can be done as source only next):**
- Worker module written as a plain ES module with a `fetch(request, env)` handler and no Cloudflare packages, so it runs
  under `node --test` with Node 22's `Request`/`Response` and a fake `env.EDGE.fetch`. No wrangler install needed for
  these tests.
- Route-table parity with the edge (`EDGE_PATHS`) and gateway methods; 404/405 without a subrequest; query refused
  except `GET /authorize`; header allowlist (every dropped header, including spoofed `x-forwarded-proto` and `cf-*`);
  body cap by streaming count with a lying `content-length`; `INGRESS_ENABLED` absent/other values give 503 and no
  subrequest; thrown `EDGE.fetch` gives 502 with "outcome unknown" on POST `/mcp` and `/token`, no retry; response header
  allowlist and `no-store`; `location` and CSP passed unchanged; no `console` output containing request data.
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

Source only, no account: write the Worker module and its offline tests (section 9, first block) against the edge's
route table and a fake VPC binding, default off, in its own folder, with no Cloudflare dependency and no deployment
config containing real IDs. In parallel, session A's adapter contract (section 4) gets the Host choice settled.

The first live action, when Leo wants it, is the read-only feasibility check: confirm in Leo's Cloudflare account that
Workers VPC (beta) is available, that a VPC Service forwards path, headers and streamed bodies unchanged, the plan's
real limits and costs, the hostname to use, and, with each provider's own setup screen, the callback and client
registration each one needs (above all whether Claude accepts a pre-registered client without DCR).

## 12. Authorization gates anticipated

1. **Account read access** for the feasibility check (Leo's Cloudflare account; no changes).
2. **Hostname choice**: workers.dev name or a custom domain (DNS change if custom).
3. **Tunnel creation and cloudflared install** at home (token custody, pinned image, Docker network change).
4. **Private CA and certificates** (adapter server cert, tunnel client cert uploaded to Cloudflare).
5. **VPC Service creation** (Connectivity Directory Admin) and Worker deploy with a Bind-only role.
6. **Public exposure**: turning on the Worker route (`INGRESS_ENABLED`) makes a public endpoint.
7. **OAuth client registration / connector setup** per provider, one at a time, with Test-only short-lived seats.
8. **Spend**: staying on Free; any paid plan, add-on or overage needs Leo's yes and a ceiling.
9. **Outbound event delivery** for Dot's MCP Events (egress from home), separate review, only if idle wake is pursued.
10. **Production**: not part of this design; separate acceptance after Test.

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
- [composio-grok] Composio, How to add MCP servers to Grok Bot (third-party article, not xAI documentation), https://composio.dev/content/how-to-add-mcp-servers-to-grok-bot (2026-12-31)
