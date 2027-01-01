#!/usr/bin/env bash
# Offline packaging smoke: no credentials, ports, volume, tunnel or persistent service.
set -euo pipefail
cd "$(dirname "$0")/../.."
base='node:22.24.0-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298'
image="${1:-ai-office/connector-edge:packaging-smoke}"
docker image inspect "$base" >/dev/null # Fail if the pinned base is not already cached.
docker build --network none --pull=false --provenance=false --build-arg SOURCE_DATE_EPOCH=0 --output type=image,rewrite-timestamp=true \
  -f ops/connector-edge/Dockerfile -t "$image" .
run=(docker run --rm --pull never --network none --read-only --cap-drop ALL --security-opt no-new-privileges)
test "$(docker image inspect "$image" --format '{{.Config.User}}')" = '65532:65532'
test "$(docker image inspect "$image" --format '{{len .Config.ExposedPorts}}')" = '0'
test "$("${run[@]}" "$image")" = 'connector_edge_disabled'
"${run[@]}" "$image" node --input-type=module -e '
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { main, loadEdgeConfig } from "./ops/connector-edge/edge.mjs";
assert.equal(process.getuid(), 65532);
assert.equal(process.getgid(), 65532);
const dir = fs.lstatSync("/run/connector-edge");
assert.ok(dir.isDirectory());
assert.equal(dir.uid, 65532);
assert.equal(dir.gid, 65532);
assert.equal(dir.mode & 0o777, 0o700);
assert.equal(fs.readdirSync("/run/connector-edge").length, 0);
assert.ok(Object.values(os.networkInterfaces()).flat().every(i => i.internal));
const rootMount = fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n").map(x => x.split(" ")).find(x => x[4] === "/");
assert.ok(rootMount[5].split(",").includes("ro"));
assert.deepEqual(fs.readdirSync("/app").sort(), ["cloudflare-room", "ops"]);
assert.deepEqual(fs.readdirSync("/app/ops/connector-edge"), ["edge.mjs"]);
const entry = fs.statSync("/app/ops/connector-edge/edge.mjs");
assert.equal(entry.uid, 0); assert.equal(entry.mode & 0o777, 0o444);
const deps = fs.readdirSync("/app/cloudflare-room/src").sort();
assert.deepEqual(deps, [
  "office-auth-fixture.mjs",
  "office-connector-edge.mjs",
  "office-connector-pairing-cli.mjs",
  "office-core-seat-gate-client.mjs",
  "office-core-seat-gate.mjs",
  "office-core-service-identity.mjs",
  "office-edge-link-key.mjs",
  "office-mcp-events-core-client.mjs",
  "office-mcp-events-core.mjs",
  "office-meeting-link-client.mjs",
  "office-meeting-link.mjs",
  "office-meeting-mcp.mjs",
  "office-mcp-gateway.mjs",
  "office-room-meeting-thread.mjs",
  "office-room-seat-credential.mjs",
  "office-room-storage-port.mjs",
  "office-room-task-service.mjs",
  "office-task-model.mjs",
].sort());
for (const f of deps) {
  const st = fs.statSync("/app/cloudflare-room/src/" + f);
  assert.equal(st.uid, 0); assert.equal(st.mode & 0o777, 0o444);
}
assert.deepEqual(loadEdgeConfig(process.env), { enabled: false });
const logs = [];
assert.equal(await main(process.env, { out: s => logs.push(s) }), null);
assert.deepEqual(logs, ["connector_edge_disabled\n"]);
console.log("connector_edge_image_boundary_ok");
'
# Docker copies directory ownership/mode into a fresh anonymous socket volume.
# --rm removes that volume, and no process binds a socket.
"${run[@]}" -v /run/connector-edge "$image" node -e '
const assert = require("node:assert/strict"), fs = require("node:fs");
const s = fs.statSync("/run/connector-edge");
assert.equal(s.uid, 65532); assert.equal(s.gid, 65532); assert.equal(s.mode & 0o777, 0o700);
assert.deepEqual(fs.readdirSync("/run/connector-edge"), []);
console.log("connector_edge_socket_volume_ok");
'
negative() {
  local actual rc=0
  actual=$("${run[@]}" -e "$1" "$image" 2>&1) || rc=$?
  test "$rc" = 1
  test "$actual" = "$2"
}
negative 'CONNECTOR_EDGE_ENABLED=true' 'connector_edge_refused public_host'
negative 'CONNECTOR_EDGE_CORE_URL=http://localhost' 'connector_edge_refused core_tcp'
docker image inspect "$image" --format 'image_id={{.Id}} architecture={{.Architecture}}'
echo 'Connector edge packaging smoke PASS'
