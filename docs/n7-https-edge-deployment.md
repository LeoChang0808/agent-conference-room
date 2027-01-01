# N7 A-ext — deployment topology and compose design for the HTTPS relay (source-only, default off)

Status: design only. Base: the A-ext commit `b3bec71` on `e790a36`; read with the current docs head `5c23295`
(runtime `abf39a1`). No resource, certificate, credential, tunnel, DNS record or account action was created, and no
compose file in the repository changes with this document: the snippet below is a proposal for Dot's packaging worker.
Relay source changes are held while Dot's QA runs. Provider wake is not assumed.

## 1. Topology

```
                      Cloudflare (C-ext)                         home Docker host (Test project only)
provider ─HTTPS─> Worker ─VPC binding─> tunnel ══ outbound only ══> ┌ netns "edge-ingress" ───────────────────────┐
                                                                    │ egress-guard (sets rules, then sleeps)      │
                                                                    │ cloudflared  ── TLS 1.3 + mTLS ──> relay    │
                                                                    │              loopback 127.0.0.1:8443        │
                                                                    └──────────────────────┬──────────────────────┘
                                                                          socket volume    │ unix (0600, uid 65532)
                                                                    connector-edge (network_mode: none)
                                                                          edge link volume │ signed unix (package M)
                                                                    core ── db network ── PostgreSQL
```

- One network namespace, **edge-ingress**, owned by a minimal `egress-guard` container. `cloudflared` and `relay` join
  it with `network_mode: service:egress-guard`. Nothing else joins it. The relay listens on `127.0.0.1:8443` inside it.
- The connector edge stays `network_mode: none`, reachable only through its Unix socket volume, shared with the relay
  (replacing cloudflared's direct `unix:` mount, which the tunnel no longer needs).
- Core, PostgreSQL, the Account service and the operator never join edge-ingress, and edge-ingress never joins `db`,
  `edge` or `preview`.
- No `ports:` and no `expose:` anywhere in this project.

## 2. Inbound boundary: mutual TLS required for real ingress

- **Real ingress (any live Test):** the relay must require a client certificate from the operator's private tunnel CA
  (`CONNECTOR_RELAY_CLIENT_CA`). Before any live step, a small follow-up source change (held now) makes that
  mandatory outside the synthetic prototype: for example, the relay refuses to start unless either a client CA is
  configured or an explicit, separately approved equivalence flag is set. Optional mutual TLS stays only for the
  offline prototype and its tests.
- **Proven equivalent, only if the tunnel cannot present a client certificate** (currently unknown): an independently
  scoped boundary accepted by Leo explicitly, consisting of all of:
  1. the relay on loopback in edge-ingress, whose only other member is cloudflared (checked at start: the relay
     refuses unless its listen address is loopback and the namespace has no interface but `lo` and the guarded uplink);
  2. cloudflared's ingress config naming exactly one origin, `https://127.0.0.1:8443`, with `originServerName` = the
     public host and `caPool` = the relay's private CA, and `http_status:404` for everything else;
  3. the tunnel reachable only by the one named Workers VPC Service (Cloudflare-side access control; to verify);
  4. negative tests (section 4) showing that no other container, the host or the LAN can open a connection to the relay.
  Without that acceptance, a missing client certificate means no live ingress.
- **Unconfirmed:** whether a Workers VPC Service can target loopback inside the tunnel's namespace (`127.0.0.1:8443`)
  at all. If it cannot, the fallback is a dedicated internal network with exactly two members (cloudflared and relay)
  and the relay bound to its address there, which needs a separately approved relay change (the prototype refuses
  non-loopback addresses) and the same negative tests.

## 3. Outbound boundary: egress isolation beyond Docker's bridge

A Docker bridge alone is not enough: by default its containers reach the host's gateway address, the LAN through NAT,
link-local and cloud metadata addresses, and IPv6 where enabled. Only cloudflared needs egress, and only to the
tunnel. Proposed controls, all inside edge-ingress, set by `egress-guard` (the only container with `NET_ADMIN`, which
applies the rules once and keeps no other capability):

| Direction | Rule |
|---|---|
| IPv4 out | Allow only TCP and UDP 7844 to the tunnel's documented edge address ranges, and DNS (53) to one fixed resolver; drop everything else. |
| Host | Drop the bridge gateway address, `host.docker.internal`, and the host's LAN addresses explicitly (before the allow rules). |
| LAN | Drop 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10. |
| Metadata and link-local | Drop 169.254.0.0/16 (including 169.254.169.254). |
| IPv6 | `sysctls: net.ipv6.conf.all.disable_ipv6=1` and an `ip6` table that drops everything, so a later IPv6 enable fails closed. |
| In | Nothing from the bridge to the namespace except established replies. |

The relay makes no outbound connection except to the edge's Unix socket. Its process has no capability, a read-only
root filesystem and `no-new-privileges`. On Docker Desktop for Mac the rules apply inside the Linux VM's namespace;
that is to be verified on Leo's machine before relying on it. If `egress-guard` cannot apply its rules, it exits non-zero
and the others do not start (`depends_on: condition: service_completed_successfully` is not enough because it must stay
up to hold the namespace; use a healthcheck that fails unless the rules are present).

## 4. Tests before any live step (negative first)

Run in the isolated Test project with the tunnel token absent, so nothing leaves the host:
1. **Inbound:** from a throwaway container on the default bridge, on the host, and from another LAN machine, connecting
   to every relay and edge-ingress address (IPv4, IPv6) fails. Only a process inside edge-ingress reaches
   `127.0.0.1:8443`, and without the tunnel client certificate its handshake fails.
2. **Outbound from edge-ingress:** connections to the host gateway, `host.docker.internal`, a LAN address (the router),
   169.254.169.254, a public address on port 443, any IPv6 address, and DNS to another resolver all fail; only the
   allowed tunnel port to a documented range would be permitted (checked without a token, so no tunnel forms).
3. **Edge and core stay private:** the connector edge has no network (`network_mode: none`); core and PostgreSQL have
   no published port; a probe from edge-ingress to `core`, `postgres` and the account service names fails to resolve.
4. **Relay behavior:** the prototype's tests (routes, headers, 16 KiB in / 256 KiB out, kill file, 503/504) run again
   against the composed services.
5. **Kill and rollback:** `kill` in the edge control directory stops the relay and the edge; stopping `egress-guard`
   removes the namespace and cuts the tunnel and relay together.

## 5. Compose proposal (for Dot's packaging worker; not added to the repository)

```json
{
  "services": {
    "egress-guard": {
      "image": "PIN-A-MINIMAL-NFTABLES-IMAGE-AND-DIGEST-BEFORE-USE",
      "profiles": ["tunnel-disabled"],
      "cap_drop": ["ALL"], "cap_add": ["NET_ADMIN"], "security_opt": ["no-new-privileges:true"],
      "read_only": true, "restart": "no", "networks": ["tunnel-egress"],
      "sysctls": { "net.ipv6.conf.all.disable_ipv6": "1" },
      "command": ["/egress-rules.sh"],
      "healthcheck": { "test": ["CMD", "/egress-rules.sh", "--check"], "interval": "30s", "retries": 1 }
    },
    "cloudflared": {
      "image": "cloudflare/cloudflared:PIN-A-VERSION-AND-DIGEST-BEFORE-USE",
      "profiles": ["tunnel-disabled"], "user": "65532:65532",
      "cap_drop": ["ALL"], "security_opt": ["no-new-privileges:true"], "read_only": true, "restart": "no",
      "network_mode": "service:egress-guard",
      "depends_on": { "egress-guard": { "condition": "service_healthy" } },
      "command": ["tunnel", "--no-autoupdate", "--config", "/etc/cloudflared/config.yml", "run"],
      "volumes": [{ "type": "bind", "source": "${CONNECTOR_EDGE_TUNNEL_DIR:?owner-only tunnel config directory}",
        "target": "/etc/cloudflared", "read_only": true }]
    },
    "connector-relay": {
      "image": "ai-office/connector-edge:test-unbuilt",
      "profiles": ["tunnel-disabled"], "user": "65532:65532",
      "cap_drop": ["ALL"], "security_opt": ["no-new-privileges:true"], "read_only": true, "restart": "no", "init": true,
      "network_mode": "service:egress-guard",
      "depends_on": { "egress-guard": { "condition": "service_healthy" } },
      "command": ["node", "ops/connector-edge/https-relay.mjs"],
      "environment": {
        "CONNECTOR_RELAY_ENABLED": "false",
        "CONNECTOR_RELAY_LISTEN": "127.0.0.1:8443",
        "CONNECTOR_RELAY_PUBLIC_HOST": "office-test.example.invalid",
        "CONNECTOR_RELAY_EDGE_SOCKET": "/run/connector-edge/edge.sock",
        "CONNECTOR_RELAY_CONTROL": "/run/connector-edge-control",
        "CONNECTOR_RELAY_TLS_CERT": "/run/connector-relay-tls/relay.pem",
        "CONNECTOR_RELAY_TLS_KEY": "/run/connector-relay-tls/relay.key",
        "CONNECTOR_RELAY_CLIENT_CA": "/run/connector-relay-tls/tunnel-ca.pem"
      },
      "volumes": [
        { "type": "volume", "source": "connector-edge-socket", "target": "/run/connector-edge" },
        { "type": "bind", "source": "${CONNECTOR_EDGE_CONTROL_DIR:?owner-only control directory}", "target": "/run/connector-edge-control", "read_only": true },
        { "type": "bind", "source": "${CONNECTOR_RELAY_TLS_DIR:?owner-only relay TLS directory, outside the repository}", "target": "/run/connector-relay-tls", "read_only": true }
      ],
      "tmpfs": ["/tmp:size=1m,mode=0700,uid=65532,gid=65532"]
    }
  }
}
```

Notes: `cloudflared` loses its direct mount of the edge socket; only the relay holds it. `CONNECTOR_RELAY_ENABLED`
stays `"false"` and the profile stays `tunnel-disabled`; the image digests, the nftables image, the rules script and the
tunnel address ranges are placeholders to fill and review before use. The relay is not in the edge image's import
graph today, so packaging it is a separate step for Dot's worker.

## 6. Limits (agreed)

16 KiB request body (equal to the edge listener's limit), 256 KiB response, 32 headers and 8 KiB of headers, 10 s per
call, 16 in flight, TLS 1.3 only unless the tunnel cannot negotiate it (then a separately approved change).

## 7. Next step and gates

Next step (source-only, after QA): the held relay change that makes mutual TLS mandatory outside the prototype, plus an
`egress-rules.sh` draft with its `--check` mode and a test that parses its rules for the section 3 table. Still no
resources.

Each of these needs Leo's explicit approval, in order: read-only Cloudflare feasibility (including loopback targeting
and origin mTLS support); accepting mutual TLS or the equivalence criteria of section 2; creating the private CAs and
certificates offline outside the repository; pinning and pulling the images; creating the tunnel and VPC Service; one
Test seat's OAuth registration with a cost ceiling; and, separately, any wake path.
