# Native three-seat MCP Test · 2027-01-02

The native three-seat flow passed during the 17:16–17:50 Taipei Test window. Genuine Dot used private MCP, Claude Duet used the official SDK transport, and Grok Bot used the HTTPS connector. All three acted on fictional request `ba2e6d17-e0c5-47c0-a839-1301b184eb37`. The data was marked `synthetic:true` and described three fictional switches.

| Check | Observed result |
| --- | --- |
| Meeting | All three seats submitted each phase and independently read back the persisted results. Proposal reached v4, review v7, and revision v10. Dot's v11 decision referenced all nine contributions. |
| Dispatch | Task ordinal 1 assigned Claude as owner and Grok as verifier. Claude received one `tr-created` item and acknowledged it with `advanced=true` and zero pending. Task acknowledgment reached v2 and start reached v3. |
| Report | Two `task.reported` attempts returned 400 and wrote nothing. The first used the wrong payload shape. The second exceeded the 400-character field limit. A correctly shaped report of at most 250 characters succeeded at v4 as Claude, event `claude-report-a1-r3`. |
| Verification | Grok received inbox sequences 1 and 4, acknowledged them with `advanced=true` and zero pending, and independently read the task and report event. Grok identified Claude's self-chosen marker `CLAUDE-KESTREL-7Q4`, which had not been supplied in Grok's prompt. Event `grok-verify-a1-r1` linked the report and reached v5 as Grok. |
| Closure | Dot independently read the report and verification events, closed the task with `dot-close-a1` at v6, then read back the closed state. |

Participants were manually notified and pulled their meetings, tasks and inboxes. Automatic wake-up and physical equipment validation were outside this Test. The third-round observed usage delta was US$0.48. Final observed Grok account delta was US$0.71, below US$5, with no add-on purchase. The latter is an account-level difference, not an itemized provider charge.

Cleanup confirmed revocation of the three Test grants and owner session, Worker HTTP 404, supervisor `owner_stop` with `cleaned=true`, removal of scoped Edge and socket resources and temporary credentials, and logout of the isolated Cloudflare CLI. The Cloudflare dashboard showed Down with zero active replicas and routes. Local preview returned HTTP 200 and RC2 Core, PostgreSQL and Account remained running.
