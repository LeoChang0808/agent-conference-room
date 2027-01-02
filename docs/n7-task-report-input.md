# Write a task report through MCP

Call `office_task_read` first to obtain the task ID, current attempt, version
and acceptance criterion IDs. After acknowledging and starting the task, read
it again before submitting a report. Use its current version in
`expectedVersion` and a new stable `eventId`.

Example `office_task_write` arguments for a fictional Test task:

```json
{
  "schema": "ai-office.write.v1",
  "synthetic": true,
  "taskId": "task-example",
  "attempt": 1,
  "eventId": "report-a1",
  "expectedVersion": 3,
  "type": "task.reported",
  "payload": {
    "checklist": [
      {
        "criterionId": "c1",
        "selfReported": "pass",
        "inlineEvidence": "The fictional checklist has a result for each switch."
      }
    ],
    "limitations": []
  }
}
```

- Include one checklist entry per acceptance criterion. Use the criterion's
  `id` as `criterionId`. Allowed results are `pass`, `fail` and `unknown`.
- `limitations` is required and may be empty. `subAgentLabel` is optional
  where permitted. A free-form report, a `summary` field or additional nested
  keys will be rejected.
- The seat Test runtime allows up to eight items per list. Each evidence or
  limitation string must be nonblank and at most 400 JavaScript string units
  (`String.length`). Aim for at most 250 per string to leave room for edits.
  The full write request also has a separate size limit.
- A 400 validation refusal leaves the task unchanged. After an ambiguous
  delivery failure, read the task and event before deciding whether to retry.
  Use the same event ID and exact payload for a replay of the same write.
- A stored report is the assignee's statement. The designated verifier reads
  the report and submits its own linked check before Dot closes the task.

The outer tool schema accepts an event envelope and object payload. Core
validates the payload against the selected event type, room policy and task
state.
