// Test only: one finite run of the runtime in its own process. It must end by
// itself after stop(), without process.exit. Arguments: the socket directory.
import { createPortableRuntime } from "../../src/portable-runtime.mjs";
import { flow } from "./runtime-client.mjs";
import { identities } from "./runtime-harness.mjs";
import { RUNTIME } from "./runtime-settings.mjs";
import { testPool } from "./pg-test-cluster.mjs";

// Fires only if something else keeps the process alive, so a leak cannot outlive the test.
setTimeout(() => { console.error("Runtime smoke did not exit"); process.exit(2); }, 25000).unref();
const host = process.argv[2];
const pools = [await testPool(host), await testPool(host)];
const who = await identities(pools[0], Date.now);
const runtime = createPortableRuntime({ ...RUNTIME, ...who, enabled: true, pool: pools[0], workerPool: pools[1], ownsPools: true });
const { origin } = await runtime.start();
await flow(origin, "a");
const reader = await testPool(host);
let ready = 0;
for (let i = 0; i < 200 && !ready; i++) {
  await new Promise(resolve => setTimeout(resolve, 50));
  const client = await reader.connect();
  ready = Number((await client.query("SELECT count(*) AS n FROM office_synthetic.room_records WHERE record LIKE 'ready:%'")).rows[0].n);
  client.release();
}
await reader.end();
await runtime.stop();
console.log(JSON.stringify({ ready, state: runtime.status().state }));
