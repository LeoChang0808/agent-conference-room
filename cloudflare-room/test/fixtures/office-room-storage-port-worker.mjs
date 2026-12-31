// Test-only entry that runs the port contract against one SQLite Durable Object.
// Synthetic data only; no Worker configuration refers to it.
import { DurableObject } from "cloudflare:workers";
import { createRoomStoragePort } from "../../src/office-room-storage-port.mjs";
import { PROGRAMS, SCOPES, faultyStorage } from "../contracts/room-storage-port-programs.mjs";

export class SyntheticPortStore extends DurableObject {
  async fetch(request) {
    const { action, room, program, args, scope, entries, failAfterPut, enabled = true } = await request.json();
    const raw = this.ctx.storage;
    // Raw access is for seeding and inspecting synthetic test data only.
    if (action === "seed") {
      await raw.put(entries);
      return Response.json({ ok: true });
    }
    if (action === "snapshot") return Response.json({ ok: true, result: Object.fromEntries(await raw.list()) });
    try {
      // A probed scope only opens a port; it never runs a transaction.
      if (action === "probe") {
        createRoomStoragePort({ storage: raw, ...scope, enabled: true });
        return Response.json({ ok: true });
      }
      const port = createRoomStoragePort({ storage: faultyStorage(raw, failAfterPut), ...SCOPES[room], enabled });
      return Response.json({ ok: true, result: await port.transaction(tx => PROGRAMS[program](tx, args)) });
    } catch (error) {
      return Response.json({ ok: false, error: error.code ?? error.message });
    }
  }
}

let isolate;
export default {
  async fetch(request, env) {
    isolate ??= crypto.randomUUID();
    const stub = env.ROOMS.get(env.ROOMS.idFromName("port-contract"));
    const response = await stub.fetch("http://port-fixture.invalid/", { method: "POST", body: await request.text() });
    return Response.json({ ...await response.json(), isolate });
  },
};
