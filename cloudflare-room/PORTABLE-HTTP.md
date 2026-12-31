# Portable HTTP transport (synthetic test only)

`createPortableApiServer()` starts an ephemeral listener on `127.0.0.1` only. `start()` returns its origin; `close()` closes the listener. It is health-only by default and is not a deployed HTTP service.

| Method and exact path | Purpose |
| --- | --- |
| GET `/healthz` | Process liveness, 200 or 503. |
| GET `/readyz` | Injected readiness probe, true only when explicitly successful; missing, failing, or timed-out probe returns 503. |
| POST `/v1/tasks/write` | Synthetic task write through the fixed room gate. |
| POST `/v1/tasks/read` | Read task through gate. |
| POST `/v1/events/read` | Read event through gate. |
| POST `/v1/inbox/read` | Read inbox through gate. |
| POST `/v1/inbox/ack` | Acknowledge inbox through gate. |

The five business routes require explicit `syntheticEnabled: true`, a server-owned room gate, and an injected trusted resolver. The fixture uses fake selectors, **not production authentication**. No request supplies a principal, room or grant. JSON has a 16 KiB limit, precise content type and top-level allowlist; Host/Origin and raw routes are exact. Domain errors are mapped to a generic status/code without private error detail. A full public error contract and real account/session or provider authentication are later work. Readiness is a health signal, not a substitute for checking grant and storage inside each operation. The resolver and gate must settle or be cancellable for a complete graceful shutdown; no actual provider connector is present.

## Verification

```sh
node --test test/portable-api-server.test.mjs
```

The unit suite uses ephemeral loopback HTTP and an in-memory gate. The separate PostgreSQL integration connects two HTTP instances to one throwaway cluster over a private Unix socket. It applies the fixture schema explicitly in the test and closes HTTP listeners before ending pools and removing the cluster.

```sh
ROOM_PG_BIN=/usr/lib/postgresql/17/bin ROOM_PG_CLIENT=pg node --test test/portable-api-pg.integration.mjs
ROOM_PG_BIN=/usr/lib/postgresql/17/bin ROOM_PG_CLIENT=minimal node --test test/portable-api-pg.integration.mjs
```

Use a non-root user and an isolated test environment with loopback access. The `pg` variant needs an existing node-postgres installation. The readiness probe only reads static catalogs in a read-only transaction. It checks the room table kinds, required column types and nullability, and primary and foreign keys. It neither runs migrations nor reads room records. PostgreSQL bounds catalog statement execution, while the HTTP caller separately bounds the response time and signals abort. Connection acquisition uses the supplied pool's own timeouts. The probe does not validate database grants, data contents, or a production migration manifest. This fixture opens no external listener and uses only synthetic identity selectors.
