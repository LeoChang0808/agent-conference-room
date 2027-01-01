# Optional ingress: unprivileged holder + one-shot installer (synthetic only)

Follow-up to the lifecycle counterexample in `n7-egress-lifecycle-proof.md`: a privileged process capable of deleting the only filter table can create an unsafe window before a polling watchdog responds. This proof removes the need for a **running** NET_ADMIN process after installation, within an isolated internal-only synthetic namespace. It does not modify the disabled ingress Compose or authorize any real traffic.

## Model and startup gate

1. Create a fresh uniquely scoped **internal-only** bridge and an unprivileged namespace holder (UID/GID 65532, cap-drop ALL, no-new-privileges, read-only, no volumes, no host ports). No app, tunnel or peer joins before installation.
2. A single transient guard joins that exact holder namespace with NET_ADMIN only. All other capabilities dropped. It starts only with both explicit synthetic enable and one-shot flags. It verifies the narrow pre-existing Docker DNS NAT baseline, runs actual nft check and install for the reviewed empty-endpoint policy, and verifies the pinned actual semantic digest `c6bd893c4e4cd5cd1ec97e1fe1b29359b3e0212eaec42b9e81bcbe735b094767`. It exits zero **before** dependents can start; failure prevents the harness from starting dependents. It never flushes rules on exit. Legacy guard-holder behavior remains only for the earlier isolated counterexample test.
3. Require transient installer container removed, only holder running, same namespace from before installation, no remaining NET_ADMIN process. Then start only unprivileged members, same holder namespace. Verify actual `/proc/self/status` capability masks CapInh/CapPrm/CapEff/CapBnd/CapAmb all zero and UID/GID 65532. Neither app nor holder has Docker socket, host network, privileged mode, or mutation mechanism. Holder is not a privileged polling watchdog.
4. Stop all dependents before holder, remove namespace/network; no automatic restart or reuse. Recreate fresh holder/network for another policy. Trusted host/Docker administrative commands are explicitly a separate authority (they can always attach privileged code); do not claim protection against arbitrary trusted administrator mutation.

## Exact build and tests

Local guard image `ai-office/egress-guard:oneshot-e5125bd` digest `4ccc239e7690c2fc6b9f2091bcc50f294c70c2bea71a56613dc921177cb32e6c`, config `4293e38b7bdd043bdc8e809bf7f34080ab0492823d9b12c5a45cd07236c2b812`. Same pinned ARM64 Node base, seven locked Debian nftables packages, existing authenticated download cache; final build with network none/pull false. Default image exits `egress_guard_disabled`, new flags false. Policy source unchanged (SHA256 `773b1861e81a3199f04ebf544e47376d2a96c5ff8a1c6df29e24c692a85cbf89`). No extra downloads, no cloudflared or real route.

`ops/ingress-egress-supervisor/one-shot-holder-test.sh` defaults OFF (exit 78). Only explicit owner-authorized disposable test may set `AI_OFFICE_RUN_ONESHOT_TEST=true`; pinned local images must exist. Test ran two independent fresh internal-only namespace rounds, with exact results:

- Installer actual nft check/load and installed digest verified, then container exited/removed; only unprivileged holder running before dependents.
- Holder network namespace unchanged; member joins that same namespace, and holder/member/peer actual five capability masks all zero. No running NET_ADMIN process after dependent startup. Three unprivileged containers only.
- Baseline TCP 7844 echoed by separately created synthetic peer. Member blocked before mutation attempt; attempted nft table deletion from non-root member failed permission; same peer blocked afterward. Peer log only baseline.
- Intended IPv4 TCP loopback 127.0.0.1:8443 still accepted within holder namespace after installer exited. This is a transport-level loopback fixture, not a fresh mTLS certificate validation; mandatory-mTLS relay already separately verified with the same source policy in the earlier isolated test.
- Each round stopped dependent first, then holder and peer; removed network. Second round recreated from scratch. No own containers/network left.

## Limits and gate decision

This is the shortest practical improvement under a trusted Docker administrator and removes continuously running rule-changing capability from the tested namespace. It is **not** proof against arbitrary host root/Docker-admin mutation, the earlier destructive drift counterexample is preserved. The outer independent egress protection and real endpoint/host/LAN/metadata/DNS/443/IPv6 denial verification must still be designed/approved for any actual uplink, or explicitly preserve the trusted-immutable-policy threat boundary with stop-before-mutation procedures accepted by the owner. An administrator must never modify policy before stopping dependent members; never reuse a namespace after install failure; never continue from an unknown policy.

No live tunnel, token, VPC service, actual Cloudflare QUIC origin/mTLS feasibility, real endpoint allowance, AMD64 image test, publication or Production authorized or verified here. Actual lifecycle/app/tunnel entry must come through a separately approved Test setup; current disabled Compose is unchanged.
