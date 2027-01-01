// Entry point of the seat-fixture image: one role per container. Default off:
// with no role, or any other argument, it prints usage and exits 2. Output is
// fixed markers; an error prints its code only.
import { existsSync } from "node:fs";
import { loadCoreAdapter } from "./wiring.mjs";
import { PATHS } from "./fixture.mjs";

const ROLES = ["postgres", "core", "gateway", "harness"];
const say = line => process.stdout.write(line + "\n");
const args = process.argv.slice(2);

async function main() {
  if (args.length === 2 && args[0] === "ready" && ROLES.includes(args[1])) return existsSync(PATHS.ready(args[1])) ? 0 : 1;
  if (args.length !== 1 || !ROLES.includes(args[0])) {
    process.stderr.write("usage: postgres | core | gateway | harness | ready <role>\n");
    return 2;
  }
  const controller = new AbortController();
  for (const name of ["SIGTERM", "SIGINT"]) process.once(name, () => controller.abort());
  const signal = controller.signal;
  const role = args[0];
  try {
    if (role === "postgres") {
      const { runPostgres } = await import("./postgres-role.mjs");
      await runPostgres({ signal, say });
    } else {
      const adapter = await loadCoreAdapter();
      if (role === "core") await (await import("./core-role.mjs")).runCore({ signal, say, adapter });
      if (role === "gateway") await (await import("./gateway-role.mjs")).runGateway({ signal, say, adapter });
      if (role === "harness") await (await import("./harness-role.mjs")).runHarness({ say, adapter });
    }
    say(`seat_topology_${role}_stopped`);
    return 0;
  } catch (error) {
    const code = typeof error?.code === "string" && /^E_[A-Z_]+$/.test(error.code) ? error.code : "E_ROLE_FAILED";
    say(`seat_topology_${role}_failed ${code}${error?.step ? " " + String(error.step).replace(/[^a-z_:0-9]/gi, "") : ""}`);
    return 1;
  }
}
process.exitCode = await main();
