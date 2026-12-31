// Test only: the four task steps of the synthetic flow over real loopback HTTP.
import assert from "node:assert/strict";

const write = (type, expectedVersion, payload) => ({ schema: "ai-office.write.v1", synthetic: true, taskId: "t", attempt: 1,
  eventId: "e" + expectedVersion, expectedVersion, type, payload });
export const STEPS = [
  ["dot", write("task.created", 0, { title: "A", assignee: "claude", acceptance: [{ id: "c", check: "c", evidence: "e" }], dependsOn: [] })],
  ["claude", write("task.acknowledged", 1, {})],
  ["claude", write("task.started", 2, {})],
  ["claude", write("task.reported", 3, { checklist: [{ criterionId: "c", selfReported: "pass", inlineEvidence: "rows" }], limitations: [] })],
];

/** `who` is a synthetic test label such as "dot-a"; it is not a credential. */
export async function call(origin, who, path, input) {
  const response = await fetch(origin + path, { method: "POST", signal: AbortSignal.timeout(8000),
    headers: { "Content-Type": "application/json", Authorization: "Bearer synthetic-" + who }, body: JSON.stringify(input) });
  return { status: response.status, body: await response.json() };
}

export async function flow(origin, room, steps = STEPS.length) {
  for (const [name, input] of STEPS.slice(0, steps)) {
    const { status, body } = await call(origin, name + "-" + room, "/v1/tasks/write", input);
    assert.equal(status, 200, JSON.stringify(body));
  }
}
