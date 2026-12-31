// Synthetic meeting port. The Cloudflare core keeps ownership of the meeting
// rules; this adapter binds one room, authorizes callers and persists its state.
import { createRoom, execute, operator, PHASES, ROOM_ID, RoomError, SCOPES, SEATS, validRoom } from "./core.mjs";

const RECORD = "meeting-state";
const SCOPE = ["environment", "officeId", "roomId"];
const AGENT_ARGS = new Map([
  ["request_access", ["roomId"]],
  ["get_packet", ["roomId"]],
  ["submit", ["roomId", "phase", "text"]],
]);
const OPERATOR_ARGS = new Map([
  ["status", ["roomId"]],
  ["open", ["roomId", "confirm"]],
  ["approve", ["roomId", "grantId", "confirm"]],
  ["revoke", ["roomId", "grantId"]],
  ["close", ["roomId"]],
]);

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value, keys) => object(value) && Reflect.ownKeys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));
const uuid = value => value !== ROOM_ID && validRoom(value);
const numberId = value => typeof value === "string" && /^[0-9]{1,32}$/.test(value);
const timestamp = value => typeof value === "string" && Number.isFinite(Date.parse(value));
const forbidden = () => { throw new RoomError("Invalid meeting authorization", 403); };

/** Only the server fixture receives issue(); a copied or serialized context cannot resolve. */
export function createSyntheticMeetingContextSource() {
  const issuances = new WeakMap();
  return Object.freeze({
    issue(value) {
      const base = [...SCOPE, "kind"];
      const agent = value?.kind === "agent";
      if (!exact(value, agent ? [...base, "seat", "grantId", "userId", "approvedAt", "scopes"] : base) ||
          !SCOPE.every(key => typeof value[key] === "string") ||
          (agent ? !SEATS.includes(value.seat) || !uuid(value.grantId) || !numberId(value.userId) ||
            !Number.isSafeInteger(value.approvedAt) || !Array.isArray(value.scopes) ||
            !Array.from(value.scopes).every(scope => SCOPES.includes(scope)) : value.kind !== "operator")) forbidden();
      const principal = structuredClone(value);
      if (agent) Object.freeze(principal.scopes);
      const context = Object.freeze(Object.create(null));
      issuances.set(context, Object.freeze(principal));
      return context;
    },
    resolve: context => issuances.get(context),
  });
}

// Validate the reachable snapshot without replaying or trusting historical audit events.
function reachable(state) {
  const counts = PHASES.map(phase => Object.keys(state.rounds[phase]).length);
  const firstIncomplete = counts.findIndex(count => count < SEATS.length);
  const grants = Object.values(state.grants);
  const approved = grants.filter(grant => grant.status === "approved");
  if (new Set(approved.map(grant => grant.seat)).size !== approved.length ||
      (firstIncomplete !== -1 && counts.slice(firstIncomplete + 1).some(Boolean)) ||
      state.audit[0]?.action !== "created") return false;

  if (state.phase === "closed") {
    return !state.open && state.audit[1]?.action === "opened" && state.audit.at(-1)?.action === "closed" &&
      grants.every(grant => grant.status === "revoked");
  }
  if (!state.open) {
    return state.phase === PHASES[0] && counts.every(count => count === 0) &&
      grants.length === 0 && state.audit.length === 1;
  }
  return state.audit[1]?.action === "opened" && !state.audit.some(entry => entry.action === "closed") &&
    state.phase === (firstIncomplete === -1 ? "awaiting_human" : PHASES[firstIncomplete]);
}

export function readMeetingState(record) {
  const state = record?.state;
  if (!exact(state, ["id", "open", "topic", "context", "tasks", "createdAt", "phase", "rounds", "grants", "audit"]) ||
      !uuid(state.id) || typeof state.open !== "boolean" || typeof state.topic !== "string" ||
      typeof state.context !== "string" || !timestamp(state.createdAt) ||
      ![...PHASES, "awaiting_human", "closed"].includes(state.phase) ||
      !exact(state.tasks, SEATS) || !SEATS.every(seat => typeof state.tasks[seat] === "string") ||
      !exact(state.rounds, PHASES) || !PHASES.every(phase => object(state.rounds[phase]) &&
        Object.entries(state.rounds[phase]).every(([seat, answer]) => SEATS.includes(seat) &&
          exact(answer, ["seat", "text", "at"]) && answer.seat === seat && typeof answer.text === "string" && timestamp(answer.at))) ||
      !object(state.grants) || Object.keys(state.grants).length > 30 ||
      !Object.entries(state.grants).every(([id, grant]) => uuid(id) &&
        exact(grant, ["seat", "userId", "approvedAt", "status", "requestedAt"]) &&
        SEATS.includes(grant.seat) && numberId(grant.userId) && Number.isSafeInteger(grant.approvedAt) &&
        Number.isSafeInteger(grant.requestedAt) && ["pending", "approved", "revoked"].includes(grant.status)) ||
      !Array.isArray(state.audit) || state.audit.length > 1024 ||
      !Array.from(state.audit).every((entry, i) => object(entry) && entry.seq === i + 1 &&
        typeof entry.action === "string" && timestamp(entry.at)) || !reachable(state)) {
    throw new RoomError("Invalid persisted meeting state", 500);
  }
  // Isolate in-place legacy mutations from the backend and returned values.
  return structuredClone(state);
}

export function createSyntheticMeetingService({
  openStore, environment, officeId, roomId, contexts, now = Date.now, enabled = false,
} = {}) {
  if (environment !== "test" || typeof openStore !== "function" ||
      typeof contexts?.resolve !== "function" || typeof now !== "function") {
    throw new TypeError("Explicit synthetic room, transaction port, context source and clock required");
  }
  const scope = { environment, officeId, roomId };
  const store = openStore({ ...scope, enabled });

  function authorize(context, role) {
    if (enabled !== true) throw new RoomError("Meeting feature disabled", 403);
    const principal = contexts.resolve(context);
    if (principal?.kind !== role || !SCOPE.every(key => principal[key] === scope[key])) forbidden();
    return principal;
  }

  async function initialize(context, input) {
    authorize(context, "operator");
    if (!exact(input, ["title", "context", "tasks", "confirm", "synthetic"])) throw new RoomError("Invalid fields");
    const args = structuredClone(input);
    return store.transaction(async tx => {
      const stored = await tx.get(RECORD);
      if (stored !== undefined) {
        readMeetingState(stored);
        throw new RoomError("Meeting already exists", 409);
      }
      const state = createRoom(args, now());
      await tx.put(RECORD, { state });
      return operator(state, "status");
    });
  }

  async function call(context, role, action, args) {
    const principal = authorize(context, role);
    const keys = (role === "agent" ? AGENT_ARGS : OPERATOR_ARGS).get(action);
    if (!keys) throw new RoomError("Unknown meeting operation", 404);
    if (!exact(args, keys) || !uuid(args.roomId)) throw new RoomError("Explicit meeting UUID and exact fields required");
    const input = structuredClone(args);
    return store.transaction(async tx => {
      const stored = await tx.get(RECORD);
      if (stored === undefined) throw new RoomError("Unknown meeting", 404);
      const state = readMeetingState(stored);
      if (input.roomId !== state.id) throw new RoomError("Stale or wrong room/phase", 409);
      const before = state.audit.length;
      const result = role === "agent"
        ? execute(state, action, principal, input, now())
        : operator(state, action, input, now());
      if (state.audit.length !== before) await tx.put(RECORD, { state });
      return result;
    });
  }

  return Object.freeze({
    initialize,
    agent: (context, action, args) => call(context, "agent", action, args),
    operate: (context, action, args) => call(context, "operator", action, args),
  });
}
