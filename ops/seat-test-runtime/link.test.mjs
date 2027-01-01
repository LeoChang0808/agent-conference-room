// The gateway's core link socket: a leftover socket is replaced only when a probe shows it dead or gone. Offline,
// temporary directories, no TCP.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmod, link, mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { listenOnSocket, probeSocket } from "./link.mjs";

const listen = (server, path) => new Promise(resolve => server.listen(path, resolve));
const close = server => new Promise(resolve => server.close(() => resolve()));
const outcome = promise => promise.then(() => "listened", error => error.code);
const answers = path => new Promise(resolve => {
  const socket = connect(path);
  socket.once("connect", () => { socket.destroy(); resolve(true); });
  socket.once("error", () => resolve(false));
});

async function scratch() {
  const root = await mkdtemp(join(tmpdir(), "link-probe-"));
  const dir = join(root, "link");
  await mkdir(dir, { mode: 0o700 });
  await chmod(dir, 0o700);
  return { root, socket: join(dir, "core.sock"), cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("a live core link socket is never replaced, and keeps serving", async () => {
  const s = await scratch();
  const live = createServer(socket => socket.end());
  try {
    await listen(live, s.socket);
    const before = (await stat(s.socket)).ino;
    const next = createServer();
    try {
      assert.equal(await outcome(listenOnSocket(next, s.socket)), "E_SOCKET_IN_USE");
      assert.equal(next.listening, false);
      assert.equal((await stat(s.socket)).ino, before, "the same socket is still there");
      assert.equal(await answers(s.socket), true, "and the running core still answers");
    } finally { if (next.listening) await close(next); }
  } finally { await close(live); await s.cleanup(); }
});

test("a dead socket left by an earlier run is replaced; a vanished one is fine", async () => {
  const s = await scratch();
  const next = createServer();
  try {
    // A socket inode nothing listens on: listen, keep a second name, close (which removes the first), move it back.
    const old = createServer();
    await listen(old, s.socket);
    await link(s.socket, s.socket + ".kept");
    await close(old);
    await rename(s.socket + ".kept", s.socket);
    assert.equal(await probeSocket(s.socket), "dead");
    assert.equal(await outcome(listenOnSocket(next, s.socket)), "listened");
    assert.equal(await answers(s.socket), true);
    await close(next);
    const after = createServer();
    await listen(after, s.socket);
    await link(s.socket, s.socket + ".kept");
    await close(after);
    await rename(s.socket + ".kept", s.socket);
    const third = createServer();
    assert.equal(await outcome(listenOnSocket(third, s.socket, { probe: async path => { await rm(path); return "gone"; } })), "listened");
    await close(third);
  } finally { if (next.listening) await close(next); await s.cleanup(); }
});

test("a failed probe fails closed and leaves the socket alone", async () => {
  const s = await scratch();
  try {
    const old = createServer();
    await listen(old, s.socket);
    await link(s.socket, s.socket + ".kept");
    await close(old);
    await rename(s.socket + ".kept", s.socket);
    const before = (await stat(s.socket)).ino;
    for (const probe of [async () => { throw Object.assign(new Error("x"), { code: "E_SOCKET_PROBE" }); }, async () => "unknown",
      async () => undefined]) {
      const next = createServer();
      try {
        assert.equal(await outcome(listenOnSocket(next, s.socket, { probe })), "E_SOCKET_PROBE");
        assert.equal(next.listening, false);
        assert.equal((await stat(s.socket)).ino, before, "not unlinked");
      } finally { if (next.listening) await close(next); }
    }
  } finally { await s.cleanup(); }
});

test("the probe names only ECONNREFUSED dead and ENOENT gone; any other error or no answer fails closed", async () => {
  const fake = (event, code) => () => {
    const socket = new EventEmitter();
    socket.destroy = () => {};
    if (event) setImmediate(() => socket.emit(event, code ? Object.assign(new Error(code), { code }) : undefined));
    return socket;
  };
  assert.equal(await probeSocket("/x", { dial: fake("connect") }), "live");
  assert.equal(await probeSocket("/x", { dial: fake("error", "ECONNREFUSED") }), "dead");
  assert.equal(await probeSocket("/x", { dial: fake("error", "ENOENT") }), "gone");
  for (const code of ["EACCES", "EPERM", "ENOTSOCK", "ECONNRESET", "EAGAIN", undefined]) {
    await assert.rejects(probeSocket("/x", { dial: fake("error", code) }), { code: "E_SOCKET_PROBE" }, String(code));
  }
  await assert.rejects(probeSocket("/x", { dial: fake(null), timeoutMs: 20 }), { code: "E_SOCKET_PROBE" }, "no answer");
  await assert.rejects(probeSocket("/x", { dial: () => { throw new Error("x"); } }), { code: "E_SOCKET_PROBE" });
});
