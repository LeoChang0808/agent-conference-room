// Synthetic durable outbox dispatch and receiving-side dedupe over one v2 room
// store. Default off, test only, imported by no Worker. There is no provider,
// route, credential or network here, and nothing wakes a real agent.
//
// The server fixes the room and the recipient when it builds an instance, so no
// call chooses a scope. A dispatcher walks the recipient's inbox positions; each
// one must match a committed event, idempotency record and outbox record.
// Delivery is at least once. The sink turns repeats into one receipt and at most
// one acceptance start per report. Delivery itself happens outside any
// transaction.

const RECIPIENTS = { operator: null, dot: "dot", grok: "grok", claude: "claude" };
export const LIMIT_BOUNDS = { batchSize: 50, maxAttempts: 20, leaseMs: 3600000, deliveryTtlMs: 604800000 };
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DEAD_REASONS = ["attempts", "expired"];

export class OfficeOutboxError extends Error {
  constructor(code, status) {
    super(code);
    this.name = "OfficeOutboxError";
    this.code = code;
    this.status = status;
  }
}
export const fail = (code, status) => { throw new OfficeOutboxError(code, status); };
/** A stored record that is not what was committed. Nothing is written and nothing is skipped. */
export const sound = condition => condition || fail("E_OUTBOX_CORRUPT", 500);

export const integer = (value, min) => Number.isSafeInteger(value) && value >= min;
const text = value => typeof value === "string" && value.length > 0;
const id = value => typeof value === "string" && value.length <= 128 && SAFE_ID.test(value);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value, keys) => object(value) && Reflect.ownKeys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));

/**
 * The checks and records shared by push, poll recovery and the execution gate.
 * `openStore(scope)` returns the room storage port for exactly that scope.
 */
export function bindRoomOutbox({ openStore, environment, officeId, roomId, recipient, grantRef, now, limits, enabled = false },
  bounds = LIMIT_BOUNDS) {
  const store = openStore({ environment, officeId, roomId, enabled });
  if (!Object.hasOwn(RECIPIENTS, recipient) || !(typeof grantRef === "string" && /^grant-syn-[A-Za-z0-9._-]+$/.test(grantRef)) ||
    typeof now !== "function") throw new TypeError("A server-chosen recipient, grant and clock are required");
  if (!exact(limits, Object.keys(bounds)) ||
    !Object.entries(bounds).every(([name, max]) => integer(limits[name], 1) && limits[name] <= max)) {
    throw new TypeError("Undecided limit: provide every limit explicitly, within its bound");
  }
  limits = Object.freeze({ ...limits });
  const here = { officeId, roomId, recipient };
  const scoped = (schema, fields) => ({ schema, synthetic: true, ...here, ...fields });
  const owned = (value, schema, fields) => exact(value, ["schema", "synthetic", ...Object.keys(here), ...fields]) &&
    value.schema === schema && value.synthetic === true && Object.entries(here).every(([key, x]) => value[key] === x);
  // IDs cannot contain ":", so two rooms or recipients never share a delivery ID.
  const deliveryIdOf = seq => `syn-delivery:${officeId}:${roomId}:${recipient}:${seq}`;
  const run = work => {
    if (enabled !== true) return Promise.reject(new OfficeOutboxError("E_FEATURE_DISABLED", 403));
    return store.transaction(work);
  };

  /** The room's own grant record decides, in the same transaction as the work. */
  async function authorize(tx) {
    const grant = await tx.get("grant:" + grantRef);
    const seat = RECIPIENTS[recipient];
    if (!grant || grant.revoked || !(now() < grant.expiresAt) || grant.seat !== seat ||
      grant.kind !== (seat === null ? "operator" : "agent")) fail("E_FORBIDDEN", 403);
  }
  async function inboxLast(tx) {
    const box = await tx.get("inbox:" + recipient);
    if (box === undefined) return 0;
    sound(exact(box, ["last", "delivered", "highWater"]) && integer(box.last, 0) && integer(box.delivered, 0) &&
      integer(box.highWater, 0) && box.delivered <= box.last && box.highWater <= box.delivered);
    return box.last;
  }
  /** The committed event behind one inbox position. */
  async function committed(tx, position) {
    const item = await tx.get(`inbox:${recipient}:${position}`);
    sound(object(item) && integer(item.seq, 1) && exact(item.eventRef, ["taskId", "attempt", "eventId"]));
    const { seq, eventRef: { taskId, attempt, eventId } } = item;
    sound(id(taskId) && integer(attempt, 1) && id(eventId));
    const top = await tx.get("seq");
    sound(integer(top, 1) && seq <= top);
    const event = await tx.get("event:" + seq);
    sound(object(event) && event.schema === "ai-office.event.v1" && event.synthetic === true && event.seq === seq &&
      event.taskId === taskId && event.attempt === attempt && event.eventId === eventId && text(event.type) &&
      Number.isFinite(Date.parse(event.committedAt)));
    const prior = await tx.get(`idem:${taskId}:${attempt}:${eventId}`);
    sound(prior?.result?.event?.seq === seq && prior.result.event.type === event.type);
    const outbox = await tx.get(`outbox:${seq}:${recipient}`);
    sound(exact(outbox, ["outboxRef", "recipient", "status"]) && text(outbox.outboxRef) &&
      outbox.recipient === recipient && outbox.status === "pending");
    return { seq, event };
  }
  async function readEntry(tx, position, seq) {
    const entry = await tx.get(`dispatch:${seq}:${recipient}`);
    if (entry === undefined) return undefined;
    sound(owned(entry, "ai-office.dispatch.v1",
      ["position", "seq", "deliveryId", "state", "attempt", "token", "leaseExpiresAt", "reason"]) &&
      entry.position === position && entry.seq === seq && entry.deliveryId === deliveryIdOf(seq) &&
      integer(entry.attempt, 0) && text(entry.token) && Number.isFinite(entry.leaseExpiresAt) &&
      (entry.state === "dead" ? DEAD_REASONS.includes(entry.reason)
        : ["leased", "delivered"].includes(entry.state) && entry.reason === null));
    return entry;
  }
  async function readReceipt(tx, seq) {
    const receipt = await tx.get(`receipt:${seq}:${recipient}`);
    if (receipt === undefined) return undefined;
    sound(owned(receipt, "ai-office.receipt.v1", ["seq", "deliveryId", "receivedAt"]) && receipt.seq === seq &&
      receipt.deliveryId === deliveryIdOf(seq) && Number.isFinite(Date.parse(receipt.receivedAt)));
    return receipt;
  }
  const expired = event => now() - Date.parse(event.committedAt) >= limits.deliveryTtlMs;
  /** Ends an entry. A durable receipt wins over giving up. */
  async function finish(tx, entry, reason) {
    const state = await readReceipt(tx, entry.seq) ? "delivered" : "dead";
    await tx.put(`dispatch:${entry.seq}:${recipient}`, { ...entry, state, reason: state === "dead" ? reason : null });
    return state;
  }

  /** Whether this committed report is still the one its task waits on. */
  async function reportState(tx, event) {
    const task = await tx.get("task:" + event.taskId);
    // A committed report always has its task; a missing record is damage.
    sound(task !== undefined);
    return task.state === "reported" && task.reportEventId === event.eventId && task.attempt === event.attempt;
  }
  const reportKey = (kind, event) => `${kind}:${event.taskId}:${event.attempt}:${event.eventId}`;
  /** A stored start or execution marker must be exactly the one this receipt produced. */
  function sameReport(marker, schema, at, event, seq) {
    return owned(marker, schema, ["taskId", "attempt", "reportEventId", "seq", "deliveryId", at]) &&
      marker.taskId === event.taskId && marker.attempt === event.attempt && marker.reportEventId === event.eventId &&
      marker.seq === seq && marker.deliveryId === deliveryIdOf(seq);
  }
  async function readStart(tx, found, receipt) {
    const { seq, event } = found;
    const marker = await tx.get(reportKey("start", event));
    if (marker !== undefined) {
      sound(receipt && sameReport(marker, "ai-office.acceptance-start.v1", "startedAt", event, seq) &&
        marker.startedAt === receipt.receivedAt);
    }
    return marker;
  }
  /**
   * The one place a delivery is recorded, for push and for poll recovery. The
   * delivery age bounds only the push hint; poll recovery passes hintExpires
   * false, and a current report is still accepted from the inbox.
   */
  async function accept(tx, found, { hintExpires }) {
    const { seq, event } = found, deliveryId = deliveryIdOf(seq);
    const receipt = await readReceipt(tx, seq);
    if (!receipt && hintExpires && expired(event)) fail("E_DELIVERY_EXPIRED", 409);
    let pending = false;
    if (recipient === "dot" && event.type === "task.reported") {
      pending = await reportState(tx, event);
      // Written only together with the receipt, so a pending report cannot have one alone.
      if (await readStart(tx, found, receipt) === undefined && receipt) sound(!pending);
    }
    if (receipt) return { duplicate: true, started: false };
    const at = new Date(now()).toISOString();
    await tx.put(`receipt:${seq}:${recipient}`, scoped("ai-office.receipt.v1", { seq, deliveryId, receivedAt: at }));
    if (pending) {
      await tx.put(reportKey("start", event), scoped("ai-office.acceptance-start.v1",
        { taskId: event.taskId, attempt: event.attempt, reportEventId: event.eventId, seq, deliveryId, startedAt: at }));
    }
    return { duplicate: false, started: pending };
  }

  return { recipient, limits, now, run, scoped, owned, deliveryIdOf, authorize, inboxLast, committed, readEntry,
    readReceipt, expired, finish, reportState, reportKey, sameReport, readStart, accept };
}

export function createRoomOutboxDispatcher(options = {}) {
  const room = bindRoomOutbox(options);
  const { recipient, limits, now, run } = room;
  const cursorRecord = "dispatch-cursor:" + recipient;

  /** Leases up to batchSize positions after the cursor, all in one transaction. */
  function claim() {
    return run(async tx => {
      await room.authorize(tx);
      const last = await room.inboxLast(tx);
      const stored = await tx.get(cursorRecord);
      const cursor = stored === undefined ? room.scoped("ai-office.dispatch-cursor.v1", { position: 0 }) : stored;
      sound(room.owned(cursor, "ai-office.dispatch-cursor.v1", ["position"]) && integer(cursor.position, 0) &&
        cursor.position <= last);
      if (cursor.position > 0) {
        const { seq } = await room.committed(tx, cursor.position);
        const anchor = await room.readEntry(tx, cursor.position, seq);
        sound(anchor !== undefined && anchor.state !== "leased");
        if (anchor.state === "delivered") sound(await room.readReceipt(tx, seq));
      }
      const claims = [];
      let settled = cursor.position, contiguous = true;
      for (let position = cursor.position + 1; position <= Math.min(last, cursor.position + limits.batchSize); position++) {
        const { seq, event } = await room.committed(tx, position);
        const entry = await room.readEntry(tx, position, seq);
        const attempt = entry?.attempt ?? 0;
        let terminal = entry !== undefined && entry.state !== "leased";
        if (!terminal && !(entry && now() < entry.leaseExpiresAt)) {
          const next = room.scoped("ai-office.dispatch.v1", { position, seq, deliveryId: room.deliveryIdOf(seq),
            state: "leased", attempt: attempt + 1, token: crypto.randomUUID(), leaseExpiresAt: now() + limits.leaseMs,
            reason: null });
          if (room.expired(event) || attempt >= limits.maxAttempts) {
            await room.finish(tx, { ...next, attempt }, room.expired(event) ? "expired" : "attempts");
            terminal = true;
          } else {
            await tx.put(`dispatch:${seq}:${recipient}`, next);
            const { deliveryId, token } = next;
            claims.push(Object.freeze({ deliveryId, position, seq, attempt: next.attempt, token }));
          }
        }
        contiguous &&= terminal;
        if (contiguous) settled = position;
      }
      if (settled > cursor.position) await tx.put(cursorRecord, { ...cursor, position: settled });
      return claims;
    });
  }

  /** Only the current holder of a position's lease may settle it. */
  async function held(tx, claimed) {
    if (!exact(claimed, ["position", "seq", "deliveryId", "attempt", "token"])) fail("E_STALE_LEASE", 409);
    const { position, seq, deliveryId, attempt, token } = claimed;
    if (!integer(position, 1) || !integer(seq, 1) || !integer(attempt, 1) || !text(token) ||
      deliveryId !== room.deliveryIdOf(seq) || position > await room.inboxLast(tx)) fail("E_STALE_LEASE", 409);
    const committed = await room.committed(tx, position);
    if (committed.seq !== seq) fail("E_STALE_LEASE", 409);
    const entry = await room.readEntry(tx, position, seq);
    if (!entry || entry.token !== token || entry.attempt !== attempt) fail("E_STALE_LEASE", 409);
    return entry;
  }
  function ack(claimed) {
    return run(async tx => {
      const entry = await held(tx, claimed);
      // Repeating an ACK that already committed changes nothing.
      if (entry.state === "delivered") return { state: "delivered" };
      if (entry.state !== "leased" || !(now() < entry.leaseExpiresAt)) fail("E_STALE_LEASE", 409);
      // Delivered means the synthetic sink holds a durable receipt.
      if (!await room.readReceipt(tx, entry.seq)) fail("E_NO_RECEIPT", 409);
      await tx.put(`dispatch:${entry.seq}:${recipient}`, { ...entry, state: "delivered" });
      return { state: "delivered" };
    });
  }
  function release(claimed) {
    return run(async tx => {
      const entry = await held(tx, claimed);
      if (entry.state !== "leased") fail("E_STALE_LEASE", 409);
      if (entry.attempt >= limits.maxAttempts) return { state: await room.finish(tx, entry, "attempts") };
      await tx.put(`dispatch:${entry.seq}:${recipient}`, { ...entry, leaseExpiresAt: now() });
      return { state: "retry" };
    });
  }

  /** One bounded pass. `deliver` runs between transactions, never inside one. */
  async function runOnce(deliver) {
    const outcomes = [];
    for (const claimed of await claim()) {
      const { deliveryId, position, seq } = claimed;
      let delivered = false, state;
      try {
        await deliver({ deliveryId, position, seq });
        delivered = true;
      } catch (error) {
        // Damage on the receiving side is reported, not treated as an ordinary failure.
        if (error?.code === "E_OUTBOX_CORRUPT") {
          outcomes.push({ seq, state: "corrupt" });
          continue;
        }
      }
      try {
        ({ state } = await (delivered ? ack(claimed) : release(claimed)));
      } catch (error) {
        // The lease then expires and the position is delivered again.
        state = error.code === "E_STALE_LEASE" ? "stale" : "unsettled";
      }
      outcomes.push({ seq, state });
    }
    return outcomes;
  }

  return Object.freeze({ claim, ack, release, runOnce });
}

/**
 * The receiving side: one receipt per delivery ID, and for Dot one
 * acceptance-task-start marker per report, written together.
 */
export function createSyntheticRecipientSink(options = {}) {
  const room = bindRoomOutbox(options);
  const { recipient, run } = room;

  function receive(message) {
    return run(async tx => {
      await room.authorize(tx);
      const { deliveryId, position, seq } = message ?? {};
      if (!exact(message, ["deliveryId", "position", "seq"]) || !integer(position, 1) || !integer(seq, 1) ||
        deliveryId !== room.deliveryIdOf(seq) || position > await room.inboxLast(tx)) fail("E_DELIVERY_MISMATCH", 409);
      // The message is only a reference; the content is read from the room.
      const found = await room.committed(tx, position);
      if (found.seq !== seq) fail("E_DELIVERY_MISMATCH", 409);
      const { duplicate, started } = await room.accept(tx, found, { hintExpires: true });
      return { duplicate, started };
    });
  }

  return Object.freeze({ receive });
}
