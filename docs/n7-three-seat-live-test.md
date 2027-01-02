# Native three-seat Test

Use one freshly approved isolated Test scope, one fictional issue and the same
`requestId` throughout. Use the genuine Dot private socket, Claude Duet native
connector and existing Grok Bot. Use approved existing accounts and the exact
existing Test route. If a seat needs a new login, billing, or a new external
route, stop at that seat and record the blocker. Keep Production untouched.

1. **Batch preparation.** Root verifies existing approved seat connections and
   locally issues all three Test grants before Dot opens the meeting. Do not
   rotate grants mid-meeting. Confirm owner intake, deadline, kill control, mTLS,
   lease guard and cleanup. Keep Worker disabled until the dedicated supervisor
   is running, the approved Tunnel is Healthy, and a fresh `--check-live` passes.
   Then Root uses only the existing approved Worker route. Keep the supervisor
   terminal independent of the chat turn. [Launcher and live check](n7-duet-sdk-test-pins.md)
2. **Read and contribute.** Dot calls `office_meeting_open` for the fictional
   switch inspection. Each real seat calls `office_meeting_read` and submits
   its own `office_meeting_contribute` in the current phase. Complete proposal,
   review and revision in order. Batch the three seat prompts per phase.
   Confirm phase advancement by readback after each third submission. A recorded
   local grant or successful tool listing alone does not establish participation.
3. **Decide and assign.** Dot calls `office_meeting_decide` with the nine
   seat/phase evidence references and one small workstream owned by Claude
   and verified by Grok. Use an acceptance criterion such as a three-row
   fictional switch checklist. Dot calls `office_meeting_dispatch` with the
   exact decided plan and records the returned task ID.
4. **Handoff, report and read back.** Claude reads and acknowledges its inbox
   handoff and reads its assigned task. It starts the task and posts the
   fictional checklist with `office_task_write` using `task.started` and
   `task.reported` against the current attempt and expected version. Grok reads
   the assigned workstream and checks the report against the criterion. Dot
   independently reads the persisted report and records task ID, attempt,
   version and report event ID. [Execution contract](n7-meeting-work-execution.md)
5. **Record delivery separately.** Record autonomous notification and receipt
   only when the actual seat receives a push without prompting. If manually
   reading the inbox works, record manual readback as its own result.
6. **Stop.** Root disables the Worker, engages kill, revokes all Test grants
   and owner session, requests supervisor stop, then checks exact scoped
   cleanup. Keep evidence limited to IDs, tool results and timing. Exclude
   secrets, cookies and claim codes. Never retry a write until an independent
   read resolves any unknown outcome.
