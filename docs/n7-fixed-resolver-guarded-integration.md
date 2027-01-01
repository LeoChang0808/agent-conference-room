# Fixed resolver + one-shot local-DNS policy — actual isolated integration

Base `b69a1cac88778b373be7b22dd80283fd832d67c8`. The previously accepted fixed discovery resolver is run from its exact repository source inside the verified unprivileged one-shot local-DNS namespace. This is **synthetic UDP-only evidence**, not a real resolver configuration for cloudflared, and no tunnel/worker/provider or actual external endpoint is connected.

The explicitly gated harness `ops/ingress-egress-supervisor/fixed-resolver-integration-test.sh` defaults OFF (exit 78). Its one-shot guard is the existing cached ARM64 image `109b9c3b7b68063848586d015b9746fd0f6fe3d40f3bc85c9ecafd0b3423d233`; accepted policy source SHA256 `6d36f0897a0241b420e6d3066ffb60bfbe0fa699daa20e0765910d583326c0ea`, installed semantic digest `eefc7f751a7957111bef31ade93d9e7663e6855dab4c7b42a56fbd85230375ad`. No new image, package download, network privilege or port publication. One disposable internal-only namespace, transient guard-only NET_ADMIN installer exits before dependents, holder shares namespace with actual resolver fixture; fixture nonroot UID65532 and CapInh/CapPrm/CapEff/CapBnd/CapAmb all zero. Only synthetic peer is on the new internal bridge.

Exact two source modules were streamed with SHA256 into fresh disposable tmpfs (no host source mount or existing data volume); bytes verified before import:

- `ops/connector-dns-resolver/resolver.mjs`: `be38613c3a2b7867b1d1fdfdb3c4d3990dbd96f2a3ebf2560332a29d0e39abc9`
- `ops/connector-egress-policy/policy.mjs`: `e6193c18325a6e5bda898be7c911609521f4e36164c6030111682177407f6351`

Actual `startFixedDns` called first OFF (no enabled socket), then with exact synthetic approval containing two fictional public-shaped A literals as response data, never destinations. DNS messages went only to 127.0.0.1 UDP53. No DNS query to Docker's embedded resolver, actual public DNS, physical host/LAN or Internet.

| Actual UDP test | Result |
|---|---|
| SRV | two exact fictional targets, each port 7844, bounded TTL |
| A | both exact approved fictional IPv4 records |
| AAAA | NOERROR/NODATA, no IPv6 answer |
| TXT | exact approved fixture feature |
| Unknown name and ANY | REFUSED, no recursion available |
| Known synthetic nonlocal peer UDP53 | baseline ordinary isolated client reached; guarded marker blocked, peer log only baseline |
| Resolver close | no further UDP response |

Actual resolver closes, tmpfs source data removed, all own containers and internal network cleaned. User authorization for isolated test required; no claim of arbitrary privileged host mutation protection. This verifies the real fixed resolver and guarded local DNS policy work together for the fixture. It does not verify cloudflared system resolver configuration/SRV discovery, real approved names or addresses, resolver lifecycle single-service ownership in a live setup, actual QUIC/Cloudflare VPC origin mTLS, real endpoint allow policy, external port behavior, or AMD64. Keep Worker/Cloudflare Tunnel and Production disabled; no actual provider or live activation authorization from this result.
