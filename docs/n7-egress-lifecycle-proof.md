# Optional ingress guard lifecycle: isolated proof and live HOLD

Base: accepted synthetic guard/test source `e5125bdb8d079eedab94ba9cbead4bfe75e60d46`. The user-authorized scope is disposable internal-only testing. No real tunnel, endpoint, token, route, public port, host/LAN probe, physical network change, existing volume or production service. The source-only disabled Compose remains unchanged.

## Evidence and scope

`ops/ingress-egress-supervisor/lifecycle-test.sh` defaults OFF (exit 78). It runs only on explicit client authorization for the exact cached ARM64 guard image `2d4249eeee059dbdad72a6264debadae5c1035ce381f773e081d807cd6ef272e` and pinned official Node base. It creates a unique Docker internal-only bridge and an intentional synthetic peer accepting TCP 7844. The guard is the only new container with NET_ADMIN; the member shares guard's namespace without capabilities, as non-root. The host-local proof uses Docker CLI only, never mounts the Docker socket into a container, never touches a real host/LAN endpoint, never changes host firewall settings, and removes only exact IDs carrying this invocation's label. No automatic restart.

A synthetic check-and-stop routine compares **actual** installed table digest, the exact guard/member IDs and label, running state, declared namespace and both containers' real network namespace inode. A missing/unreadable table, digest mismatch, namespace mismatch or stopped guard removes the member first, then guard, and verifies both exact IDs absent. It is a one-shot lifecycle test, **not** a continuously deployed watcher or a no-window guarantee.

The pinned observed semantic digest is `c6bd893c4e4cd5cd1ec97e1fe1b29359b3e0212eaec42b9e81bcbe735b094767` for the actual established guard policy. `policy-digest.mjs` retains order-sensitive rules and all substantive fields, normalizes only handles/metainfo/dynamic counter numbers, verifies the table/default-drop chain and empty endpoint sets, and refuses invalid shapes. It never learns a new expected digest during a check. The pinned value must change only for a new separately reviewed policy/image/platform. Static tests verify digest invariance and drift/refusal.

| Synthetic verification | Observed |
|---|---|
| Baseline from a normal member of the isolated bridge | One explicit TCP 7844 message reached the synthetic peer |
| Guard/member share same namespace and exact policy digest | Supervision check healthy; guarded TCP denied |
| Stop original guard process, leaving original non-privileged member running | Same peer TCP still denied; kernel rules persist behaviorally with the surviving namespace member. No privileged read from stopped guard was attempted. |
| Check after guard loss | Unhealthy; member and guard removed, both exact IDs absent |
| Fresh guard and member, no reuse of old IDs | Exact policy digest/namespace verified; TCP denied |
| Add one extra non-permissive drop rule inside this new guard's own namespace | Digest changed, TCP still denied; unhealthy and stop-all verified |
| Fresh pair then delete only its test table while the member is present | **Counterexample:** one synthetic message reached peer before host-local check. Check rejected missing table, removed member and guard immediately; both exact IDs absent. |
| Peer log and cleanup | Exactly baseline plus explicit destructive-drift counterexample; no other probe marker delivered. All own containers/network removed. |

The destructive drift test is intentional, confined to the synthetic peer on the newly created internal-only network. Its expected counterexample is not counted as a successful security gate. The script requires it as evidence of the limit, not an action to repeat outside this authorized test.

## Design decision: separate outer safety boundary or trusted policy immutability

The tested kernel rule persistence on guard **process loss** plus scoped stop-all on check is useful. Read-only watchdog checks, Docker health ordering, process alive and rule digest cannot by themselves prevent a packet in the period **after a privileged policy mutation and before detection**. Changing the polling period cannot close that race. Restarts also must not reuse stale namespaces or resume dependents before exact new policy/namespace validation. A live guard must not flush rules when stopping; stop all dependent members before authorized mutation/removal.

Shortest safe next step before a live uplink: separate one-time policy installer from the runtime process, permanently drop its NET_ADMIN capability after verified atomic installation, do not provide a Docker socket or rule mutation mechanism to any relay/tunnel process, keep all trusted mounts immutable, supervise exact labels/namespace/digest from an authorized host-local controller, and stop all members **before** any trusted maintenance/restart can mutate policy. Verify actual privilege drop and restart/kill semantics in a new approved synthetic test. This provides a meaningful invariant against unprivileged processes; it does not protect against a trusted host/root/Docker administrator deliberately deleting policy.

If the requirement is egress resilience even under arbitrary inner policy drift, an independent non-bypassable outer routing/egress boundary is required before any external network is attached: deny host/LAN/link-local/metadata/IPv6 and arbitrary DNS/443 independently of the inner guard; allow at most exact reviewed provider endpoint/transport through it; require verified mTLS and hard fail-closed policy-loss lifecycle. A gateway design must not share the inner NET_ADMIN authority. This is a separate design/approval, not implemented here. Neither a monitor nor an additional table controlled by the same mutable privilege is proof of instantaneous fail-closed behavior.

Thus current isolated guard + lifecycle proof **does not authorize a live canary**. Do not create a tunnel or VPC service, attach real uplink, publish route or enable OAuth on this evidence. Actual provider QUIC/mTLS, immutable mounts, endpoint policy and independent safety boundary remain distinct gates.
