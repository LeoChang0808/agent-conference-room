// Package M wiring: core starts the edge link only when AI_OFFICE_EDGE_LINK_ENABLED is exactly "true". Offline:
// a temporary runtime layout and a pool that is never queried (nothing here reaches a database or a network).
import assert from "node:assert/strict";
import { chmod, chown, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { newEdgeLinkKeyText } from "../../cloudflare-room/src/office-edge-link-key.mjs";
import { configText, newLinkKey, writeOwnerFile } from "./files.mjs";
import { eventsText } from "./events.mjs";
import { edgeLinkPaths } from "./edge-link.mjs";
import { layout } from "./layout.mjs";
import { startCore } from "./roles.mjs";

const ROOT = process.getuid() === 0;
const ROOM = { officeId: "office-test-wiring", roomId: "room-test-wiring" };
// As root a made-up edge group; otherwise the test user's own group, which startCore's real process ids would
// call core's own group, so those cases only run as root.
const EDGE_GID = 64532;
class Pool {
  constructor() { this.ended = false; }
  on() {}
  async end() { this.ended = true; }
  async connect() { throw new Error("no database in this test"); }
  async query() { throw new Error("no database in this test"); }
}

async function runtime() {
  const root = await mkdtemp(join(tmpdir(), "m-wiring-"));
  await chmod(root, 0o755);
  const paths = layout(root), edge = edgeLinkPaths(root);
  for (const dir of [paths.state, join(root, "secrets/db-core"), join(root, "secrets/link"), paths.control, paths.link,
    join(root, "secrets/edge-link")]) await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeOwnerFile(paths.config, configText(ROOM));
  await writeOwnerFile(paths.dbCoreSecret, "fictional-core-password");
  await writeOwnerFile(paths.linkSecret, JSON.stringify(newLinkKey()));
  await writeFile(edge.key, newEdgeLinkKeyText({ tenant: "tenant-wiring", ...ROOM }), { mode: 0o600 });
  await mkdir(edge.dir);
  if (ROOT) await chown(edge.dir, 0, EDGE_GID);
  await chmod(edge.dir, 0o2710);
  return { root, paths, edge, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("flag absent: core serves only its link socket; a half-set flag stops core before anything listens", async () => {
  const r = await runtime();
  try {
    const core = await startCore({ paths: r.paths, Pool, env: {} });
    try {
      assert.equal(core.edge, null);
      assert.ok((await stat(r.paths.socket)).isSocket());
      assert.equal(await stat(r.edge.socket).catch(() => null), null, "no edge socket");
    } finally { await core.close(); }
    for (const env of [{ AI_OFFICE_EDGE_LINK_GID: String(EDGE_GID) }, { AI_OFFICE_EDGE_LINK_ENABLED: "1" },
      { AI_OFFICE_EDGE_LINK_TENANT: "tenant-wiring" }, { AI_OFFICE_EDGE_LINK_VOLUME: "ai-office-edge-link-test-0a1b2c3d" }]) {
      const outcome = await startCore({ paths: r.paths, Pool, env }).then(async core => { await core.close(); return "started"; }, error => error.code);
      assert.equal(outcome, "E_EDGE_LINK_SETTINGS", JSON.stringify(env));
    }
    // On, but without core's own tenant: refused before anything listens, events or not.
    for (const events of [{}, { AI_OFFICE_EVENTS_ENABLED: "true" }]) {
      await assert.rejects(startCore({ paths: r.paths, Pool, env: { AI_OFFICE_EDGE_LINK_ENABLED: "true",
        AI_OFFICE_EDGE_LINK_GID: String(EDGE_GID), AI_OFFICE_EDGE_LINK_VOLUME: "ai-office-edge-link-test-0a1b2c3d", ...events } }), { code: "E_EDGE_LINK_TENANT" });
      assert.equal(await stat(r.paths.socket).catch(() => null), null, "nothing listened");
    }
  } finally { await r.cleanup(); }
});

test("flag on: core also serves the edge socket (0660, edge group), and closes both", { skip: !ROOT && "needs a second group (run as root)" }, async () => {
  const r = await runtime();
  try {
    const env = { AI_OFFICE_EDGE_LINK_ENABLED: "true", AI_OFFICE_EDGE_LINK_GID: String(EDGE_GID), AI_OFFICE_EDGE_LINK_TENANT: "tenant-wiring",
      AI_OFFICE_EDGE_LINK_VOLUME: "ai-office-edge-link-test-0a1b2c3d" };
    const core = await startCore({ paths: r.paths, Pool, env });
    try {
      assert.equal(core.edge.events, false, "no events route without core events");
      const info = await stat(r.edge.socket);
      assert.ok(info.isSocket());
      assert.deepEqual([info.mode & 0o777, info.gid], [0o660, EDGE_GID]);
    } finally { await core.close(); }
    // An unsafe edge directory stops core, and the core link socket it had opened is closed again.
    const refused = async (extra, code, why) => assert.equal(await startCore({ paths: r.paths, Pool, env: { ...env, ...extra } })
      .then(async started => { await started.close(); return "started"; }, error => error.code), code, why);
    await chmod(r.edge.dir, 0o2770);
    await refused({}, "E_EDGE_LINK_UNSAFE", "an edge directory the group can write");
    assert.equal(await stat(r.paths.socket).catch(() => null), null, "the core link socket was closed again");
    await chmod(r.edge.dir, 0o2710);
    await refused({ AI_OFFICE_EDGE_LINK_GID: String(process.getgid()) }, "E_EDGE_LINK_GID", "core's own group is never the edge group");
    // Events off: core's own tenant setting must be the key's tenant.
    await refused({ AI_OFFICE_EDGE_LINK_TENANT: "tenant-wiring-other" }, "E_EDGE_LINK_BINDING", "events off: core set for another tenant");
    // Events on: core's tenant must also be the events tenant.
    await mkdir(join(r.root, "secrets/events"), { mode: 0o700 });
    await writeOwnerFile(r.paths.eventsConfig, eventsText({ tenant: "tenant-wiring-other", callbackHosts: ["dot.office-synthetic.net"] }));
    await writeOwnerFile(r.paths.eventsKey, Buffer.alloc(32, 9).toString("base64url"));
    await refused({ AI_OFFICE_EVENTS_ENABLED: "true" }, "E_EDGE_LINK_TENANT", "events on: the events tenant is another");
    await refused({ AI_OFFICE_EVENTS_ENABLED: "true", AI_OFFICE_EDGE_LINK_TENANT: "tenant-wiring-other" }, "E_EDGE_LINK_BINDING",
      "events on: core and events agree, but the key is for another tenant");
    assert.equal(await stat(r.paths.socket).catch(() => null), null, "no core link socket left behind");
    // No explicit deployment volume, or the old fixed name: refused before anything listens.
    for (const volume of [undefined, "ai-office-edge-link"]) {
      const bad = { ...env };
      if (volume === undefined) delete bad.AI_OFFICE_EDGE_LINK_VOLUME; else bad.AI_OFFICE_EDGE_LINK_VOLUME = volume;
      assert.equal(await startCore({ paths: r.paths, Pool, env: bad }).then(async c => { await c.close(); return "started"; }, e => e.code),
        "E_EDGE_LINK_VOLUME", String(volume));
    }
    const again = await startCore({ paths: r.paths, Pool, env });
    await again.close();
  } finally { await r.cleanup(); }
});
