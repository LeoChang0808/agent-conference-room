// N3, default off: builds Dot's triage of owner task requests for the core role
// (cloudflare-room/src/office-room-task-request-triage.mjs), only when asked for and
// only when the reviewed core functions are in their exact shape. Anything else
// refuses core's start (E_TASK_TRIAGE_UNAVAILABLE) rather than running without it.
import { createTaskRequestTriage, triageDecideFunctionState, triageListFunctionState }
  from "../../cloudflare-room/src/office-room-task-request-triage.mjs";
import { GATE_LIMITS } from "./layout.mjs";

const coded = code => Object.assign(new Error(code), { code });

/** The two functions seat_core runs, checked on the core pool in one READ ONLY transaction. */
export async function triageFunctionsReady(pool) {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY");
    const states = [await triageListFunctionState(client), await triageDecideFunctionState(client)];
    await client.query("ROLLBACK");
    return states.every(state => state === "current");
  } catch {
    broken = true;
    return false;
  } finally {
    client.release(broken);
  }
}

export async function startTriage({ pool, room, checkpoint, now }) {
  if (!(await triageFunctionsReady(pool))) throw coded("E_TASK_TRIAGE_UNAVAILABLE");
  return createTaskRequestTriage({ pool, ...room, now, enabled: true,
    gate: { limits: GATE_LIMITS.limits, requestsPerMinute: GATE_LIMITS.requestsPerMinute, cursorTtlMs: GATE_LIMITS.cursorTtlMs, checkpoint } });
}
