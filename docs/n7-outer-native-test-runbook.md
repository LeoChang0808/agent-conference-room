# Reviewed native outer-launch handoff (Test only, default-off)

This package is source/offline preparation, not a release. Synthetic tests do not
touch Docker, DNS, source checkout, credentials or real endpoint. Keep the old
launcher and old scope untouched. Do not copy a previous approval timestamp or
expired certificate/lease. No production, company data, purchase, provider
activation or public route creation is authorized by this package.

## Frozen prerequisites (must re-review if any change)
- Source: exact latest frozen reviewed 40-hex commit supplied in owner-only `sourceRevision`; must include P1 fix 2141ddc, consent meta/header fix bc96e7b and tracked native module's final corrected Relay pin. Root freezes the exact commit before release; clean checkout required, no floating branch/hash.
- Edge `sha256:a602dfd4b1eda52b9737d7f6dca22e8df698dc1d3a8760fe1ce8b10846cec68c` (5a802ac clientInfo compatibility, fixed-only diagnostics and meeting corrections; network-none, public socket volume only RW there; direct Dot volume is separate and never mounted by relay).
- Relay `sha256:d758e082147070149f2e1071f2adf57bb62c0500e929d37d7b87605c2b5087c5`, writer `sha256:85a9293a069756b5f8345349f8445e07c3e369c77fef3bcc302d67a86aef600c`, renewable connector `sha256:43cd1829dc5741e21a0deae1a7fa4492ddcb635c5465b7f4e0cd9890398a07aa`, holder `sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298`, exact guard `sha256:92574a09dd700634356e6488d97c73382b077d8634c36e737a6f95d2c27fe37d`. All cached; no pulls.
- Existing approved independent Test worker, VPC, named Tunnel, mandatory mTLS and correct owner credential provision must be checked by root separately, including Tunnel no extra routes and Worker disabled immediately before start. Browser Sec-Fetch-Site P1 merged 2141ddc, independent 90/90. Freeze the exact subsequent native Edge/Relay-pin commit before release; any later image or source change requires separate pin review.
- Fresh separate user approval for the next Test window. Explicit absolute deadline and earlier valid certificate cutoff; maximum 2h, minimum 3 minutes from start. No extension, retry or old session resurrection.

## Owner-only local configuration (example keys; do not put secret values here)
Root prepares new private 0700 directory and separate fresh empty 0700 scope.
Write `launch-config.json` 0600, with the following keys. Replace placeholders
locally from authorized exact current state; no secret contents in config/chat
and no credential file content read by this launcher. Token path is only mounted
RO by connector. Actual hostname must be exact approved workers.dev host.

```json
{
  "schema":"ai-office-native-outer.v1",
  "mode":"test",
  "scopeDir":"<fresh absolute canonical owner0700 empty directory>",
  "sourceRoot":"<clean exact source checkout>",
  "sourceRevision":"<exact 40-hex frozen reviewed commit>",
  "publicHost":"<exact approved test workers.dev host>",
  "edgeContainerId":"<64hex exact running corrected Edge container>",
  "edgeImage":"sha256:a602dfd4b1eda52b9737d7f6dca22e8df698dc1d3a8760fe1ce8b10846cec68c",
  "edgeSocketVolume":"<exact public edge-socket volume, never direct Dot>",
  "edgeControlDir":"<authorized Edge control directory with run/no kill>",
  "pkiDir":"<owner relay cert/key/client-CA dir>",
  "tokenFile":"<owner600 exact dedicated corrected Token file path>",
  "officialEvidenceFile":"<reviewed static official endpoint evidence file>",
  "officialEvidenceSha":"cd275cda3633796bd5322b736932cba935084e3965dd5c0fe5fd20951d551961",
  "uidgid":"<nonroot current host uid:gid>",
  "approvedUntilMs":"<integer UNIX ms of fresh user-approved cutoff>",
  "certificateNotAfterMs":"<integer UNIX ms exact certificate expiry>",
  "releaseApproval":"explicit-fresh-approved-test",
  "workerDisabledVerifiedAtMs":"<integer UNIX ms root just verified disabled>"
}
```
Integer values above must be JSON numbers, never strings. Image pins are fixed in the launcher. Source revision is the exact frozen root-reviewed commit, verified against clean checkout before any release. Worker-disabled timestamp is
a freshness check (120 seconds), **not** a substitute for independent actual
control-plane verification. Do not create real config without fresh approval.

## Commands after current prerequisites/approval only
```sh
# On reviewed local package; replace CONFIG with new exact owner600 path.
NODE=/opt/homebrew/bin/node
LAUNCHER=<owner-only absolute path>/outer-native-launch.mjs
CONFIG=<new owner-only absolute path>/launch-config.json
"$NODE" --check "$LAUNCHER"
"$NODE" "$LAUNCHER" --dry-run "$CONFIG"
# Stop before next step unless fresh approval, frozen images and Worker OFF.
"$NODE" "$LAUNCHER" --release "$CONFIG"
# Separate terminal only if user/monitor requests stop:
"$NODE" "$LAUNCHER" --stop "$CONFIG"
```
Keep launcher resident (independent watchdog owns cleanup while running).
It computes fresh authoritative six record observations, refuses changed
semantic set, verifies official static 20 endpoint set, fresh inventory and
exact four guard pins, starts only approved relay with public Edge socket,
then creates isolated writer and connector native volume. Writer-ready,
watchdog-ready and armed are required before connector. Original owner
deadline and shorter certificate/DNS TTL enforced, no automatic widening.

**Control-plane ordering:** Root verifies Worker disabled before release, then
looks for `scope/native-renewable-run/started.json` (only process running),
checks real Tunnel Healthy and expected route/replica as appropriate, independently
verifies anonymous 401 and actual authenticated seat path under the exact
authorized scope only when enabling is approved. Marker is not provider
acceptance. Stop/failure/lease/parent/producer/writer expiry: immediately disable
or revoke exact Worker route/binding per approved scope, verify transport stops
and `summary.json` cleaned true / `watch/result`, verify no scoped containers,
network or native lease volume remain. Preserve original Edge/Core/PG and direct
Dot socket. If cleanup isn't verified, do not start another Test; manually
inspect exact labels/IDs, never remove other volumes or broad resources.

## Offline reproducibility
```sh
/opt/homebrew/bin/node --check outer-native-launch.mjs
/opt/homebrew/bin/node --test outer-fake.test.mjs
```
4/4 synthetic tests: fake configuration dry-run, synthetic release refused,
bad pins/direct mount/approval/path refused, default off. Fake config uses
nonexistent paths and deliberately unusable PATH. Actual native launcher
module already passed mock-only 7/7 and network-none suite; previous native
volume actual isolated fixtures proved 15 renewals and separate writer-death
cleanup. This outer script has not run against real Test or any external service.
