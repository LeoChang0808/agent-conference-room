// Entry point of the operational Test runtime image. One role per container:
// postgres, core, gateway, the one-off operator, the test-only probe, and
// "ready <role>" for health checks. Nothing starts with no argument.
import { existsSync } from "node:fs";
import { layout } from "./layout.mjs";

const ROLES = ["postgres", "core", "gateway"];
const paths = layout("/");
const say = line => process.stdout.write(line + "\n");
const [role, ...rest] = process.argv.slice(2);

async function main() {
  if (role === "ready" && rest.length === 1 && ROLES.includes(rest[0])) return existsSync(paths.ready(rest[0])) ? 0 : 1;
  if (role === "operator") {
    const { runOperator } = await import("./operator.mjs");
    return runOperator(rest, { paths, stdout: process.stdout, stderr: process.stderr });
  }
  if (role === "probe" && ["off", "refused", "flow", "reads"].includes(rest[0]) && rest.length <= 2) {
    const { fetchSender, probe, readStdin } = await import("./probe.mjs");
    try {
      await probe(rest[0], rest[1], await readStdin(), fetchSender());
      say("seat_runtime_probe_" + rest[0] + "_passed");
      return 0;
    } catch (error) {
      say("seat_runtime_probe_" + rest[0] + "_failed " + String(error?.step ?? error?.code ?? "").replace(/[^a-z0-9_:-]/gi, ""));
      return 1;
    }
  }
  if (!ROLES.includes(role) || rest.length) {
    process.stderr.write("usage: postgres | core | gateway | operator <command> | probe <off|refused|flow|reads> [task] | ready <role>\n");
    return 2;
  }
  const controller = new AbortController();
  for (const name of ["SIGTERM", "SIGINT"]) process.once(name, () => controller.abort());
  const roles = await import("./roles.mjs");
  try {
    if (role === "postgres") await roles.runPostgres({ signal: controller.signal, say, paths });
    if (role === "core") await roles.runCore({ signal: controller.signal, say, paths });
    if (role === "gateway") await roles.runGateway({ signal: controller.signal, say, paths });
    say(`seat_runtime_${role}_stopped`);
    return 0;
  } catch (error) {
    say(`seat_runtime_${role}_failed ${typeof error?.code === "string" && /^E_[A-Z_]+$/.test(error.code) ? error.code : "E_ROLE_FAILED"}`);
    return 1;
  }
}
process.exitCode = await main();
