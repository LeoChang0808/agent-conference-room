// node --test tests/e2e-acceptance/acceptance.test.mjs
// 離線：合成情境全過、故意弄壞的 fixture 會被抓到、外部聲明永遠不算驗證，且 Dot 提出的對抗案例全部被拒。
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EVIDENCE, judgeExternalClaims, simulatedCheck, summarize } from "./evidence.mjs";
import { REQUEST, runScenario, SYNTHETIC_MARKERS } from "./scenario.mjs";
import { CLAIMS_UNUSABLE, loadClaims, main, MAX_CLAIMS_BYTES, REQUIRE_REAL_REFUSED } from "./run.mjs";

const NOW = Date.parse("2027-01-01T18:00:00Z");
const judge = records => judgeExternalClaims(records, { now: NOW, syntheticMarkers: SYNTHETIC_MARKERS });
let n = 0;
/** 一筆格式完整、時間在過去、ref 不重複的聲明。 */
const claim = (seat, action, at = "2026-12-31T10:00:00Z", extra = {}) => ({ seat, action, source: "provider", transport: "mcp-oauth",
  providerEventRef: `evt-${seat}-${action}-${++n}`, committedRef: `ref-${seat}-${action}-${n}`, observedAt: at, ...extra });
const noSeatClaimed = result => Object.values(result.seats).every(seat => seat.claim !== "claimed-unverified");

async function withDir(work) {
  const dir = await mkdtemp(join(tmpdir(), "e2e-acceptance-"));
  try { return await work(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test("合成三席情境：會議、分派、執行、通知、重連、隔離全部通過", async () => {
  const checks = await runScenario();
  assert.deepEqual(checks.filter(check => check.result !== "pass").map(check => `${check.id}: ${check.detail}`), []);
  assert.ok(checks.length >= 25);
  assert.ok(checks.every(check => check.evidence === EVIDENCE.SIMULATED));
  for (const area of ["meeting", "dispatch", "execution", "notification", "reconnect", "isolation"]) {
    assert.ok(checks.some(check => check.area === area), area);
  }
  const noFetch = checks.find(check => check.id === "isolation.no-fetch");
  assert.ok(noFetch && noFetch.title.includes("不是完整 egress"));
  assert.equal(checks.some(check => check.id === "isolation.no-network"), false);
  const summary = summarize(checks);
  assert.equal(summary.simulated.verdict, "synthetic-pass");
  assert.equal(summary.realProvider.verdict, "not-verified");
  assert.equal(summary.externalClaims.status, "none");
});

test("自我測試：gate 忽略撤銷時，重連檢查會失敗（檢查不是空轉）", async () => {
  const checks = await runScenario({ fixtureFaults: { ignoreRevocation: true } });
  assert.equal(checks.find(check => check.id === "reconnect.revoked-and-reseated").result, "fail");
});

test("自我測試：N3 替身忘記已決定的分派時，重送檢查會失敗", async () => {
  const checks = await runScenario({ fixtureFaults: { forgetDecisions: true } });
  assert.equal(checks.find(check => check.id === "dispatch.replay").result, "fail");
});

// ── Dot 回報的 P0：任意自我聲明 JSON 讓三席 connectivity=real、--require-real exit 0 ──
const DOT_EXPLOIT = ["dot", "claude", "grok"].map(seat => ({ seat, action: "inbox.read", source: "provider", transport: "mcp-oauth",
  providerEventRef: "evt-fictional-1", committedRef: "ref-fictional-1", observedAt: "2030-01-01T00:00:00Z" }));

test("對抗：Dot 的原始攻擊檔（同一虛構 ID 跨三席、2030 未來時間、只有 inbox.read）整份被拒", () => {
  const result = judge(DOT_EXPLOIT);
  assert.equal(result.status, "rejected");
  assert.ok(noSeatClaimed(result));
  assert.ok(Object.values(result.seats).every(seat => seat.connectivity === "unknown"));
  assert.ok(result.records.every(entry => entry.evidence === EVIDENCE.REJECTED));
  const summary = summarize([], result);
  assert.equal(summary.realProvider.verdict, "not-verified");
});

test("對抗：跨席重用同一個 ID（時間與動作都正常）也被拒", () => {
  const records = [claim("dot", "proposal"), claim("claude", "proposal"), claim("grok", "proposal")];
  records[1].providerEventRef = records[0].providerEventRef;
  const result = judge(records);
  assert.equal(result.status, "rejected");
  assert.equal(result.records[0].reason, "ref-reused");
  assert.equal(result.records[1].reason, "ref-reused");
  assert.equal(result.records[2].reason, "file-tainted");
  const committed = [claim("dot", "proposal"), claim("grok", "review")];
  committed[1].committedRef = committed[0].committedRef;
  assert.equal(judge(committed).status, "rejected");
});

test("對抗：未來時間被拒（允許 5 分鐘時鐘誤差）", () => {
  assert.equal(judge([claim("claude", "proposal", "2030-01-01T00:00:00Z")]).status, "rejected");
  assert.equal(judge([claim("claude", "proposal", "2027-01-01T18:10:00Z")]).records[0].reason, "future-time");
  assert.equal(judge([claim("claude", "proposal", "2027-01-01T18:04:00Z")]).status, "claimed-unverified");
});

test("對抗：非因果順序（審查早於提案、回報早於開始）被拒", () => {
  const meeting = judge([claim("grok", "proposal", "2026-12-31T12:00:00Z"), claim("grok", "review", "2026-12-31T11:00:00Z")]);
  assert.equal(meeting.status, "rejected");
  assert.ok(meeting.records.every(entry => entry.reason === "non-causal-order"));
  const task = judge([claim("claude", "task.reported", "2026-12-31T12:00:00Z"), claim("claude", "task.started", "2026-12-31T13:00:00Z")]);
  assert.equal(task.status, "rejected");
  const ordered = judge([claim("grok", "proposal", "2026-12-31T11:00:00Z"), claim("grok", "review", "2026-12-31T12:00:00Z")]);
  assert.equal(ordered.status, "claimed-unverified");
});

test("對抗：只有 inbox.read／ack／reconnect 不算參與", () => {
  const result = judge([claim("dot", "inbox.read"), claim("claude", "inbox.ack"), claim("grok", "reconnect")]);
  assert.equal(result.status, "rejected");
  assert.ok(Object.values(result.seats).every(seat => seat.claim === "passive-only"));
});

test("對抗：與合成證據矛盾（ref 用了本次合成的請求、任務、grant 或 fixture ID）整份被拒", () => {
  for (const ref of [`tr-${REQUEST}-1`, "grant-seat-e2e-dot", "fixture-bearer-dot-1", "room-test-e2e-synthetic:meeting",
    `meeting-thread:${REQUEST}`]) {
    const result = judge([claim("dot", "decision", "2026-12-31T10:00:00Z", { committedRef: ref }), claim("claude", "proposal")]);
    assert.equal(result.status, "rejected", ref);
    assert.equal(result.records[0].reason, "contradicts-synthetic-evidence", ref);
    assert.ok(noSeatClaimed(result), ref);
  }
});

test("對抗：角色矛盾（非 Dot 聲稱決議或結案）整份被拒", () => {
  assert.equal(judge([claim("claude", "decision"), claim("dot", "proposal")]).status, "rejected");
  assert.equal(judge([claim("grok", "task.closed")]).records[0].reason, "role-contradiction");
});

test("外部聲明即使完全乾淨，也只是 claimed-unverified，真連線仍是 unknown／not-verified", () => {
  const result = judge([claim("dot", "proposal"), claim("claude", "proposal"), claim("grok", "proposal")]);
  assert.equal(result.status, "claimed-unverified");
  assert.ok(result.records.every(entry => entry.evidence === EVIDENCE.CLAIM));
  assert.ok(Object.values(result.seats).every(seat => seat.connectivity === "unknown" && seat.claim === "claimed-unverified"));
  const summary = summarize([], result);
  assert.equal(summary.realProvider.verdict, "not-verified");
  assert.ok(Object.values(summary.realProvider.seats).every(seat => seat.connectivity === "unknown"));
});

test("像憑證的內容整筆拒絕且不回顯", () => {
  const result = judge([claim("claude", "proposal", undefined, { note: "Bearer " + "a".repeat(20) })]);
  assert.equal(result.records[0].reason, "credential-like-content");
  assert.ok(!JSON.stringify(result).includes("aaaa"));
});

test("模擬檢查不能被改標成其他等級", () => {
  const forged = { ...simulatedCheck({ id: "x", area: "meeting", title: "x", ok: true }), evidence: "real-provider" };
  assert.throws(() => summarize([forged]), /simulated/);
});

test("loadClaims：拒絕 symlink、資料夾、超過上限、壞 JSON、壞 UTF-8，且只回泛用訊息", () => withDir(async dir => {
  const good = join(dir, "good.json");
  await writeFile(good, JSON.stringify({ records: [claim("claude", "proposal")] }));
  assert.equal((await loadClaims(good)).length, 1);
  const link = join(dir, "link.json");
  await symlink(good, link);
  await assert.rejects(loadClaims(link), { message: CLAIMS_UNUSABLE });
  const folder = join(dir, "folder");
  await mkdir(folder);
  await assert.rejects(loadClaims(folder), { message: CLAIMS_UNUSABLE });
  const big = join(dir, "big.json");
  await writeFile(big, '{"records":[' + " ".repeat(MAX_CLAIMS_BYTES) + "]}");
  await assert.rejects(loadClaims(big), { message: CLAIMS_UNUSABLE });
  const broken = join(dir, "broken.json");
  await writeFile(broken, '{"records": [SECRET-LOOKING-TEXT');
  await assert.rejects(loadClaims(broken), error => error.message === CLAIMS_UNUSABLE && !error.message.includes("SECRET"));
  const badUtf8 = join(dir, "utf8.json");
  await writeFile(badUtf8, Buffer.from([0x7b, 0xff, 0xfe, 0x7d]));
  await assert.rejects(loadClaims(badUtf8), { message: CLAIMS_UNUSABLE });
  const wrongShape = join(dir, "shape.json");
  await writeFile(wrongShape, JSON.stringify([claim("claude", "proposal")]));
  await assert.rejects(loadClaims(wrongShape), { message: CLAIMS_UNUSABLE });
  await assert.rejects(loadClaims(join(dir, "missing.json")), { message: CLAIMS_UNUSABLE });
}));

test("CLI：--require-real 一律拒絕（含 Dot 攻擊檔與乾淨聲明）；舊旗標移除；報告不覆寫", () => withDir(async dir => {
  const exploit = join(dir, "exploit.json");
  await writeFile(exploit, JSON.stringify({ records: DOT_EXPLOIT }));
  const clean = join(dir, "clean.json");
  await writeFile(clean, JSON.stringify({ records: [claim("dot", "proposal"), claim("claude", "proposal"), claim("grok", "proposal")] }));
  for (const args of [["--require-real"], ["--require-real", "--external-claims", exploit], ["--require-real", "--external-claims", clean]]) {
    const lines = [];
    assert.equal(await main(["--quiet", ...args], line => lines.push(line), { now: NOW }), 2, args.join(" "));
    assert.ok(lines.includes(REQUIRE_REAL_REFUSED));
  }
  assert.equal(await main(["--quiet", "--provider-evidence", exploit], () => {}, { now: NOW }), 64);
  const report = join(dir, "report.json");
  const lines = [];
  assert.equal(await main(["--quiet", "--external-claims", exploit, "--json", report], line => lines.push(line), { now: NOW }), 0);
  const saved = JSON.parse(await readFile(report, "utf8"));
  assert.equal(saved.summary.realProvider.verdict, "not-verified");
  assert.equal(saved.summary.externalClaims.status, "rejected");
  assert.ok(!JSON.stringify(saved).includes("evt-fictional-1"), "raw claim fields are not echoed");
  assert.ok(lines.some(line => line.includes("外部聲明：rejected")));
  assert.equal(await main(["--quiet", "--json", report], () => {}, { now: NOW }), 64, "existing report is not overwritten");
  const link = join(dir, "link.json");
  await symlink(clean, link);
  assert.equal(await main(["--quiet", "--external-claims", link], () => {}, { now: NOW }), 64);
  assert.equal(await main(["--bogus"], () => {}), 64);
}));

// Exercise the actual CLI, including a checkout whose path contains spaces.
test("CLI entry point refuses real claims and executes synthetic checks", () => {
  const entry = fileURLToPath(new URL("./run.mjs", import.meta.url));
  const denied = spawnSync(process.execPath, [entry, "--require-real"], { encoding: "utf8", timeout: 10000 });
  assert.equal(denied.status, 2);
  assert.match(denied.stdout, /--require-real/);
  const normal = spawnSync(process.execPath, [entry, "--quiet"], { encoding: "utf8", timeout: 10000 });
  assert.equal(normal.status, 0);
  assert.match(normal.stdout, /25\/25/);
  assert.match(normal.stdout, /unknown/);
});
