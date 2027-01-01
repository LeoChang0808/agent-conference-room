# N7 Docker meeting-first acceptance plan (synthetic Test only)

The packaging patch only closes the already-tracked import/COPY/ignore graph;
imports alone do not prove real meeting orchestration or provider connectivity.
The existing connector-edge smoke and operational seat-runtime/portable runtime/
seat-topology import graph tests should pass for the final exact build. Any
later runtime modules must have their own explicit allowlist entries; never
copy an entire repository, credentials, database volumes or user files.

Before any first usable Test claim, after N7 core/owner/transport/N3 mapping
are separately reviewed and landed, repeat the isolated N5 connector-edge
pattern with a **new disposable synthetic project** and explicit Test room:

1. **Build and isolation.** Match precise Git SHA and pinned dependency/image
   digests. Keep real Production, existing previews/ports and external
   providers off. Verify gateway/core/account/PG isolation, exact edge-link
   tenant and unique dedicated volume, no host core/PG/edge bind or publish,
   default-off routes and kill switch, no external network from edge. Use
   fictional seats and owner identity only; no real user/agent credentials.

2. **Intake and genuine meeting.** Owner submits and replays the same CSRF-
   protected request, only one persistent ID. Verify zero linked execution
   tasks before all three authenticated seats participate in proposal,
   review and revision and Dot makes the immutable decision. A delayed seat
   remains visibly pending; peer round content is not exposed prematurely.
   Include cross-room, expired/revoked/stale generation and v1 unbound
   failures; decision must identify all three contributions. Read the
   owner-visible committed meeting summary/status, not fabricated activity.

3. **Atomic planned dispatch.** Use a <=3-workstream plan containing a Dot
   planning/coordination workstream and explicit Dot/Codex implementation
   under Dot, plus an independent lead-owned item. All workstream IDs, owners,
   independent verifiers and acceptance match exactly. From the private edge
   authenticated Dot dispatch path verify one request decision and exactly
   those stable task IDs in one room transaction; repeated same request
   returns same IDs, divergence/over-cap/wrong actor/cross-room/direct
   arbitrary-ID task.created reject. Fault after the first write and
   authority change before commit must roll the whole set back. Codex is
   metadata under Dot, not a fourth seat or a fabricated agent vote.

4. **Execution and review.** Each assignee uses its own fictional seat through
   the real private edge to read/ack/start/report. Designated verifier reads
   only its linked workstream; wrong or self-verification and wrong
   attempt/report reject. Rework with evidence clears verification and
   advances attempt; successful independent verification followed by Dot's
   distinct final close is durably visible in the owner list/timeline.
   Compare exact persisted task/event IDs and report/verification references,
   not UI animation. Replay events, restart controlled Test runtime, confirm
   committed state and no duplicates; repeat event mode ON and OFF.
   Genuine asynchronous external provider completion/idle Dot wake remains
   a separate acceptance test; synthetic fixtures do not establish it.

5. **Cleanup and proof.** Save secret-free pass/fail results and exact image/
   build identifiers; turn fixture kill switch on, revoke all fictional
   seat/owner grants, stop only the named disposable fixture and verify no
   listeners or running fixture containers. Preserve existing user services,
   volumes and Production OFF. No new ingress, external provider, real grants
   or paid usage without action-time approval. First external real-seat
   acceptance is a separate test once the secure route is explicitly approved.
