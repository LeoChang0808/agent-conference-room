# N7 fixed discovery DNS responder — source-only Test gate

The responder `ops/connector-dns-resolver/resolver.mjs` is a local, nonrecursive DNS prototype, not an installed resolver or a Tunnel bootstrap claim. No runtime config/CLI is delivered. Disabled or absent enablement creates no socket. Explicit enablement requires one independently reviewed, immutable approval snapshot; the caller is trusted deployment code, never a request, dynamic discovery or provider response. The source contains no real discovery records or credentials.

## Exact records and boundaries

- One approved exact SRV IN name, with two distinct approved exact target names, priority/weight zero and port 7844. The A records for each target must collectively match the complete independently approved IPv4 QUIC endpoint policy (unique canonical IPv4; deny special-use, host, gateway, LAN and local CIDRs). No resolver egress is permitted in that policy. Each target has 1–10 A addresses, no CNAME; AAAA for those targets returns NOERROR with no answer. One independently reviewed exact TXT name returns at most one printable 128-byte string or NODATA. No generic DNS names or record types.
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
