// Static and process checks that the seat task tools smoke stays opt-in: one
// exact mode string turns it on, nothing else imports it, and it opens no
// listener, address or log of its own. The process check needs the runtime's
// pg package; it never reaches PostgreSQL, because each mode here is refused.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
const run = readFileSync(join(here, "run.mjs"), "utf8");
const smoke = readFileSync(join(here, "office-task-mcp.mjs"), "utf8");
const MODE = "--synthetic --smoke --office-task-mcp";

test("only the exact mode string turns the smoke on, and only inside its own branch", () => {
  const list = run.match(/\} else if \((\[[^\]]+\])\.includes\(args\)\)/);
  assert.ok(list);
  const modes = JSON.parse(list[1]);
  assert.deepEqual(modes.filter(mode => mode.includes("office-task")), [MODE]);
  assert.equal(modes.length, 13);
  assert.equal(run.match(/args === "--synthetic --smoke --office-task-mcp"/g)?.length, 1);
  const imports = [...run.matchAll(/import\("\.\/office-task-mcp\.mjs"\)/g)];
  assert.equal(imports.length, 1);
  const branch = run.lastIndexOf("if (officeTaskEnabled) {", imports[0].index);
  assert.ok(branch > 0 && !/\n\s*\}/.test(run.slice(branch, imports[0].index)));
  assert.match(run, /emailLoginEnabled = false, officeTaskEnabled = false\) \{/);
});

test("no other runtime or source module imports the smoke", () => {
  const files = [
    ...readdirSync(here).filter(name => name.endsWith(".mjs") && name !== "run.mjs" && !name.startsWith("office-task-mcp"))
      .map(name => join(here, name)),
    ...readdirSync(join(repo, "cloudflare-room/src")).filter(name => name.endsWith(".mjs"))
      .map(name => join(repo, "cloudflare-room/src", name)),
  ];
  for (const file of files) assert.doesNotMatch(readFileSync(file, "utf8"), /(?<![-\w])office-task-mcp\.mjs/, file);
});

test("the smoke opens no listener or address of its own and writes no log", () => {
  for (const pattern of [/createServer/, /\.listen\(/, /0\.0\.0\.0/, /https?:\/\/(?!127\.0\.0\.1)/, /console\./, /process\.(?:env|stdout|stderr)/,
    /readFile/, /writeFile/]) {
    assert.doesNotMatch(smoke, pattern, String(pattern));
  }
  // The listener is the existing binding, given the gate explicitly.
  assert.match(smoke, /createPortableMeetingMcpHttp\(\{[^}]*officeTasks: \{ gate \} \}\)/s);
});

const hasPg = (() => {
  try { createRequire(join(here, "run.mjs")).resolve("pg"); return true; } catch { return false; }
})();
test("combined, partial or misspelled modes are refused before any database starts", { skip: !hasPg }, async () => {
  const exec = promisify(execFile);
  for (const args of [["--synthetic", "--office-task-mcp"], ["--office-task-mcp"], ["--smoke", "--office-task-mcp"],
    [...MODE.split(" "), "--notify"], ["--synthetic", "--smoke", "--notify", "--office-task-mcp"],
    ["--synthetic", "--smoke", "--mcp-credentials", "--office-task-mcp"], ["--synthetic", "--smoke", "--preview", "--office-task-mcp"],
    ["--synthetic", "--smoke", "--account-login", "--office-task-mcp"], ["--synthetic", "--smoke", "--office-task-mcps"]]) {
    const result = await exec(process.execPath, [join(here, "run.mjs"), ...args], { timeout: 10000 })
      .then(() => assert.fail("accepted " + args.join(" ")), error => error);
    assert.equal(result.code, 1);
    assert.equal(result.stderr, "runtime_invalid_mode\n");
    assert.equal(result.stdout, "");
  }
});
