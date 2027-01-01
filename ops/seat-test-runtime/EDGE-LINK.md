# Edge-only core link (package M, default off)

A second Unix socket on core for the external connector edge (`ops/connector-edge`, uid 65532). It is separate from the core link that the gateway uses (`link.mjs`, `/link/core.sock`), and it has no TCP listener and no fallback to one. Nothing here is started, built or deployed.

## What is separate

| | Core link (gateway) | Edge link (connector edge) |
|---|---|---|
| Socket | `/link/core.sock`, volume `link`, 0600, 999:999 | `/edge-link/core.sock`, volume `ai-office-edge-link`, 0660, 999:`AI_OFFICE_EDGE_LINK_GID` |
| Directory | 0700 | 0710 (setgid allowed): the edge group may pass through, not list or write |
| Key | `link-secret` (`svc-seat-test-*`) | `/secrets/edge-link/key.json` (`svc-edge-link-*`), bound to one tenant and Test room |
| Host header | `core.link` | `core.edge-link` |
| Paths | seat gate, events (when on) | seat gate; events only when core runs MCP Events, and only for the Dot seat |

- **Group:** `AI_OFFICE_EDGE_LINK_GID` may not be 0 or core's own group (999), which every runtime container shares. Core checks the directory's owner, group and mode before it listens, replaces only a leftover socket of its own, and checks the socket afterwards. Anything else stops core (`E_EDGE_LINK_UNSAFE`, `E_EDGE_LINK_GID`, `E_SOCKET_PATH_TAKEN`).
- **Tenant:** core has its own tenant setting, `AI_OFFICE_EDGE_LINK_TENANT`, required whether or not core events run (missing or malformed: `E_EDGE_LINK_TENANT`). With events it must equal the events tenant (`E_EDGE_LINK_TENANT`).
- **Key:** `office-edge-link-key.mjs`. Core refuses a key with the core link key's ID or secret (`E_EDGE_LINK_KEY_SHARED`), a key that is not 0600 and its own (`E_EDGE_LINK_KEY_UNSAFE`), and a key for any other tenant, office or room than core's own, even a correctly formed one (`E_EDGE_LINK_BINDING`). Both sides derive the HMAC key from the binding with HKDF, so a request signed for another tenant or room fails the signature check, before any gate call, and writes nothing.
- **Requests:** the existing core handlers, with their own nonce cache, clock-skew window and in-flight bound: a replay, a stale time, another key, the core link's Host or any path outside the allowlist is refused. A request cannot name a seat, tenant or room.
- **Authority stays in core:** the P1 `test-seat` gate decides every operation under the room lock and checkpoint (revocation, expiry, epoch). On the events path core inspects the bearer itself and accepts only Dot, both on the first inspection and on every recheck that G1 asks for inside the transaction.

## Switches

1. `compose.json` has no edge link. Only `compose.edge-link.json` sets `AI_OFFICE_EDGE_LINK_ENABLED=true`, `AI_OFFICE_EDGE_LINK_GID` and `AI_OFFICE_EDGE_LINK_TENANT`, mounts the memory volume `ai-office-edge-link` (uid 999, that gid, mode 2710) and core's key directory read-only. Any other value of the flag, or a gid or tenant without it, stops core.
2. The control directory's kill switch holds on the edge link as on the core link.
3. The connector edge's own switches (`CONNECTOR_EDGE_ENABLED`, `run`/`kill`) are unchanged.

## Operator steps (after Leo approves; none of them is done here)

1. `node ops/connector-edge/link-key.mjs --tenant … --office-id … --room-id … --core-out <dir A>/key.json --edge-out <dir B>/key.json` (two owner-only directories). The secret is never printed.
2. Give directory A and its file to 999 and directory B and its file to 65532 (owner-only), and set `AI_OFFICE_EDGE_LINK_KEY_DIR` (A), `CONNECTOR_EDGE_KEY_DIR` (B), `AI_OFFICE_EDGE_LINK_GID` and `AI_OFFICE_EDGE_LINK_TENANT` (the key's tenant; with events, the events tenant).
3. Start core with `compose.json` and `compose.edge-link.json`, then the connector edge (`ops/connector-edge/compose.connector-edge.json`, which refers to the volume by its fixed name).

## Tests

`edge-link.test.mjs` (core side, signed clients over the socket), `../connector-edge/core-link.test.mjs` (the edge process end to end), `../../cloudflare-room/test/office-edge-link-key.test.mjs`, `../connector-edge/link-key.test.mjs`. All offline, in temporary directories, with the in-memory P1 room and fictional bearers and keys. As root they use a made-up edge group (64532); otherwise the test user's own group stands in for it.

## Gaps

- Not run in Docker here (no daemon): the tmpfs volume options, `group_add` and the cross-project external volume are checked as configuration only.
- No image mount points are added for `/edge-link` and `/secrets/edge-link`: both are always covered by a mount that sets its own owner and mode (the tmpfs volume's uid, gid and mode options; the read-only bind takes the host directory's), and Docker creates a missing mount point before the root file system is made read-only. Not verified against a daemon here.
