# External Test connector edge: runtime wiring (default off, offline)

This folder runs the edge from `cloudflare-room/EXTERNAL-TEST-CONNECTOR.md` as a process: gateway plus edge plus the signed core seat-gate client. **No tunnel, hostname, token, published port, credential or provider connection is created here.** The image is not built and the compose profiles are not started by anything.

| File | What it is |
|---|---|
| `edge.mjs` | Process entry: reads `CONNECTOR_EDGE_*`, refuses to start unless `CONNECTOR_EDGE_ENABLED` is exactly `true`, listens on **one Unix socket only** (0600, in an owner-only directory), never on TCP |
| `compose.connector-edge.json` | Two services under profiles that nothing starts: `connector-edge` (no network at all; core only through core's edge link socket) and `cloudflared` (its own egress network only, no token) |
| `link-key.mjs` | Operator command that makes the edge link key once, as a core copy and an edge copy (package M) |
| `core-link.test.mjs`, `link-key.test.mjs` | The edge end to end over core's edge link socket, and the key command |
| `edge.test.mjs` | Offline tests over a real Unix socket in a temp directory, with a fake seat gate |
| `pair.mjs` | Operator pairing command bound to the edge's own settings (Claude or Dot) |
| `dot.test.mjs`, `dot-oauth.env.example` | Dot client settings tests and a fictional example |

## Trust boundary

`X-Forwarded-Proto` is not treated as proof. The boundary comes from the layout:

- **The edge has no TCP listener.** Its only way in is `/run/connector-edge/edge.sock` (mode 0600, directory 0700, owned by uid 65532).
- **Only the tunnel can open that socket.** The socket volume is mounted into exactly two containers, `connector-edge` and `cloudflared`, both running as uid 65532. No other service mounts it (a test enforces this).
- **The tunnel cannot reach anything else.** `cloudflared` is only on `tunnel-egress`, its own bridge network for the outbound connection to Cloudflare. It is not on `core` or `db`.
- **The edge cannot reach the internet, or core over TCP.** `connector-edge` runs with `network_mode: none`. It reaches core only through core's edge link socket (`/run/ai-office-edge-link/core.sock`, package M, see `ops/seat-test-runtime/EDGE-LINK.md`): owned by core (uid 999), group `AI_OFFICE_EDGE_LINK_GID` (the edge joins it with `group_add`), socket 0660 in a 0710 directory, mounted read-only. It signs with the edge link key, never the core link key, and has no database credential. There is no TCP setting to fall back to: `CONNECTOR_EDGE_CORE_URL` is refused.
- **The hop is a Unix socket, not TLS.** TLS ends at the Cloudflare edge; cloudflared reaches Cloudflare outbound over TLS/QUIC on 7844; the last hop is a local socket, so nothing crosses a network in the clear. No `noTLSVerify` anywhere.
- No `ports`, `expose`, `privileged` or token environment variable; the only `network_mode` is the edge's `none`. Both services are read-only, drop all capabilities, `no-new-privileges`, `restart: "no"`.

## Switches (all default off)

1. `CONNECTOR_EDGE_ENABLED` is `"false"` in the compose file: the process prints `connector_edge_disabled` and exits without listening.
2. Control directory (read-only bind): the edge answers only while it holds a file `run` and no file `kill`; a missing or unreadable directory counts as stopped. Read on every request and after every wait.
3. `CONNECTOR_EDGE_DUET_OAUTH` is absent: no OAuth paths at all (stage 1, Grok static header).
4. `cloudflared` is under profile `tunnel-disabled` and has no token or credentials file; its image tag is a placeholder to pin before use.
5. Stopping the tunnel container alone cuts every outside request.

## Tunnel ingress (to put in the tunnel config directory once Leo approves a tunnel)

```yaml
tunnel: TUNNEL-UUID-PLACEHOLDER
credentials-file: /etc/cloudflared/TUNNEL-UUID-PLACEHOLDER.json
no-autoupdate: true
ingress:
  - hostname: office-test.example.invalid
    path: ^/mcp$
    service: unix:/run/connector-edge/edge.sock
  - service: http_status:404
```

For stage 2 (Duet) the path becomes `^/(mcp|authorize|token|\.well-known/oauth-protected-resource/mcp|\.well-known/oauth-authorization-server)$`. This replaces the TCP origin (`http://office-connector-edge:8790`) in `tests/portable-connector-edge/cloudflared-config.example.yml`; I did not edit that file in this commit.

## Image (not built; for the runtime owner)

The named socket volume takes its owner and mode from the image's mount point when first created, so the image must create it:

```dockerfile
FROM node:22-bookworm-slim
WORKDIR /app
COPY cloudflare-room/src/office-connector-edge.mjs cloudflare-room/src/office-mcp-gateway.mjs \
     cloudflare-room/src/office-core-seat-gate-client.mjs cloudflare-room/src/office-core-service-identity.mjs \
     cloudflare-room/src/office-edge-link-key.mjs cloudflare-room/src/office-mcp-events-core-client.mjs cloudflare-room/src/
COPY ops/connector-edge/edge.mjs ops/connector-edge/
RUN install -d -o 65532 -g 65532 -m 0700 /run/connector-edge
USER 65532:65532
```

The four modules import only Node built-ins. The base image tag is a suggestion to pin by digest.

## Values the runtime owner sets

- `CONNECTOR_EDGE_CORE_SOCKET`, `CONNECTOR_EDGE_CORE_UID`, `CONNECTOR_EDGE_CORE_GID`: core's edge link socket, its owner (999) and the edge link group. Before it listens, the edge checks that this process is in that group and that the socket and its directory have exactly that owner, group and mode; a missing socket refuses the start (`core_socket_missing`) and later fails each call closed.
- `AI_OFFICE_EDGE_LINK_GID`: the edge link group ID for compose (not 999, not 0), the same value as core's override.
- `AI_OFFICE_EDGE_LINK_VOLUME`: this Test deployment's edge link volume (`ai-office-edge-link-<unique suffix>`), the same value as core's override; there is no fixed default, and the edge also refuses a missing or malformed `CONNECTOR_EDGE_CORE_VOLUME` (`core_volume`).
- `CONNECTOR_EDGE_CORE_NETWORK`: the runtime's internal core network name.
- `CONNECTOR_EDGE_KEY_DIR`: holds `key.json`, the edge's copy of the edge link key from `link-key.mjs` (0600, one link, owned by 65532). It is bound to one tenant and Test room; with the Dot client it must be the Dot room (`service_key_room` otherwise).
- `CONNECTOR_EDGE_CONTROL_DIR`, `CONNECTOR_EDGE_TUNNEL_DIR`: owner-only directories on the operator host.
- For stage 2 only: `CONNECTOR_EDGE_DUET_OAUTH=true`, `CONNECTOR_EDGE_CLIENT_ID`, `CONNECTOR_EDGE_PAIRING`, `CONNECTOR_EDGE_PAIRING_CODE` (see pairing codes below), plus a read-write owner-only bind for the pairing directory (the edge removes the pairing after use). Duet also needs the seat gate's `inspect` to return `expiresAt`; until then the edge refuses every Duet sign-in.

## Dot (ChatGPT) client settings (package L, default off)

The edge can also run the separate Dot OAuth client (see `cloudflare-room/EXTERNAL-TEST-CONNECTOR.md`). It stays off unless `CONNECTOR_EDGE_DOT_OAUTH` is exactly `true`; Dot values without that flag stop the start. `dot-oauth.env.example` shows the shape with fictional values only.

- `CONNECTOR_EDGE_DOT_CLIENT_ID`: the pre-registered client ID, never the Claude one.
- `CONNECTOR_EDGE_DOT_REDIRECT_URI`: the exact callback from that client's registration: https, no query, fragment, port or userinfo, on `chatgpt.com` or `openai.com`. Nothing here guesses or registers it.
- `CONNECTOR_EDGE_DOT_PAIRING`: an absolute file path in a directory of its own. It may not be Claude's pairing directory or the socket, control or key directory, and the directory must exist, be owned by the edge user and be owner-only (0700) before anything listens. Mount it read-write (the edge removes a pairing after use); no other service mounts it.
- `CONNECTOR_EDGE_DOT_PAIRING_CODE`: where `pair.mjs dot` writes the pairing code (see below).
- `CONNECTOR_EDGE_TENANT`, `CONNECTOR_EDGE_OFFICE_ID`, `CONNECTOR_EDGE_ROOM_ID`: the Test room this edge's gateway serves, chosen by the server. The Dot client is bound to it; request parameters cannot name a seat, tenant or room.

Operator pairing (after the Dot bearer is issued on the local operator terminal):

```sh
node ops/connector-edge/pair.mjs dot --bearer-file <owner-only bearer file> --bearer-expires-at <issue expiry, ISO> [--ttl-minutes 10]
```

`pair.mjs` reads the same `CONNECTOR_EDGE_*` settings as the edge, so the client ID, pairing path and code path are the configured ones (`--client-id`, `--out` and `--code-out` are refused). It writes the pairing once (0600, never overwrites) and `pair.mjs claude` does the same for the Claude client.

Pairing codes are file-only. The code goes to `CONNECTOR_EDGE_DOT_PAIRING_CODE` (Dot) or `CONNECTOR_EDGE_PAIRING_CODE` (Claude): a new 0600 file, created exclusively and never through a link, fsynced with its directory. Its directory must differ from every pairing directory and from the socket, control and key directories, and must exist, be yours and be owner-only; an existing file or an unsafe directory is refused, and without the setting `pair.mjs` refuses (`code_path_missing`). The code never goes to stdout, stderr or a log: the terminal shows only the code file's path and expiry. If the pairing cannot be written, the code file is removed. Do not mount the code directory into the edge: the edge refuses to start if it can list it (`code_dir_visible`). Delete the code file yourself once the code is entered.

## Shortest realistic first Test (after Leo's approvals)

1. Runtime up (Dot's existing seat-test runtime), Grok seat issued for 2–4 hours.
2. Make the edge link key with `link-key.mjs` (core and edge copies), start core with `compose.edge-link.json`, build this image, start `connector-edge` with `CONNECTOR_EDGE_ENABLED=true`, write `run` into the control directory.
3. Start `cloudflared` with the approved tunnel credentials and the stage 1 ingress.
4. Leo adds the Grok custom connector with `Authorization: Bearer <bearer>`; Dot creates one Test task for Grok.
5. Stop: write `kill`, stop `cloudflared`.

## Tests

```sh
node --test ops/connector-edge/edge.test.mjs   # offline: temp-dir Unix socket, fake seat gate, no TCP, no network
docker compose -f ops/connector-edge/compose.connector-edge.json config -q   # needs the four *_DIR/NETWORK variables set to any value
```
