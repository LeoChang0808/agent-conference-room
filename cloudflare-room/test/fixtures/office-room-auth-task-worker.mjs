// Test-only Durable Object entry for the trusted-context gate. Synthetic data
// only; no Worker configuration refers to it, and no context crosses a request.
import { DurableObject } from "cloudflare:workers";
import { createOfficeRoomTaskFixture } from "../../src/office-room-task-fixture.mjs";
import { createOfficeRoomAuthTaskFixture, createSyntheticRoomContextSource } from "../../src/office-room-auth-task-fixture.mjs";

const LIMITS = { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 4000, maxPageSize: 50, maxAuditEntries: 500 };
const NOW = Date.parse("2030-01-01T00:00:00Z");
// Server-owned partitions and seats. "session" stands for an already authenticated caller.
const ROOMS = Object.freeze({
  a: Object.freeze({ environment: "test", officeId: "office-syn-a", roomId: "room-syn-a" }),
  b: Object.freeze({ environment: "test", officeId: "office-syn-a", roomId: "room-syn-b" }),
});
const SEATS = Object.freeze({ operator: null, dot: "dot", grok: "grok", claude: "claude" });
const identity = name => ({ grantRef: "grant-syn-" + name, kind: SEATS[name] ? "agent" : "operator", seat: SEATS[name] });
const objectName = (layout, { environment, officeId, roomId }) =>
  JSON.stringify([environment, officeId, layout === "per-room" ? roomId : "shared"]);
// Ways a context can be wrong. Only test code can pick one.
const FORGED = {
  none: () => undefined,
  json: context => JSON.parse(JSON.stringify(context)),
  clone: context => structuredClone(context),
  proxy: context => new Proxy(context, {}),
  principal: (context, principal) => principal,
  foreign: (context, principal) => createSyntheticRoomContextSource().issue(principal),
  otherRoom: (context, principal, source) => source.issue({ ...principal, roomId: principal.roomId + "-other" }),
  malformed: (context, principal) => createSyntheticRoomContextSource().issue({ ...principal, grantRef: "grant-syn-a:b" }),
};

export class SyntheticRoomGate extends DurableObject {
  async fetch(request) {
    const { layout, partition, action, session, input, entries, forge, enabled = true } = await request.json();
    if (this.env.ROOMS.idFromName(objectName(layout, partition)).toString() !== this.ctx.id.toString()) {
      return Response.json({ error: "E_WRONG_OBJECT" }, { status: 421 });
    }
    const raw = this.ctx.storage;
    // Raw access is for seeding and inspecting synthetic test data only.
    if (action === "seed") {
      await raw.put(entries);
      return Response.json({ result: null });
    }
    if (action === "snapshot") return Response.json({ result: Object.fromEntries(await raw.list()) });

    const log = { transactions: 0, keys: [] };
    const storage = {
      transaction: work => {
        log.transactions++;
        return raw.transaction(tx => work({
          get: key => (log.keys.push(key), tx.get(key)),
          put: (key, value) => (log.keys.push(key), tx.put(key, value)),
        }));
      },
    };
    try {
      const options = { storage, ...partition, now: () => NOW, limits: LIMITS, enabled };
      let result = null;
      if (action === "grant" || action === "revoke") {
        const setup = createOfficeRoomTaskFixture(options);
        if (action === "revoke") await setup.revokeGrant({ grantRef: identity(session).grantRef });
        else await setup.putGrant({ ...identity(session), expiresAt: NOW + 3600000 });
      } else {
        const contexts = createSyntheticRoomContextSource();
        const principal = { ...partition, ...identity(session) };
        let context = contexts.issue(principal);
        if (forge) context = FORGED[forge](context, principal, contexts);
        result = await createOfficeRoomAuthTaskFixture({ ...options, contexts })[action](context, input);
      }
      return Response.json({ result, log });
    } catch (error) {
      return Response.json({ error: error.code ?? error.message, log }, { status: 500 });
    }
  }
}

export default {
  async fetch(request, env) {
    const { layout, room, ...body } = await request.json();
    if (!["per-room", "shared"].includes(layout) || !Object.hasOwn(ROOMS, room)) {
      return new Response(null, { status: 404 });
    }
    const partition = ROOMS[room];
    const stub = env.ROOMS.get(env.ROOMS.idFromName(objectName(layout, partition)));
    // Server values go last, so the request body cannot replace them.
    return stub.fetch("http://room-gate-fixture.invalid/", {
      method: "POST",
      body: JSON.stringify({ ...body, layout, partition }),
    });
  },
};
