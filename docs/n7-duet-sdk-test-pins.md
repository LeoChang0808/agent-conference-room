# Native Duet SDK Test image pins

Source revision `2e972f0920a19465969ed5bd276397546f8cea55` on `codex/duet-sdk`.
Use this image set together for the Duet SDK Test candidate.

| Role | Linux ARM64 local image ID |
| --- | --- |
| Edge SDK Test | `sha256:2babf93bb81c6dd8a2b6352e3daaef1bdbaf5a273847ecdb7070d4f27ddf9548` |
| Core | `sha256:e59dbca2b67e6619300b1d314f43178c7a6a7f62afa13d804626681836b872ad` |
| Relay | `sha256:ed6a3b5b0f7322338b27de0b564da5ac70dd23537f0909dbc344616faa282965` |

The Edge image runs `ops/connector-edge/duet-test.mjs` and starts disabled.
The native outer launcher selects these pins only for `profile: "duet-sdk-test"`.
Use the approved launcher checkout containing the profile integration and a separate
clean source checkout at the source revision above. The launcher loads the
profile-aware native module from its own checkout and reads the producer,
watchdog and guard sources from the exact source checkout.

Builds used the local base images and network-none. Edge dependencies came
from the existing npm lockfile and offline cache. Core reused the 13 locked
installed dependencies from verified local image
`sha256:dd1faf43e1aee84854063c604aff4c3b029a310b599b134c18cec3c9318beb9b` because the npm tarball for split2 was absent locally.
All 84 Core application files and 20 Relay files matched the source revision.

The official SDK 2.6.0 client passed initialize, list, read and contribute
using legacy Streamable HTTP with the three approved revisions
`2025-03-26`, `2025-06-18` and `2025-11-25`.
The no-header path defaults to `2025-03-26` for post-initialize requests
and was exercised through Worker, Relay and Edge handlers against fictional
meeting Core with independent readback.

## Owner configuration and commands

Start with the owner-only configuration keys and the approvals in the
[outer launch runbook](n7-outer-native-test-runbook.md). For Duet Test, add
`profile` with value `duet-sdk-test`, `coreContainerId` with the full running
Core container ID, and `coreImage` with the Core pin from the table. Set
`sourceRoot` to the clean source checkout at the exact `sourceRevision` above.
Set `edgeContainerId` and `edgeImage` to the running SDK Test Edge and its pin.
Relay is selected by the launcher. Keep the normal owner-only paths, time limits,
Worker OFF check, mTLS and fresh release approval.

The Edge container must run `node ops/connector-edge/duet-test.mjs` on
network-none. Its public socket volume must be writable there and distinct from
both the private Dot socket volume and the Core link volume. Use the Edge
control directory already mounted read-only in Edge. The Core role must
have the same link volume mounted writable at `/edge-link`. If the ordinary
Edge compose configuration explicitly sets its command, use the SDK Test command
above for the separately approved candidate Edge.

From the reviewed launcher checkout, with `CONFIG` pointing to the new owner-only config:

```sh
LAUNCHER="$PWD/ops/connector-registration-preflight/outer-native-launch.mjs"
/opt/homebrew/bin/node "$LAUNCHER" --dry-run "$CONFIG"
# After fresh release approval and independent verification of Worker OFF:
/opt/homebrew/bin/node "$LAUNCHER" --release "$CONFIG"
# To request a stop from a separate terminal:
/opt/homebrew/bin/node "$LAUNCHER" --stop "$CONFIG"
```

Dry-run checks the configuration only. Release verifies the source, local images,
running Edge and Core, and isolation before starting the transport. For rollback,
stop the Duet scope and verify cleanup per the outer runbook. Use a fresh approved
scope with the ordinary config and original Edge pin. Omit `profile`,
`coreContainerId` and `coreImage` from that config.

## Live supervisor before Worker enable

Use a dedicated owner Terminal for `--release`. Keep that command running
independently of the orchestration turn. Use another terminal for `--check-live`
and `--stop`. The watchdog is launched in its own process group and verifies
the supervisor's PID and start time. The same approved deadline applies even if
the turn ends. A signal to the supervisor triggers cleanup, and the surviving
watchdog handles supervisor death. If the entire host or all supervising
processes stop, the connector still expires without lease renewal. The owner
must check exact resource cleanup before any later attempt.

Add this owner-only config object to the Duet profile before release. Use
canonical owner-only paths. Each probe file must be regular, single-link, 0600
and reside in an owner-only 0700 directory. Use a fresh scope and a short path
for the private Unix socket.

```json
"liveProbe": {
  "bearer": "<Claude Test bearer file>",
  "ca": "<approved relay server CA file>",
  "cert": "<approved relay client certificate file>",
  "key": "<approved relay client private key file>",
  "requestId": "<current fictional meeting request UUID>"
}
```

Run `node "$LAUNCHER" --check-live "$CONFIG"` immediately before Worker
enable. This requires a response from the live supervisor and checks the
connector, writer, holder, relay, lease and actual kernel guard. It uses the
exact holder namespace to call Relay on loopback with mTLS and confirm anonymous
401 followed by authenticated readback of the selected meeting. It exposes a
fixed pass or refusal. The owner separately confirms the approved Tunnel is
Healthy and runs the deployment. A refused check or a delay in deploying
requires a new check. `started.json` is historical evidence only. Keep the
Worker disabled when any condition fails and follow the existing stop and
control-plane cleanup procedure. The health command does not deploy the Worker.

## Fixed approved Test cutoff

For a hard-cutoff run, use these two deployment values in **both** the existing
Test Worker configuration and the local environment of the seat operator and
outer launcher. Use the same UNIX millisecond integer for the launcher's JSON
`approvedUntilMs`. For the approved 2027-01-03 12:00 Taipei cutoff (04:00 UTC):

```sh
export AI_OFFICE_TEST_WINDOW=bounded
export AI_OFFICE_TEST_CUTOFF_MS=1798948800000
```

Worker variables are strings. Set them on the reviewed Test Worker only, and
verify both variables and the matching launcher JSON before enabling it. A
partial or invalid pair fails closed. A deployment with neither variable uses
its existing behavior. Use an operator image containing the cutoff check and
the updated host wrapper, which forwards the two variable names into the
existing one-off operator container. Do not start the window with previously
issued grants or use the legacy operator path to renew them.

The existing `seat issue` hours argument is still a maximum. A one-hour issue
at 11:35 Taipei expires at 12:00, and issuance or rotation begun at or after
12:00 is refused. If the database transaction crosses cutoff, it rolls back
when it detects the cutoff before commit and retains the existing pending
checkpoint fence. A commit already in flight can contain only an already
expired grant and the operator refuses delivery after cutoff.

The launcher rejects a mismatched cutoff and the live gate refuses after it.
The Worker returns 503 at cutoff without forwarding new requests, including
authorization and token routes. A response arriving after cutoff is discarded;
a mutating request forwarded before cutoff may have an unknown result. This
Worker decision needs no host watchdog. The supervisor still cleans up when
it can execute. Follow the existing kill, revoke, Worker disable and
scope-cleanup steps, and verify cleanup separately.
