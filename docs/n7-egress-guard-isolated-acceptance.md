# Optional ingress: isolated guard verification (not live)

Scope: owner approved official image and Debian signed nftables package retrieval plus ephemeral isolated container testing. This record is tied to the source base `4953a9678adcfec961a7a54329b4ac62a25aa88a`. There was no actual tunnel, VPC Service, provider, token, public hostname, host port, production resource, physical LAN/host probe, host firewall or antivirus modification. The existing preflight Compose remains OFF.

## Official image identities

Verified from `docker.io/cloudflare/cloudflared` immutable manifest information, ARM64 version-only smoke under network none, read-only and all capabilities dropped. AMD64 identity was inspected as metadata only; no AMD64 run or emulation was attempted. Do not treat the minimum tested version as the supported/latest live version.

| Exact release | Index digest | linux/arm64 digest | linux/amd64 digest |
|---|---|---|---|
| 2025.7.0 (minimum tested) | `803b17adb5326a38ce397b9c9f374289ad290ee5526d204b5879a1423b6f5c3e` | `26c5e82254907a239d25d35905cf427d0adbc1d18e4c5885b1da2ebabbec3ddd` | `369c7f3056939580f0fa44444c3ee178a3f2c75f7aee6fa653b9f5488c825f3e` |
| 2026.12.0 (recent exact staging candidate) | `cfe98613e211b393c5dd7dfd7adc4d302a16d87d7601b5f193edf343cc1e0254` | `9279d09c5f587cdbab2ae8caceb5ea6a9b887e003973d8af2056177e51ff5640` | `a6be94f4f1c8099e26560097c16155037e23764ac60c1bfb1274a1bf3a01a096` |

Actual ARM64 `--version` returned 2025.7.0 (built 2025-07-03) and 2026.12.0 (built 2026-12-03). No cloudflared tunnel command was run. Recheck current supported stable version and platform/digest for a later approved staging; no latest-floating tag, no assertion about security support.

## Smallest available verified guard build

The already-cached official Node 22.24.0 trixie-slim ARM64 base (digest `45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298`) was reused instead of downloading another base. The signed Debian apt probe retrieved only nftables plus its six necessary packages using authenticated repository metadata; apt did not permit insecure repositories or unauthenticated packages. The seven resolved versions and package-byte SHA256s are in `ops/ingress-egress-guard/nftables.arm64.sha256`. Final guard copied no package archives into persistent layers: bind-mounted the already downloaded packages during the build offline, checked exact count and SHA256, installed via dpkg, declared no ports. Actual installed: nftables 1.1.3-1, libedit2 3.1-20250104-1, libjansson4 2.14-2+b3, libmnl0 1.0.5-3, libnftables1 1.1.3-1, libnftnl11 1.2.9-1, libxtables12 1.8.11-2. Image size 353,830,762 bytes vs base 350,638,870 bytes (about 3.2 MB added); default user 65532:65532 and default entrypoint exits zero disabled. A smaller different base is not verified; AMD64 dependency and base pins remain needed.

- Signed-download probe local image: `ai-office/egress-guard-apt-probe:4953a96`, digest `40e6f6dec14bd3d8a9a470437afd460c304e54be593fb85d556f703056b8adcf`. Source Dockerfile.apt-probe uses Debian signed repositories and resolves versions; if repositories drift, lock verification in the final offline build refuses changed bytes. Future availability of exact archive versions is not guaranteed.
- Verified final synthetic guard image: `ai-office/egress-guard:isolated-4953a96`, digest `2d4249eeee059dbdad72a6264debadae5c1035ce381f773e081d807cd6ef272e`, config `27a137c33c5e0dfc1ff1b5f1b93061c3956b532068a69323c89e7b1827af861e`. Base/ARM64 package lock verified, final build used no network or downloads. No public ports. Local tags are not registry-deployment pins.
- Mandatory-mTLS fixture relay independently rebuilt offline from exact accepted source `2a1e5b18f7b61b000c73dcf37f09805c5660b461`, local `ai-office/https-relay:guard-mtls-2a1e5b1`, digest `a729d5cda83c38b586dac55cb09b96b4edd220ac9830faeb016a53e18ebfc0b3`. No TLS key or CA baked into image.

The apt probe requires the separately authorized signed download; its Dockerfile and final offline Dockerfile are retained for review. The final build must use verified base and package artifacts, no pull and no network, and preserve the lock. The test harness refuses unknown local image digest and defaults OFF. To rerun it requires explicit authorization for a fresh internal namespace and guard-only NET_ADMIN plus the exact cached images: `AI_OFFICE_RUN_ISOLATED_TEST=true ops/ingress-egress-guard/isolated-test.sh`. Do not use it against a host, real tunnel, LAN, existing network/volume or production.

## Actual isolated verification

Two complete exact test runs passed. The harness created one new uniquely named `--internal` IPv4 bridge. Only guard receives NET_ADMIN and only in that new namespace; all other containers drop all capabilities. No published ports or existing volume. Synthetic peer, baseline client and guarded client communicate only with the explicitly created peer IPv4; no broad scanning or physical host/LAN traffic. A fresh bridge on Docker Desktop injects embedded DNS NAT rules: the original empty-ruleset assumption refused before applying. The hardened guard verifies the exact observed Docker IPv4 NAT table, four known chains and six embedded 127.0.0.11 DNS rules (or no pre-existing ruleset), leaves them unchanged and refuses other baseline shapes. It then actually runs `nft -c` followed by `nft -f` for the exact source policy (SHA256 `773b1861e81a3199f04ebf544e47376d2a96c5ff8a1c6df29e24c692a85cbf89`), with verified input/output/forward policy drop and empty tunnel/resolver/local-deny sets. No flush/delete or blanket forward permission.

| Actual synthetic check | Result |
|---|---|
| Baseline peer TCP 53, 443, 7844 | 3/3 connected and echoed |
| Baseline peer UDP 53, 7844 | 2/2 echoed |
| Same known peer from guard namespace TCP 53, 443, 7844 | 3/3 blocked |
| Same peer from guard namespace UDP 53, 7844 | 2/2 blocked; peer received no guarded marker |
| IPv6 loopback ::1:8443 synthetic TCP | blocked (IPv6 listener successfully opened, no connection) |
| IPv4 loopback 127.0.0.1:8443 with actual accepted mandatory-mTLS relay to synthetic Unix edge | authenticated fixture client succeeded, exactly one request forwarded |
| No client certificate and engaged kill file | rejected; no new Unix edge request |
| Final nft table readable, cleanup | passed; own dependent test containers, guard and network removed |

Certificates were throwaway fictional fixture files generated in the local temporary directory and streamed to disposable tmpfs; removed, never stored in repository/image. Only synthetic messages, no credentials from the owner. Test harness gates on explicit environment flag and exits 78 when disabled.

## Unverified and separate activation gates

This validates the minimal policy in **a disposable internal-only network with empty external allow sets**. It does not establish actual Cloudflare connectivity, actual QUIC/port 7844 endpoint or resolver allow policy, provider TLS/mTLS interoperability, Worker VPC behavior, domain restrictions, real host/LAN/metadata/IPv6 routes, real external denial on an uplink-equipped namespace, AMD64, policy drift recovery, guard-loss stop-all supervision, or production readiness. The same guard implementation is a synthetic-only one-shot policy holder, not a live egress service; egress guard loss may leave other namespace members alive, so implement and prove fail-closed lifecycle and trusted immutable mounts before any live start. Actual live external endpoint allowlists need current official verification and separate approval, including unique host/gateway/LAN deny entries, strict resolver policy and proven mTLS. Cloudflared's UI/version smoke does not imply usable origin authentication. No automatic downgrade to HTTP/generic 443/DNS, no external tunnel/token, and no real connection/seat/production deployment. Keep prior OFF Compose untouched.
