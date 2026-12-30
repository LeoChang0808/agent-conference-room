import { DurableObject } from "cloudflare:workers";
import { createOfficeTaskModel, putSyntheticGrant, OfficeTaskError } from "../../src/office-task-model.mjs";
import { createOfficeTaskStorage } from "../../src/office-task-storage.mjs";

const START = Date.parse("2030-01-01T00:00:00Z");
const partition = { environment: "test", officeId: "office-syn" };
const limits = {
  maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 4000,
  maxPageSize: 50, maxAuditEntries: 100,
};

export class SyntheticOffice extends DurableObject {
  async fetch(request) {
    const { action, principal, input, failAfterPut, enabled } = await request.json();
    const access = [];
    let puts = 0;
    const raw = this.ctx.storage;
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
      const store = createOfficeTaskStorage({ storage, ...partition });
      const model = createOfficeTaskModel({
        ...partition, store, now: () => START, limits, rateGate: null, staleAfterMs: null, enabled,
      });
      let result;
      switch (action) {
        // Raw inspection and seeding are fixture-only and use synthetic sentinels.
        case "seed":
          await raw.put(input);
          break;
        case "snapshot":
          result = Object.fromEntries(await raw.list());
          break;
        case "grant":
          result = await putSyntheticGrant(store, { ...partition, ...input, expiresAt: START + 3600000 });
          break;
        case "get":
          result = await store.transaction(tx => tx.get(input));
          break;
        case "put":
          result = await store.transaction(tx => tx.put(input, "unexpected"));
          break;
        case "write":
        case "readTask":
        case "readEvent":
        case "readInbox":
        case "ackInbox":
          result = await model[action](principal, input);
          break;
        default:
          throw new Error("Unknown fixture action");
      }
      return Response.json({ result: result ?? null, access });
    } catch (error) {
      const status = error instanceof OfficeTaskError ? error.status : 500;
      return Response.json({ error: error.code ?? error.message, currentVersion: error.currentVersion, access }, { status });
    }
  }
}

export default { fetch: () => new Response(null, { status: 404 }) };
