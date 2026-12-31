// The five synthetic office task tools over the loopback MCP binding, on the
// in-memory store. Needs the locked MCP SDK client and server.
import test from "node:test";
import { createMemoryTransactionFixture } from "../src/office-task-model.mjs";
import { createRoomStoragePort } from "../src/office-room-storage-port.mjs";
import { exerciseOfficeTaskHttp } from "./support/office-task-mcp-http-scenario.mjs";

const prefix = "office:v2:test:office-syn-a:room-syn-a:";

test("office task tools over loopback MCP, in memory", async t => {
  const memory = createMemoryTransactionFixture();
  await exerciseOfficeTaskHttp(t, scope => createRoomStoragePort({ storage: memory, ...scope }), async () =>
    Object.fromEntries(Object.entries(memory.snapshot()).filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => [key.slice(prefix.length), value])));
});
