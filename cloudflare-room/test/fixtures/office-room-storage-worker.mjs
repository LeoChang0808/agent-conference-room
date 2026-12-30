// Test-only Durable Object entry for the v2 room storage fixture. Synthetic data
// only; no Worker configuration refers to it.
import { DurableObject } from "cloudflare:workers";
import { createOfficeRoomStorageFixture } from "../../src/office-room-storage-fixture.mjs";

// Server-owned partitions. A request selects one by label and supplies no IDs.
const ROOMS = Object.freeze({
  a: Object.freeze({ environment: "test", officeId: "office-syn-a", roomId: "room-syn-a" }),
  b: Object.freeze({ environment: "test", officeId: "office-syn-a", roomId: "room-syn-b" }),
});
// "per-room": one object per tuple (recommended). "shared": both rooms in one
// object, to prove the adapter's key isolation on its own.
const objectName = (layout, { environment, officeId, roomId }) =>
  JSON.stringify([environment, officeId, layout === "per-room" ? roomId : "shared"]);

export class SyntheticRoomStore extends DurableObject {
  async fetch(request) {
    const { layout, partition, action, ops = [], entries, record, expectedVersion, failAfterPut, abort, swallow, enabled = true } =
      await request.json();
    // A per-room object refuses any partition other than the one it is named for.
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
    if (action === "id") return Response.json({ result: this.ctx.id.toString() });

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
      const store = createOfficeRoomStorageFixture({ storage, ...partition, enabled });
      const result = await store.transaction(async tx => {
        if (action === "increment") {
          const next = (await tx.get("seq") ?? 0) + 1;
          await tx.put("seq", next);
          return next;
        }
        if (action === "claim") {
          const task = await tx.get(record);
          if (task.version !== expectedVersion) return "conflict";
          await tx.put(record, { ...task, version: task.version + 1 });
          return "claimed";
        }
        const values = [];
        for (const [method, name, value] of ops) {
          const done = method === "get" ? tx.get(name) : tx.put(name, value);
          values.push((await (swallow ? done.catch(() => null) : done)) ?? null);
        }
        if (abort) throw new Error("Synthetic abort");
        return values;
      });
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
    return stub.fetch("http://room-fixture.invalid/", {
      method: "POST",
      body: JSON.stringify({ ...body, layout, partition }),
    });
  },
};
