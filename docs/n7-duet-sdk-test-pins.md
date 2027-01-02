# Native Duet SDK Test image pins

Source revision `2e972f0920a19465969ed5bd276397546f8cea55` on `codex/duet-sdk`.
Use this image set together for the Duet SDK Test candidate.

| Role | Linux ARM64 local image ID |
| --- | --- |
| Edge SDK Test | `sha256:2babf93bb81c6dd8a2b6352e3daaef1bdbaf5a273847ecdb7070d4f27ddf9548` |
| Core | `sha256:e59dbca2b67e6619300b1d314f43178c7a6a7f62afa13d804626681836b872ad` |
| Relay | `sha256:ed6a3b5b0f7322338b27de0b564da5ac70dd23537f0909dbc344616faa282965` |

The Edge image runs `ops/connector-edge/duet-test.mjs` and starts disabled.
The existing native launcher validates its own pins. These candidate pins
are for Dot's independent review before any launcher update or Test release.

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
