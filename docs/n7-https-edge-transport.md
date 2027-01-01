# N7 A-ext — private HTTPS transport to the connector edge (design + default-off prototype)

Status: source-only design, not approved, not packaged, not wired. Base: `e790a36`. Companion: C-ext's ingress design
(`docs/n7-ext-cloudflare-worker-vpc-ingress.md`), whose section 4 this document answers. No secret, account, tunnel,
DNS, certificate or provider was created or touched. Provider wake is **not** assumed.

## 1. Why an adapter is needed

The connector edge (`ops/connector-edge/edge.mjs`) listens only on a Unix socket (`/run/connector-edge/edge.sock`,
0600 in a 0700 directory, uid 65532). A plain cloudflared tunnel can reach it with `service: unix:`. A Workers VPC
Service targets one host and port through a tunnel (C-ext's finding; to be confirmed in feasibility), so the Worker
cannot reach the socket. The adapter closes that gap and nothing else: it turns one private TLS listener into requests
on the edge socket. It authorizes nothing. The edge, the MCP gateway and core keep every check: exact Host, path
allowlist, bearer, per-seat grant and OAuth pairing, signed edge link, kill file, core's transaction rechecks.

```
provider ──HTTPS──> Worker ──VPC binding──> tunnel (cloudflared) ──TLS 1.3, mTLS──> relay (loopback) ──Unix──> edge ──signed Unix──> core
                    (C-ext)                                           https-relay.mjs (A-ext)        existing      existing
```
Mutual TLS is required whenever the relay is enabled; if the tunnel cannot present a trusted client certificate, the relay stays OFF. Actual tunnel mTLS support remains an activation gate (section 6).

## 2. The adapter (prototype: `ops/connector-edge/https-relay.mjs`, new file, default off)

| Concern | Rule |
|---|---|
| Switch | `CONNECTOR_RELAY_ENABLED` exactly `"true"`, else it exits without listening. Honors the edge's control directory (`run` present, no `kill`) on every request and again before answering. |
| Listener | Only `127.0.0.1:<port>` / `[::1]:<port>` (1024-65535) or an absolute Unix socket path in a 0700 directory (socket 0600, for cloudflared `unix+tls:`). Any other address refuses the start. No host `ports:`, no network of its own: run it in the tunnel container's network namespace (`network_mode: service:<tunnel>`). |
| TLS | TLS 1.3 only, ALPN `http/1.1` only (no HTTP/2), no plaintext. Server certificate from the operator's private CA, SAN = the public host (C-ext's preferred option), key 0600 owned by the relay's user. Required `CONNECTOR_RELAY_CLIENT_CA`: a canonical absolute path to the private trusted CA PEM bundle. Every certificate must parse as a currently valid CA; missing, unsafe, malformed, non-CA or expired material refuses startup before any listener opens. Mutual TLS is mandatory; no client certificate or one from another CA fails the handshake. |
| Host | Must equal `CONNECTOR_RELAY_PUBLIC_HOST` (the edge's `CONNECTOR_EDGE_PUBLIC_HOST`) exactly (421 otherwise). Never rewritten: one Host value end to end. |
| Routes | `POST`/`DELETE /mcp`; with `CONNECTOR_RELAY_OAUTH=true` also the edge's `GET /.well-known/oauth-protected-resource/mcp`, `GET /.well-known/oauth-authorization-server`, `GET`/`POST /authorize` (query only on `GET /authorize`), `POST /token`. Nothing else (404/405), no decoding, no trailing slash, no registration route. |
| Request headers | Only `host`, `content-type`, `content-length`, `accept`, `authorization`, `mcp-session-id`, `mcp-protocol-version` pass. `x-forwarded-*`, `forwarded`, `cf-*`, cookies and everything else are dropped; `x-forwarded-proto: https` is set by the relay (it ended TLS). A duplicate of any forwarded or forwarding header, `transfer-encoding`, `upgrade`, and a `Connection` that names anything but `close`/`keep-alive` are refused. `Authorization` is passed through unchanged, never read, added or mapped. |
| Body | `Content-Length` required on POST, at most 16 KiB (the edge's own listener limit; a larger relay limit would only move the refusal). GET and DELETE with a nonzero body are refused. |
| Response | Status and body unchanged; only `content-type`, `cache-control`, `pragma`, `mcp-session-id`, `www-authenticate`, `allow`, `location`, `content-security-policy`, `x-content-type-options`, `x-frame-options`, `referrer-policy` return. Bounded at 256 KiB (buffered: the gateway answers JSON; `GET /mcp` streams are refused by the gateway today). |
| Failure | Edge socket missing, refusing, or no longer the one checked at start: fixed 503 (nothing was sent). Once a change has been sent (POST, DELETE, and GET /authorize, which creates a pending pairing challenge), any reset, deadline, oversized answer or kill before the answer leaves is a fixed 504 "Outcome unknown", and a kill that lands after such a failure keeps it unknown: resend the same call, core's idempotency answers. A read fails plainly (502/504/503). No retry. |
| Limits | 32 headers, 8 KiB of request line and headers, 16 requests being read or answered (the next refused at once, its body unread), 32 connections, 5 s TLS handshake, body within 5 s, 10 s per call; timers cleared when a peer goes away. |
| Files | TLS key, certificate and client CA opened with no-follow, checked on the open file (regular, one link, this user, key 0600, others not group/world-writable), in directories only this user or root can change, with no link anywhere on the path. Edge socket: a real socket of this user, 0600, in an owner-only directory; control directory: a real directory only this user or root can change. Every ancestor of each of these paths, up to /, must be a real directory owned by this user or root and not writable by group or others unless sticky. Anything else refuses the start. Before each forward, the edge socket and its directory must still have the identity checked at start (device, inode, owner, mode, change and birth times); any rename, replacement or metadata change, even by the same user, refuses the request with nothing sent (restart the relay after the edge recreates its socket). |
| Logs | `{ request, status, reason }` only: never a header, path query, bearer, body or certificate detail. No health or debug route. |

It reuses the edge's `EDGE_PATHS` and `controlKillSwitch`, changes no accepted file, and is not in the edge image's
import graph (the packaging test is unchanged).

## 3. What the ingress must send (interface to C-ext)

1. HTTPS to the relay with SNI and `Host` = the public host, verifying the relay's certificate against the operator's
   private CA (`verify_full`); the tunnel must present its trusted client certificate.
2. Only the routes, methods and headers of section 2; `Authorization` copied from the provider unchanged; nothing
   added that claims identity (the relay drops forwarded and `cf-*` headers anyway).
3. No caching or retry of non-idempotent calls; a 504 from the relay is passed on as an unknown outcome.
4. Responses passed back unchanged (status, the allowlisted headers, body).

Where I differ from C-ext section 4: (a) I prefer loopback inside the tunnel's own network namespace over a named
internal network: nothing else can reach it, and no network object exists. A dedicated two-member internal network
(tunnel and relay only) is an acceptable fallback, but the prototype refuses non-loopback addresses until that is
approved. (b) Body 16 KiB, not 64 KiB, because the edge refuses more. (c) Response buffered up to 256 KiB rather than
streamed, for a size cap and a clean unknown outcome; revisit if SSE is ever enabled. (d) TLS 1.3 only (C-ext says
1.2+); lower it only if the tunnel proves it cannot negotiate 1.3. Required: mutual TLS, `x-forwarded-proto`
set by the relay, pass-through, fail closed, Host unchanged with the public host on the certificate.

## 4. Tests (prototype, `ops/connector-edge/https-relay.test.mjs`, all offline)

Throwaway CAs and certificates made with openssl in a temp directory; a stand-in edge on a Unix socket; and, for one
test, the real `createConnectorEdge` and MCP gateway behind the relay with a stand-in seat gate:
- off by default; every setting exact; listener loopback or socket only; key and CA file modes;
- POST /mcp forwarded with exactly the allowlisted headers, bearer unchanged, forwarded/`cf-*`/cookie dropped, response
  headers filtered, logs without secrets;
- refusals before the edge: other host, path, case, encoding, trailing slash, query, core path, OAuth off, GET /mcp,
  PUT, oversized body, chunked, duplicate Authorization or Host;
- OAuth routes on: the four edge routes only, query only on GET /authorize, no /register;
- kill switch and missing run file (503), slow edge (504 unknown), oversized answer (502), edge gone (503);
- TLS only: plain HTTP and TLS 1.2 refused; Unix socket listener 0600 over TLS;
- mutual TLS: no certificate and a stranger's certificate fail the handshake; the tunnel's succeeds; Host unchanged;
- real edge and gateway: initialize, session, tools/list through the relay; a wrong bearer gets the edge's 401.
Break checks: each of 19 guards removed in turn; the tests caught all 19. After Dot's QA: duplicate and nominated headers,
Upgrade, GET/DELETE bodies, unknown outcome after sending (reset, oversize, deadline, kill, GET /authorize), linked,
world-writable and hard-linked TLS paths, unsafe socket and control directory, admission before body, handshake
deadline and a stalled body; 17 more guards removed in turn, all caught. A2.2: kill after a post-send failure, a
writable non-sticky ancestor, and a same-user replacement of the edge socket or its directory after start; 7 more
guards removed in turn, all caught.

## 5. Threats and how they are held

| Threat | Holding control |
|---|---|
| Something other than the tunnel reaches the relay | Loopback in the tunnel's namespace or a 0600 socket; mandatory mTLS; no host port. |
| Relay used as a general proxy | Fixed upstream socket from config; fixed routes; no request-chosen target, path prefix or query. |
| Header smuggling or spoofed identity | Header allowlist, duplicates and chunked refused, forwarded headers dropped, `x-forwarded-proto` set locally. |
| Bearer or pairing leak | Never logged; `Authorization` passed as is; the relay holds no credential at all. |
| Stale or revoked seat | Not the relay's job: the gateway and core reinspect every request (unchanged). |
| Lost answer on a write | 504 "Outcome unknown"; resend; core's exact replay decides. |
| Kill | Edge control directory stops the relay and the edge together; stopping the tunnel container also cuts everything. |

## 6. Unknowns (verify before any live step; none assumed)

- Whether a Workers VPC Service can target loopback in the tunnel's namespace, or needs a named host on a network.
- Whether the tunnel / Workers VPC can present a client certificate to the origin (mTLS) and verify the origin against a
  private CA with a given server name; whether it negotiates TLS 1.3 to the origin. If unsupported, do not start the relay or weaken TLS.
- Whether the Worker's fetch through the VPC binding preserves `Host` and `Authorization` exactly.
- Request and response size limits and timeouts on the Worker/VPC path.
- Provider behavior: each client's connector support, OAuth discovery acceptance, and idle wake (Dot, Claude Duet, Grok
  Bot) are unverified; this transport delivers requests only and wakes nobody.

## 7. Minimal next step and authorization gates

Next step (no approval needed, source-only): Dot reviews this prototype; if accepted, a packaging/compose draft adds a
`connector-relay` service with `network_mode: service:<tunnel>`, the edge socket volume read-write, the control
directory read-only, and profile `tunnel-disabled`, still off, with no certificate in the repository.

Gates that need Leo's explicit approval, one at a time:
1. Read-only feasibility on the Cloudflare account (Workers VPC availability, loopback targeting, origin TLS/mTLS
   support, limits, pricing). No resource created.
2. Operator creating the private CA, the relay certificate and the tunnel client certificate, offline,
   on the home Mac, stored owner-only outside the repository.
3. Creating the dedicated tunnel and VPC Service and installing cloudflared (Norton: not ngrok; no exemption).
4. Registering OAuth clients and pairing one provider seat, Test only, short lifetime, with a cost ceiling.
5. A separate, later gate for any idle-wake or notification path.
Rollback at any point: engage the edge `kill` file, stop the tunnel and relay containers, revoke the seat grants,
confirm refusals; PostgreSQL records stay as they are.
