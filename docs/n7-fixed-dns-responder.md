# N7 fixed discovery DNS responder — source-only Test gate

The responder `ops/connector-dns-resolver/resolver.mjs` is a local, nonrecursive DNS prototype, not an installed resolver or a Tunnel bootstrap claim. No runtime config/CLI is delivered. Disabled or absent enablement creates no socket. Explicit enablement requires one independently reviewed, immutable approval snapshot; the caller is trusted deployment code, never a request, dynamic discovery or provider response. The source contains no real discovery records or credentials.

## Exact records and boundaries

- One approved exact SRV IN name, with two distinct approved exact target names, explicit independently reviewed priority and weight (each integer 0–65535, no default or guessed value) for each target, and fixed port 7844. The A records for each target must collectively match the complete independently approved IPv4 QUIC endpoint policy (unique canonical IPv4; deny special-use, host, gateway, LAN and local CIDRs). No resolver egress is permitted in that policy. Each target has 1–10 A addresses, no CNAME; AAAA for those targets returns NOERROR with no answer. One independently reviewed exact TXT name returns at most one printable 128-byte string or NODATA. No generic DNS names or record types.
- Unknown name/type returns REFUSED without recursion available. Malformed, compressed, multi-question, truncated, non-IN, nonstandard opcode, response, oversized or unexpected answer/authority/additional query is dropped. EDNS policy: only a single version-zero root OPT with no flags/options and advertised payload 512–4096 is accepted; response uses classic DNS with no OPT and at most 512 bytes. Question name matching is case-insensitive; responses quote the question and use a fixed safe owner pointer, never copy request RDATA. Responses do not contain external data, secrets, arbitrary redirects or recursion.
- TTL is 1–300 seconds and bounded by remaining approval validity; approval expires at most 24h after issue. Instance permanently quarantines on expiry or backward wall-clock observation. No logging or forwarding. Rotate reviewed snapshot and matching egress policy atomically via a future guarded lifecycle, not from DNS; no stale endpoint cache authority.
- The only socket is UDP IPv4 127.0.0.1:53 in the **connector network namespace**, never host or publicly published. Bind failure refuses startup. Only messages from 127.0.0.1 are answered; replies return to the request's UDP source port. No TCP server, no address/port override. No capabilities added by this module. Same-namespace process isolation and packet guard remain mandatory: this service does not authenticate local callers or prove provider ownership of addresses.

## Evidence and unverified gates

The pure tests use *.synthetic.invalid names and invented public-shaped IPv4 literals solely to exercise the exact endpoint validator. Never route or query these addresses. With the existing pinned offline Node/PG QA image in a fresh `--network none --read-only --cap-drop ALL --security-opt no-new-privileges:true` container, set `FIXED_DNS_LOOPBACK_TEST=1` and run:

```sh
node --test ops/connector-dns-resolver/resolver.test.mjs ops/connector-egress-policy/policy.test.mjs
```

The loopback case verifies an actual UDP packet to 127.0.0.1:53 with no external network or capabilities. The environment variable applies only to tests, never enables deployment. It is skipped on an ordinary host run to avoid binding the host resolver port. A Docker loopback success is not evidence that cloudflared itself uses this resolver.

Before any guarded real Test deployment:

1. A trusted operator must verify the current Cloudflare region/token routing and exact SRV/A/TXT snapshot against official records and synchronize its short validity with the approved immutable endpoint rules. This code does not discover or attest them, and does not read token data.
2. Independently prove that the exact immutable connector container's system resolver path uses **only** its same-namespace 127.0.0.1:53, by inspecting/binding its actual `/etc/resolv.conf` (if supported), no Docker embedded DNS (127.0.0.11), no secondary resolver, hidden host namespaces, search expansion to unknown names, general DNS, DoT or DoH. Validate mount ownership/read-only and rejection on mismatch; do not silently trust container-engine resolver defaults or a cloudflared virtual-origin DNS flag. Packet guard must distinguish this one local DNS path from generic localhost/LAN egress.
3. Test the exact Cloudflared 2026.12.0 resolver wire behavior (including EDNS, absolute QNAMEs, SRV priority/weight, AAAA NODATA, TXT refresh and TCP fallback denial) in a separately authorized isolated scope. No daemon run or real DNS request occurred here. If it requires unsupported EDNS semantics, TCP DNS, generic external DNS or external 443, HOLD; do not relax the guard.
4. Prove expiry/kill/restart/reviewed rotation behavior at the actual guard lifecycle, origin-only TLS verify_full with mandatory client certificate, and zero denied side effects. Container bind policy (privileged port threshold), health and restart fail-closed behavior must be verified on the exact deployment image/namespace. No live public ingress, Cloudflare token, provider identity or Production is authorized.

See [the pinned bootstrap feasibility note](n7-cloudflared-2026.12.0-constrained-bootstrap.md) and [endpoint policy](n7-egress-endpoint-policy.md).

## Additional offline resolver mount preflight

Verified with the already cached official ARM64 Cloudflared 2026.12.0 image (local image ID `sha256:9279d09c5f587cdbab2ae8caceb5ea6a9b887e003973d8af2056177e51ff5640`), and a **created, never started** holder using network-none. The connector container was created with `--network container:<holder-id> --read-only --cap-drop ALL` and an explicit bind mount read-only to `/etc/resolv.conf`. The file contains exactly 21 bytes (`nameserver 127.0.0.1\n`), SHA-256 `388b5f50173389e3c7648e1c2180883dd1c27ae7739f7b9f9de82b293f3a3b6f`. Docker inspect reported both containers created, connector HostConfig shared holder network, bind Mounts RW=false, read-only root filesystem, and ResolvConfPath matching the specified file. Docker cp from the stopped connector's /etc/resolv.conf matched the exact file byte-for-byte. Both containers were removed. No daemon, token, real DNS or external network was involved.

Reproducible stopped-container-only commands, using an isolated temporary folder:

```sh
set -eu
tmp=$(mktemp -d)
printf 'nameserver 127.0.0.1\n' > "$tmp/resolv.conf"
chmod 444 "$tmp/resolv.conf"
holder=''
connector=''
trap '[ -z "$connector" ] || docker rm "$connector"; [ -z "$holder" ] || docker rm "$holder"; rm -r "$tmp"' EXIT
holder=$(docker create --pull never --network none --read-only --cap-drop ALL \
  --entrypoint /bin/true sha256:23ff35f292070c12da559578d0102357f91d5d0b43865be84d75df42d528b19e)
connector=$(docker create --pull never --network "container:$holder" --read-only --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --mount "type=bind,src=$tmp/resolv.conf,dst=/etc/resolv.conf,readonly" \
  sha256:9279d09c5f587cdbab2ae8caceb5ea6a9b887e003973d8af2056177e51ff5640 --version)
docker inspect --format '{{.State.Status}} {{.HostConfig.NetworkMode}} {{.HostConfig.ReadonlyRootfs}} {{json .Mounts}}' "$connector"
docker cp "$connector:/etc/resolv.conf" "$tmp/copied.conf"
cmp "$tmp/resolv.conf" "$tmp/copied.conf"
```

A separate opt-in regression `system-resolver.test.mjs` was run in the pinned Node QA image using a fresh standalone network-none namespace, read-only root, cap-drop ALL, no-new-privileges and the identical /etc/resolv.conf read-only bind. It checks actual /proc/self/mountinfo (ro), exact contents, c-ares default server list, real c-ares Lookup SRV/A/TXT/AAAA NODATA/unknown REFUSED and libc getaddrinfo A via the fixed loopback responder. This passed along with the packet and endpoint tests: 15/15, zero skips. Use `FIXED_DNS_SYSTEM_TEST=1 FIXED_DNS_LOOPBACK_TEST=1 node --test --test-concurrency=1 ...` for the three test files, only within a disposable network-none container; the serialized execution avoids overlapping UDP/53 listeners. No host test is implied. Synthetic names and addresses are never used by a network client as an egress destination.

**Limits:** No cached Go toolchain was found (host standard paths and cached golang images checked); no downloads. The running Node test is not the Cloudflared runtime, not Go net.Resolver, and not a running shared-holder namespace. The stopped-container check proves mount configuration/file visibility before start, not the actual active Cloudflared namespace or connector networking. A future guarded controlled canary must independently confirm the effective runtime mount, exclusive namespace, firewall and exact Cloudflared resolver requests, no DNS outside the local responder, no TCP fallback, and shutdown/expiry. The host-side temporary mount source was immutable by convention (mode 0444), not proof of a trusted deployment ownership/anti-replacement policy. No real Tunnel authorization is inferred.
