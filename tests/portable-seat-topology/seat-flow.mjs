// The fixture's seat checks against a P1 real-seat gate, shared by core's
// start-up self-check and its tests. Fictional Test data only.
const write = (taskId, type, expectedVersion, eventId, payload) =>
  ({ schema: "ai-office.write.v1", synthetic: true, taskId, attempt: 1, eventId, expectedVersion, type, payload });
export const createdFor = (taskId, assignee) => write(taskId, "task.created", 0, "e0", { title: "Fictional fixture task",
  assignee, acceptance: [{ id: "c1", check: "Fixture check", evidence: "Inline" }], dependsOn: [] });
export const acknowledged = taskId => write(taskId, "task.acknowledged", 1, "e1", {});

const fails = async (call, code) => {
  try {
    await call();
  } catch (error) {
    if (error?.code === code) return;
    throw Object.assign(new Error("E_SELF_CHECK"), { code: "E_SELF_CHECK", step: code });
  }
  throw Object.assign(new Error("E_SELF_CHECK"), { code: "E_SELF_CHECK", step: code });
};
const check = (condition, step) => {
  if (!condition) throw Object.assign(new Error("E_SELF_CHECK"), { code: "E_SELF_CHECK", step });
};

/**
 * Three seats, each on its own credential: Dot creates one task per lead; each
 * lead reads only its own; a rotated credential stops at once while its
 * replacement works. Returns the bearers that are current afterwards.
 */
export async function selfCheck({ gate, operator, bearers }) {
  for (const seat of ["dot", "claude", "grok"]) check((await gate.inspect(bearers[seat])).seat === seat, "inspect:" + seat);
  await gate.write(bearers.dot, createdFor("fixture-claude", "claude"));
  await gate.write(bearers.dot, createdFor("fixture-grok", "grok"));
  check((await gate.readTask(bearers.claude, { taskId: "fixture-claude" })).taskId === "fixture-claude", "own:claude");
  check((await gate.readTask(bearers.grok, { taskId: "fixture-grok" })).taskId === "fixture-grok", "own:grok");
  await fails(() => gate.readTask(bearers.claude, { taskId: "fixture-grok" }), "E_FORBIDDEN");
  await fails(() => gate.readTask(bearers.grok, { taskId: "fixture-claude" }), "E_FORBIDDEN");
  await fails(() => gate.write(bearers.claude, createdFor("fixture-x", "claude")), "E_FORBIDDEN");
  const rotated = await operator.issue({ seat: "grok", ttlMs: 3600000 });
  await fails(() => gate.inspect(bearers.grok), "E_UNAUTHENTICATED");
  check((await gate.inspect(rotated.bearer)).seat === "grok", "rotated:grok");
  return { ...bearers, grok: rotated.bearer };
}
