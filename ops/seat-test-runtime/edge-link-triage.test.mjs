// N5 core side, offline: the edge link carries Dot's triage only with its own switch, only with the edge link on,
// and only when core itself runs the triage. No database, network or socket is opened here.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { configText, writeOwnerFile } from "./files.mjs";
import { EDGE_LINK_TRIAGE, edgeLinkSettings } from "./edge-link.mjs";
import { layout } from "./layout.mjs";
import { startCore } from "./roles.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const ON = { AI_OFFICE_EDGE_LINK_ENABLED: "true", AI_OFFICE_EDGE_LINK_GID: "64532", AI_OFFICE_EDGE_LINK_TENANT: "tenant-n5",
  AI_OFFICE_EDGE_LINK_VOLUME: "ai-office-edge-link-test-0a1b2c3d" };

test("the edge link's triage switch: absent (off) or exactly true, and only with the edge link on", () => {
  assert.equal(EDGE_LINK_TRIAGE, "AI_OFFICE_EDGE_LINK_TRIAGE");
  assert.equal(edgeLinkSettings(ON).triage, undefined, "off by default; the settings keep their earlier shape");
  assert.equal(edgeLinkSettings({ ...ON, AI_OFFICE_EDGE_LINK_TRIAGE: "true" }).triage, true);
  for (const value of ["TRUE", "1", "false", ""]) {
    assert.throws(() => edgeLinkSettings({ ...ON, AI_OFFICE_EDGE_LINK_TRIAGE: value }), { code: "E_EDGE_LINK_TRIAGE" }, value);
  }
  assert.throws(() => edgeLinkSettings({ AI_OFFICE_EDGE_LINK_TRIAGE: "true" }), { code: "E_EDGE_LINK_SETTINGS" });
  assert.throws(() => edgeLinkSettings({ AI_OFFICE_TASK_TRIAGE: "true", AI_OFFICE_EDGE_LINK_TRIAGE: "true" }), { code: "E_EDGE_LINK_SETTINGS" });
});

test("core refuses the edge triage without its own triage, before it opens a pool or a socket", async () => {
  const root = await mkdtemp(join(tmpdir(), "n5-core-"));
  try {
    await chmod(root, 0o755);
    const paths = layout(root);
    await mkdir(paths.state, { recursive: true, mode: 0o700 });
    await writeOwnerFile(paths.config, configText({ officeId: "office-test-n5", roomId: "room-test-n5" }));
    const opened = [];
    class Pool { constructor() { opened.push("pool"); } on() {} async end() {} }
    for (const env of [{ ...ON, AI_OFFICE_EDGE_LINK_TRIAGE: "true" }, { ...ON, AI_OFFICE_EDGE_LINK_TRIAGE: "true", AI_OFFICE_TASK_TRIAGE: "TRUE" }]) {
      assert.equal((await startCore({ paths, Pool, env }).catch(error => error)).code, "E_EDGE_LINK_TRIAGE", JSON.stringify(env));
    }
    assert.deepEqual(opened, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("compose: both triage switches are separate overrides; the plain files keep them off", () => {
  const json = path => JSON.parse(readFileSync(join(here, path), "utf8"));
  assert.deepEqual(json("compose.edge-link-triage.json"), { services: { core: { environment: { AI_OFFICE_EDGE_LINK_TRIAGE: "true" } } } });
  assert.deepEqual(json("../connector-edge/compose.connector-edge-triage.json"),
    { services: { "connector-edge": { environment: { CONNECTOR_EDGE_TASK_TRIAGE: "true" } } } });
  const text = ["compose.json", "compose.edge-link.json", "compose.task-triage.json", "../connector-edge/compose.connector-edge.json"]
    .map(path => readFileSync(join(here, path), "utf8")).join("\n");
  assert.equal(text.includes("AI_OFFICE_EDGE_LINK_TRIAGE"), false);
  assert.equal(text.includes("CONNECTOR_EDGE_TASK_TRIAGE"), false);
});
