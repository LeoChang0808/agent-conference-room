// Source-only preflight: validate the disabled template and run its exact entrypoint locally.
// No Wrangler command, Cloudflare/account call, VPC binding, route, host, OAuth or actual credential.
import assert from "node:assert/strict";
import { readFileSync, realpathSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import worker, { ingressSettings } from "../connector-ingress-worker/worker.mjs";

const here = new URL(".", import.meta.url);
const config = JSON.parse(readFileSync(new URL("worker.disabled.json", here), "utf8"));
const expected = {
  name: "ai-office-ingress-test-preflight-disabled",
  main: "../connector-ingress-worker/worker.mjs",
  compatibility_date: "2026-12-30",
  workers_dev: false,
  preview_urls: false,
  vars: { INGRESS_ENABLED: "false" }
};

test("preflight config is exact, non-autodiscovered and has no publication, binding or secret", () => {
  assert.deepEqual(config, expected);
  assert.deepEqual(readdirSync(here).sort(), ["worker-disabled.test.mjs", "worker.disabled.json"]);
  assert.deepEqual(readdirSync(new URL("../connector-ingress-worker/", here)).sort(), ["worker.mjs", "worker.test.mjs"]);
  assert.equal(realpathSync(fileURLToPath(new URL(config.main, here))), realpathSync(fileURLToPath(new URL("../connector-ingress-worker/worker.mjs", here))));
  assert.match(config.name, /^[a-z0-9-]+$/);
  assert.match(config.compatibility_date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(typeof config.workers_dev, "boolean");
  assert.equal(typeof config.preview_urls, "boolean");
  assert.deepEqual(Object.keys(config.vars), ["INGRESS_ENABLED"]);
  assert.equal(config.vars.INGRESS_ENABLED, "false");
});

test("the real configured entrypoint returns 503 without even reading the binding, for all ingress routes while off", async () => {
  let bindingReads = 0, bindingCalls = 0;
  const fake = { ...config.vars,
    // Even accidental unrelated fixture values cannot bypass the disabled switch.
    INGRESS_PUBLIC_HOST: "office-test.example.invalid", INGRESS_OAUTH: "true",
    get EDGE() { bindingReads++; return { fetch() { bindingCalls++; throw new Error("must not forward"); } }; }
  };
  const paths = [
    ["POST", "/mcp"], ["DELETE", "/mcp"],
    ["GET", "/.well-known/oauth-protected-resource/mcp"],
    ["GET", "/.well-known/oauth-authorization-server"],
    ["GET", "/authorize?client_id=fictional"], ["POST", "/authorize"], ["POST", "/token"],
    ["GET", "/unknown"]
  ];
  for (const [method, path] of paths) {
    for (const env of [config.vars, fake]) {
      const response = await worker.fetch(new Request("https://office-test.example.invalid" + path, { method,
        ...(method === "POST" ? { body: "{}", headers: { "content-type": "application/json" } } : {}) }), env);
      assert.equal(response.status, 503, method + " " + path);
      assert.deepEqual(await response.json(), { error: "unavailable" });
      assert.equal(response.headers.get("cache-control"), "no-store");
    }
  }
  assert.equal(bindingReads, 0);
  assert.equal(bindingCalls, 0);
  assert.equal(ingressSettings(config.vars), null);
  // Even an erroneous flag-only edit still has neither public host nor binding.
  const incomplete = { ...config.vars, INGRESS_ENABLED: "true" };
  assert.equal((await worker.fetch(new Request("https://office-test.example.invalid/mcp", { method: "POST", body: "{}" }), incomplete)).status, 503);
});
