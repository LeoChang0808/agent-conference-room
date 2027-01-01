# Real Test Tunnel registration acceptance — 2027-01-01

Scope was one disposable, outbound-only Test registration, not a deployment or an application route. On the home ARM64 Docker environment, the independently cross-checked official IPv4 UDP7844 endpoint sets (20) and fresh authoritative DNS snapshot were pinned. A transient one-shot guard loaded and read back the exact 25-entry semantic nft policy before the zero-capability member was started. The connector used the approved cached Cloudflared 2026.12.0 binary, with its token file owner-only and mounted read-only, a fixed single local resolver, no restart, no published ports, no origin or application data. Credential values, addresses specific to the operator, account identifiers, and raw manifests are deliberately excluded.

Observed Cloudflare control-plane states:

- Before launch: **Inactive**, 0 replicas, No routes.
- During launch: **Healthy**, 1 replica, version 2026.12.0, No routes.
- After launch: **Down**, then 0 replicas, No routes.
- The dedicated Test Tunnel was subsequently explicitly confirmed for deletion. Cloudflare returned the successful deletion confirmation. The local one-time token file was removed.

Runtime's measured monotonic child duration: 89,302 ms of a 90,000 ms child budget; child exited 0 (monotonic deadline, not forced). Docker start attached process exited 0 at 89,583 ms; independent watchdog cleanup verified at 90,328 ms, and a successful scoped container and network list showed none remaining. No external application route or genuine AI seat was authorized or tested. This proves actual outbound registration and bounded disconnect/cleanup only. It does not establish VPC binding / mTLS / Worker-origin reachability, OAuth, waking or collaborative task delivery. Prior offline synthetic acceptance remains separate.

Production stays disabled. The next gate uses a separate short-lived, synthetic-origin single-service VPC test; it must independently verify actual Cloudflare-mediated mutual TLS and a nonce response without public route, real database or agent data.
