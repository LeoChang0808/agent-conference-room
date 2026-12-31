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

The five business routes require explicit `syntheticEnabled: true`, a server-owned room gate, and an injected trusted resolver. The fixture uses fake selectors, **not production authentication**. No request supplies a principal, room or grant. JSON has a 16 KiB limit, precise content type and top-level allowlist; Host/Origin and raw routes are exact. Domain errors are mapped to a generic status/code without private error detail. Full public versioned error contract, schema/readiness implementation, pool shutdown and real account/session or provider authentication are later work. Readiness is a health signal, not a substitute for checking grant and storage inside each operation. The resolver and gate must settle or be cancellable for a complete graceful shutdown; no actual provider connector is present.

## Verification

```sh
node --test test/portable-api-server.test.mjs
```

Real ephemeral loopback HTTP against a synthetic in-memory gate, including default-off routes, availability probe, context rejection, retries, body bounds and listener closing. No actual PostgreSQL schema probe, external network, Docker runtime or production access was tested here. The next integration slice will inject a PostgreSQL pool and authoritative readiness check, then exercise a private Docker service without publishing host ports.
