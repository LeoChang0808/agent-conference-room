// Synthetic poll recovery and the simulated acceptance execution gate for Dot.
// Default off, test only, imported by no Worker. Nothing is woken or executed,
// and there is no provider, route or credential here.
//
// The persistent inbox is the source of truth; push is only a hint. Recovery
// walks every position whatever its dispatch state, and records a current report
// through the same receipt and start logic as push, so both together produce one
// start. It neither reads nor moves ackInbox progress: reading an item is not
// accepting it. The gate then re-reads the grant and the task before it writes
// one execution-ready marker.
//
// Each walk keeps its own cursor, naming the last position and its sequence.
// The server fixes the room and the grant; a call takes no arguments.

import { bindRoomOutbox, integer, LIMIT_BOUNDS, sound } from "./office-room-outbox.mjs";

const BOUNDS = { batchSize: LIMIT_BOUNDS.batchSize };

/**
 * One bounded pass in one transaction. `visit` returns whether its position is
 * settled; the cursor only moves over an unbroken run of settled positions.
 */
function walker(room, name, visit) {
  const record = `${name}-cursor:dot`, schema = `ai-office.${name}-cursor.v1`;
  return () => room.run(async tx => {
    await room.authorize(tx);
    const last = await room.inboxLast(tx);
    const stored = await tx.get(record);
    let from = 0;
    if (stored !== undefined) {
      sound(room.owned(stored, schema, ["position", "seq"]) && integer(stored.position, 1) && stored.position <= last);
      // One anchor is checked: it must still be the same committed item, and settled.
      const anchor = await room.committed(tx, stored.position);
      sound(anchor.seq === stored.seq && await visit(tx, anchor, { write: false }));
      from = stored.position;
    }
    const done = [];
    let settled;
    let contiguous = true;
    const end = Math.min(last, from + room.limits.batchSize);
    for (let position = from + 1; position <= end; position++) {
      const found = await room.committed(tx, position);
      // A damaged dispatch entry stops recovery too; its state does not matter.
      await room.readEntry(tx, position, found.seq);
      contiguous = await visit(tx, found, { write: true, done }) && contiguous;
      if (contiguous) settled = { position, seq: found.seq };
    }
    if (settled) await tx.put(record, room.scoped(schema, settled));
    return { seqs: done, more: (settled?.position ?? from) < last };
  });
}

const isReport = event => event.type === "task.reported";

/** Records every current report in the inbox that push has not delivered. */
export function createDotReportRecovery(options = {}) {
  const room = bindRoomOutbox({ ...options, recipient: "dot" }, BOUNDS);
  const visit = async (tx, found, { write, done }) => {
    if (!isReport(found.event) || !await room.reportState(tx, found.event)) return true;
    if (!write) {
      const receipt = await room.readReceipt(tx, found.seq);
      return Boolean(receipt && await room.readStart(tx, found, receipt));
    }
    if ((await room.accept(tx, found, { hintExpires: false })).started) done.push(found.seq);
    return true;
  };
  return Object.freeze({ reconcile: walker(room, "recovery", visit) });
}

/**
 * A read-only look for the hint path: whether Dot's inbox has positions past the
 * recovery cursor, and which one is newest. It writes nothing, so a hint built
 * from it can neither receive, start nor prepare anything. The cursor anchor is
 * checked as the walk checks it, apart from the settled test, which is recovery's.
 */
export function createDotRecoveryProbe(options = {}) {
  const room = bindRoomOutbox({ ...options, recipient: "dot" }, BOUNDS);
  const record = "recovery-cursor:dot", schema = "ai-office.recovery-cursor.v1";
  return Object.freeze({
    pending: () => room.run(async tx => {
      await room.authorize(tx);
      const last = await room.inboxLast(tx);
      const stored = await tx.get(record);
      let from = 0;
      if (stored !== undefined) {
        sound(room.owned(stored, schema, ["position", "seq"]) && integer(stored.position, 1) && stored.position <= last);
        sound((await room.committed(tx, stored.position)).seq === stored.seq);
        from = stored.position;
      }
      if (from === last) return null;
      const { seq } = await room.committed(tx, last);
      return Object.freeze({ deliveryId: room.deliveryIdOf(seq), seq });
    }),
  });
}

/**
 * The simulated execution claim: one ready marker per report, written only while
 * Dot's grant holds and the task still waits on exactly that report.
 */
export function createDotExecutionGate(options = {}) {
  const room = bindRoomOutbox({ ...options, recipient: "dot" }, BOUNDS);
  const visit = async (tx, found, { write, done }) => {
    const { seq, event } = found;
    if (!isReport(event)) return true;
    const current = await room.reportState(tx, event);
    const key = room.reportKey("ready", event);
    const ready = await tx.get(key);
    // Decided or superseded before it was claimed: it never starts.
    if (ready === undefined && !current) return true;
    const receipt = await room.readReceipt(tx, seq);
    const start = await room.readStart(tx, found, receipt);
    if (ready !== undefined) {
      sound(start && room.sameReport(ready, "ai-office.execution-ready.v1", "readyAt", event, seq) &&
        Date.parse(ready.readyAt) >= Date.parse(start.startedAt));
      return true;
    }
    // Not accepted yet, by push or recovery: wait for it.
    if (start === undefined) {
      sound(!receipt);
      return false;
    }
    if (!write) return false;
    await tx.put(key, room.scoped("ai-office.execution-ready.v1", { taskId: event.taskId, attempt: event.attempt,
      reportEventId: event.eventId, seq, deliveryId: room.deliveryIdOf(seq), readyAt: new Date(room.now()).toISOString() }));
    done.push(seq);
    return true;
  };
  return Object.freeze({ prepare: walker(room, "execution", visit) });
}
