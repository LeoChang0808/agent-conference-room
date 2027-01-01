# N7 full product + local ingress regression (Test only)

`ops/seat-test-runtime/full-ingress-pg.integration.mjs` is a standalone integration test, not imported by any server, Worker or runtime image. It starts a fresh fictional PostgreSQL cluster, real Account, Edge and core roles, and a local mTLS relay on a Unix socket with freshly generated throwaway CA/server/client certificates. A fake VPC binding sends the exact Worker request over that real TLS link; no real Cloudflare binding, Tunnel, public hostname, provider, account, external seat, exposed host port or existing volume is used. The Account HTTP server uses an ephemeral loopback port inside the isolated test container. The only notification is the existing in-process C7 synthetic callback.

The test verifies actual one-time owner claim, HTTP intake and CSRF/idempotency, nine contributions, Dot decision/dispatch, per-seat workstreams, independent verification/rework/close, C7 two signed exactly-once report callback receipts, scoped ACK and negative access, and PostgreSQL/core/Edge/Account restart with exact replay, owner readback, stale authority and logout. The extra Worker → fake VPC → mTLS relay → real Edge → real core probe checks OAuth metadata, anonymous 401, Grok session initialization, scoped tools and the dispatched Grok task read. That probe does not send real requests to Grok, execute OAuth with a provider, or prove Cloudflare behavior. The fixture applies only the reviewed function migration/grants to its own disposable DB; the separate role/ACL drift tests remain required.

Run in a fresh isolated Linux test environment as non-root, with Node 22+, PostgreSQL 17 binaries, OpenSSL, a supplementary non-root group distinct from the primary group, and already-installed `pg` for the second driver. No external dependencies are downloaded by the test. From the repository's `cloudflare-room` directory:

```sh
ROOM_PG_BIN=/usr/lib/postgresql/17/bin ROOM_PG_CLIENT=minimal \
  node --test ../ops/seat-test-runtime/full-ingress-pg.integration.mjs
ROOM_PG_BIN=/usr/lib/postgresql/17/bin ROOM_PG_CLIENT=pg \
  node --test ../ops/seat-test-runtime/full-ingress-pg.integration.mjs
```

Use an already available test-runner image with those prerequisites and a non-root user; if Docker is used, set `--pull never --network none --read-only --tmpfs /tmp:rw,size=768m,mode=1777 --group-add 64532`, mount a source-only checkout read-only, and do not publish ports or mount existing database volumes. The temporary fixture creates and removes all state; the PG socket never uses TCP. There is no runtime/image manifest change. A missing supplementary group produces an explicit skip and is **not** an acceptance pass.

Independent pre-retention evidence on combined candidate `cf893d92` (2027-01-01): PostgreSQL 17 minimal-driver and node-postgres-driver runs each passed 11/11 tests, zero skips, using the real local chain described above. This evidence is source/local synthetic only; actual Cloudflare Worker/VPC binding normalization and cancellation, Tunnel connectivity, external OAuth and Agent read/action/wake remain separate gates.
