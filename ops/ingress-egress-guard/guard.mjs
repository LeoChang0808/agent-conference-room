// Synthetic isolated-namespace test only. Never attach to host or a live tunnel namespace.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { policyDigest } from "./policy-digest.mjs";
import { renderReviewedSyntheticFixture, verifyReviewedSyntheticKernel } from "../connector-egress-policy/reviewed-synthetic-fixture.mjs";

const nft = "/usr/sbin/nft";
if (process.env.AI_OFFICE_EGRESS_GUARD_SYNTHETIC !== "true") {
  process.stdout.write("egress_guard_disabled\n");
  process.exit(0);
}
if (process.getuid() !== 0) {
  process.stderr.write("egress_guard_refused_uid\n");
  process.exit(1);
}
// No local resolver exception outside the explicitly enabled synthetic one-shot profile.
const localDnsFlag = process.env.AI_OFFICE_EGRESS_GUARD_LOCAL_DNS_SYNTHETIC ?? "false";
const renderedFlag = process.env.AI_OFFICE_EGRESS_GUARD_RENDERED_FIXTURE_SYNTHETIC ?? "false";
const oneShot = process.env.AI_OFFICE_EGRESS_GUARD_ONE_SHOT_SYNTHETIC === "true";
if (![localDnsFlag, renderedFlag].every(flag => ["false", "true"].includes(flag)) ||
    ((localDnsFlag === "true" || renderedFlag === "true") && !oneShot) ||
    (localDnsFlag === "true" && renderedFlag === "true") ||
    (renderedFlag === "true" && process.argv.length !== 2)) {
  process.stderr.write("egress_guard_refused_profile\n");
  process.exit(1);
}
const profile = renderedFlag === "true" ? "rendered-fixture" : localDnsFlag === "true" ? "local-dns" : "baseline";
const policy = profile === "local-dns" ? "/guard/policy.local-dns.nft" : "/guard/policy.nft";
const run = (args, input) => {
  const r = spawnSync(nft, args, { encoding: "utf8", timeout: 5000, maxBuffer: 1024 * 1024, ...(input === undefined ? {} : { input }) });
  if (r.status !== 0) throw Error(`nft ${args[0]} failed`);
  return r.stdout;
};
try {
  // An internal Docker bridge can install its embedded DNS NAT rules before the guard starts.
  // Admit only that exact narrow known baseline, or none; never flush/change it. Other tables/rules refuse.
  const old = JSON.parse(run(["-j", "list", "ruleset"])).nftables.filter(x => !x.metainfo);
  if (old.length) {
    const exact = (value, expected) => assert.deepEqual(Object.keys(value).filter(k => k !== "handle").sort(), expected.sort());
    const tables = old.filter(x => x.table).map(x => x.table);
    assert.equal(tables.length, 1);
    exact(tables[0], ["family", "name"]);
    assert.equal(tables[0].family, "ip"); assert.equal(tables[0].name, "nat");
    const chains = old.filter(x => x.chain).map(x => x.chain);
    assert.deepEqual(chains.map(c => c.name).sort(), ["DOCKER_OUTPUT", "DOCKER_POSTROUTING", "OUTPUT", "POSTROUTING"]);
    for (const c of chains) {
      assert.equal(c.family, "ip"); assert.equal(c.table, "nat");
      if (c.name.startsWith("DOCKER_")) exact(c, ["family", "table", "name"]);
      else {
        exact(c, ["family", "table", "name", "type", "hook", "prio", "policy"]);
        assert.equal(c.type, "nat"); assert.equal(c.policy, "accept");
        assert.equal(c.hook, c.name.toLowerCase());
        assert.equal(c.prio, c.name === "OUTPUT" ? -100 : 100);
      }
    }
    const rules = old.filter(x => x.rule).map(x => x.rule);
    assert.equal(old.length, 1 + 4 + 6); assert.equal(rules.length, 6);
    const signatures = [];
    const match = (protocol, field, right) => ({ match: { op: "==", left: { payload: { protocol, field } }, right } });
    for (const r of rules) {
      exact(r, ["family", "table", "chain", "expr"]);
      assert.equal(r.family, "ip"); assert.equal(r.table, "nat");
      const expr = r.expr.filter(e => !e.counter);
      if (r.chain === "OUTPUT" || r.chain === "POSTROUTING") {
        assert.deepEqual(expr, [match("ip", "daddr", "127.0.0.11"), { jump: { target: "DOCKER_" + r.chain } }]);
        signatures.push(r.chain);
      } else {
        const output = r.chain === "DOCKER_OUTPUT";
        assert.ok(output || r.chain === "DOCKER_POSTROUTING");
        const protocol = expr[1]?.match?.left?.payload?.protocol;
        const port = expr[1]?.match?.right;
        assert.ok(["tcp", "udp"].includes(protocol)); assert.ok(output ? port === 53 : Number.isInteger(port) && port > 1023 && port <= 65535);
        assert.deepEqual(expr, [match("ip", output ? "daddr" : "saddr", "127.0.0.11"), match(protocol, output ? "dport" : "sport", port), { xt: { type: "target", name: output ? "DNAT" : "SNAT" } }]);
        signatures.push(r.chain + ":" + protocol);
      }
    }
    assert.deepEqual(signatures.sort(), ["DOCKER_OUTPUT:tcp", "DOCKER_OUTPUT:udp", "DOCKER_POSTROUTING:tcp", "DOCKER_POSTROUTING:udp", "OUTPUT", "POSTROUTING"]);
  }
  // A rendered fixture accepts no file, stdin, endpoint argument or config from the caller.
  // Source hash and independent kernel tuple expectations are fixed in the reviewed module.
  const rendered = profile === "rendered-fixture" ? renderReviewedSyntheticFixture() : null;
  const policyHash = rendered ? rendered.sha256 : createHash("sha256").update(readFileSync(policy)).digest("hex");
  if (profile === "local-dns") assert.equal(policyHash, "6d36f0897a0241b420e6d3066ffb60bfbe0fa699daa20e0765910d583326c0ea");
  if (rendered) {
    run(["-c", "-f", "-"], rendered.policy);
    run(["-f", "-"], rendered.policy);
  } else {
    run(["-c", "-f", policy]);
    run(["-f", policy]);
  }
  const installed = JSON.parse(run(["-j", "list", "table", "inet", "ai_office_ingress"]));
  if (rendered) {
    const digest = verifyReviewedSyntheticKernel(installed);
    process.stdout.write(`egress_guard_rendered_fixture_source ${policyHash}\n`);
    process.stdout.write(`egress_guard_rendered_fixture_verified ${digest}\n`);
    process.exit(0);
  }
  const chains = installed.nftables.filter(x => x.chain).map(x => x.chain);
  assert.deepEqual(chains.map(c => c.name).sort(), ["forward", "input", "output"]);
  assert.ok(chains.every(c => c.policy === "drop"));
  for (const name of profile === "local-dns" ? ["local_deny4"] : ["local_deny4", "resolver4", "tunnel4"]) {
    const set = installed.nftables.find(x => x.set?.name === name)?.set;
    assert.ok(set); assert.deepEqual(set.elem ?? [], []);
  }
  process.stdout.write(`egress_guard_synthetic_loaded ${policyHash}\n`);
  if (oneShot) {
    // A separate unprivileged holder already owns this disposable namespace, with no dependents.
    // Verify the pinned installed policy, exit, and leave no running process with NET_ADMIN.
    // Never flush/delete the table on exit. Stop/recreate the holder and every dependent for a new policy.
    const digest = policyDigest(installed, profile);
    assert.equal(digest, profile === "local-dns" ? "eefc7f751a7957111bef31ade93d9e7663e6855dab4c7b42a56fbd85230375ad" : "c6bd893c4e4cd5cd1ec97e1fe1b29359b3e0212eaec42b9e81bcbe735b094767");
    process.stdout.write(`egress_guard_one_shot_verified ${digest}\n`);
    process.exit(0);
  }
  // Legacy isolated proof only: hold the namespace; never flush/delete the table on exit.
  setInterval(() => {}, 1000);
} catch {
  process.stderr.write("egress_guard_refused_policy\n");
  process.exit(1);
}
