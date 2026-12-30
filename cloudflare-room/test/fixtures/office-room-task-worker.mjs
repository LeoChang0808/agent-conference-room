// Test-only Durable Object entry for the S1 model over a v2 room partition.
// Synthetic data only; no Worker configuration refers to it.
import { DurableObject } from "cloudflare:workers";
import { createOfficeRoomTaskFixture } from "../../src/office-room-task-fixture.mjs";

const LIMITS = { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 4000, maxPageSize: 50, maxAuditEntries: 5000 };
const NOW = Date.parse("2030-01-01T00:00:00Z");
// Server-owned partitions. A request selects one by label and supplies no IDs.
const ROOMS = Object.freeze({
  a: Object.freeze({ environment: "test", officeId: "office-syn-a", roomId: "room-syn-a" }),
  b: Object.freeze({ environment: "test", officeId: "office-syn-a", roomId: "room-syn-b" }),
});
const SEATS = Object.freeze({ operator: null, dot: "dot", grok: "grok" });
const identity = name => ({ grantRef: "grant-syn-" + name, kind: SEATS[name] ? "agent" : "operator", seat: SEATS[name] });
// "per-room": one object per tuple (recommended). "shared": both rooms in one object.
const objectName = (layout, { environment, officeId, roomId }) =>
  JSON.stringify([environment, officeId, layout === "per-room" ? roomId : "shared"]);

export class SyntheticRoomTasks extends DurableObject {
  async fetch(request) {
    const { layout, partition, action, actor, input, entries, grant, claim, failAfterPut, enabled = true } = await request.json();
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

    const access = [];
    let puts = 0;
    const storage = {
      transaction: work => raw.transaction(tx => {
        puts = 0;
        return work({
          get(key) {
            access.push(["get", key]);
            return tx.get(key);
          },
          async put(key, value) {
            access.push(["put", key]);
            await tx.put(key, value);
            if (++puts === failAfterPut) throw new Error("Synthetic fault after staged put");
          },
        });
      }),
    };
    try {
      const room = createOfficeRoomTaskFixture({ storage, ...partition, now: () => NOW, limits: LIMITS, enabled });
      let result = null;
      if (action === "putGrant") await room.putGrant({ ...identity(actor), ...grant, expiresAt: NOW + 3600000 });
      else if (action === "revoke") await room.revokeGrant({ grantRef: identity(actor).grantRef });
      else {
        // The principal is built here. "claim" exists only so tests can present a wrong one.
        result = await room[action]({ ...partition, ...identity(actor), ...claim }, input);
      }
      return Response.json({ result, access });
    } catch (error) {
      return Response.json({ error: error.code ?? error.message, access }, { status: 500 });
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
    return stub.fetch("http://room-task-fixture.invalid/", {
      method: "POST",
      body: JSON.stringify({ ...body, layout, partition }),
    });
  },
};
