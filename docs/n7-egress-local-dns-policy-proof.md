# Narrow local resolver policy — isolated synthetic proof only

Base: accepted one-shot and bootstrap design `77c675c97778bee9accd82ece6f20a9e443f6a44`. No changes to the disabled ingress Compose, cloudflared config, actual resolver service, tunnel, token, VPC, host/uplink, provider or production. This is only the policy/namespace boundary, not an implementation of the independent fixed nonrecursive DNS server.

## Profile and exact security boundary

The accepted baseline remains default. The additional `AI_OFFICE_EGRESS_GUARD_LOCAL_DNS_SYNTHETIC` flag is false in the image and must be exactly true **with** enabled synthetic one-shot mode. A request for local DNS without one-shot is refused before nft is touched. Guard verifies the pinned local DNS policy source SHA256 before applying, verifies the actual semantic table digest after load, then exits before dependents. No learned policy digest or external endpoint input at runtime; stop all members and recreate namespace to change profile. The guard never flushes the table.

- Local DNS profile `ops/connector-edge/egress-policy.local-dns.proposal.nft` accepts only exact IPv4 loopback `127.0.0.1 -> 127.0.0.1 UDP destination 53` and matching established response from UDP source 53, plus the existing exact TCP 8443 request/established-response loopback exception. Both directions require interface lo and exact source and destination. No generic lo or 127/8 allow.
- Input/output/forward default drop; IPv6 drops before exceptions, invalid drops; remaining 127/8, host/LAN/private/link-local/metadata/bogon deny rules stay. No TCP DNS, DoT/TCP 853, HTTPS 443, arbitrary loopback/peer, or external destination allowed. **No tunnel/resolver allow sets or rules exist** in this profile, so it cannot actually connect to Cloudflare endpoints.
- Docker's embedded resolver at 127.0.0.11 is not used. The precise installed rules only allow 127.0.0.1:53 UDP; anything else in 127/8 drops, even when the existing embedded-DNS NAT baseline rewrites its destination port. We deliberately did **not** query 127.0.0.11 to avoid escaping to real DNS. Other loopback-address and synthetic nonloopback peer negatives were actually exercised.
- This is a network namespace packet rule, not process authorization. All same-namespace members could send to the exact local resolver. The future single trusted resolver service must bind only 127.0.0.1 UDP53 before clients start, use explicitly reviewed fixed nonrecursive records and no forwarding/upstream/fallback, enforce exact query policy, validate actual process/socket ownership, stop dependents if resolver fails, and avoid other untrusted members. The system resolver must explicitly target this local endpoint with no Docker/default/external nameserver fallback. No DNS/TCP fallback if truncation/size or client behavior requires it; stop and separately review rather than widen the policy. Cloudflared's virtual-origin resolver option is not proof of its system discovery behavior.
- Same trusted Docker administrator caveat as one-shot proof: exact pinned policy plus no running NET_ADMIN process after installer exit mitigates unprivileged mutation, not deliberate privileged host/Docker mutation. No real egress or live canary authorized.

## Exact evidence

ARM64 offline image local `ai-office/egress-guard:local-dns-77c675c`, digest `109b9c3b7b68063848586d015b9746fd0f6fe3d40f3bc85c9ecafd0b3423d233`, config `f04a8023014444e72bcc2257efff8a43e7aa606ce46cae2c9a0b987da93c51c4`. Same pinned base and previously authenticated Debian package lock; no new download. Default entrypoint disabled. Reviewed source SHA256 `6d36f0897a0241b420e6d3066ffb60bfbe0fa699daa20e0765910d583326c0ea`, measured/pinned installed semantic digest `eefc7f751a7957111bef31ade93d9e7663e6855dab4c7b42a56fbd85230375ad`. Existing baseline source SHA256 `773b1861e81a3199f04ebf544e47376d2a96c5ff8a1c6df29e24c692a85cbf89` and actual semantic digest `c6bd893c4e4cd5cd1ec97e1fe1b29359b3e0212eaec42b9e81bcbe735b094767` remain unchanged.

Static exact policy/digest tests 4/4 passed. Explicitly gated (default exit 78) `AI_OFFICE_RUN_LOCAL_DNS_POLICY_TEST=true ops/ingress-egress-supervisor/local-dns-policy-test.sh` ran both baseline and local-DNS profiles in separate disposable internal-only namespaces, transient NET_ADMIN guard only, unprivileged fresh holder. No member starts before installer returns and is removed. Packet fixture uses arbitrary fictional echo datagrams to synthetic local/peer responders, not real DNS queries or a live resolver. All network targets are created within the synthetic test. Both rounds completed and removed own containers/network.

| Verified isolated behavior | Baseline | Local DNS opt-in |
|---|---|---|
| Local resolver profile without one-shot | refused | refused |
| Synthetic nonloopback peer UDP53 reachable from normal isolated peer | yes | yes |
| 127.0.0.1 UDP53 | denied | allowed, exactly one response |
| 127.0.0.1 TCP53 | denied | denied |
| Other loopback 127.0.0.2 UDP53 | denied | denied |
| Same nonloopback peer UDP53 in guarded namespace | denied | denied |
| IPv6 ::1 UDP53 | denied | denied |
| Existing 127.0.0.1 TCP8443 loopback | allowed | allowed |
| Synthetic peer receipt log | baseline only | baseline only |

Unverified: actual fixed resolver behavior, system DNS configuration and fallback, actual cloudflared SRV/A/AAAA queries, actual QUIC/TLS/mTLS to Cloudflare, official endpoint allowlists or actual host/LAN/uplink traffic. mTLS relay functionality was independently tested earlier; here TCP8443 is a transport boundary fixture, not a new cert test. No real ambient DNS query was sent. AMD64 guard package/base lock and kernel test remain pending. General resolver, external address or real entrypoint require separate approval.
