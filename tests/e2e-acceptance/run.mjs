#!/usr/bin/env node
// 三席端到端驗收 CLI（離線、合成資料）。
//
//   node tests/e2e-acceptance/run.mjs                       跑合成情境，印出摘要
//   node tests/e2e-acceptance/run.mjs --json out.json       另存完整 JSON 報告（不覆寫已存在的檔案）
//   node tests/e2e-acceptance/run.mjs --external-claims c.json
//                                                           讀一份外部聲明（attestation），只做格式與一致性分級後顯示；
//                                                           不連網、不回顯原始欄位、不計入任何通過判定
//   node tests/e2e-acceptance/run.mjs --require-real        一律拒絕：本工具無法驗證真 provider 連線
//
// exit code：0 合成情境全過；1 合成情境有失敗；2 --require-real（永遠拒絕）；64 參數或檔案錯誤。
import { constants } from "node:fs";
import { pathToFileURL } from "node:url";
import { lstat, open, writeFile } from "node:fs/promises";
import { judgeExternalClaims, summarize } from "./evidence.mjs";
import { runScenario, SYNTHETIC_MARKERS } from "./scenario.mjs";

export const MAX_CLAIMS_BYTES = 256 * 1024;
const MAX_CLAIM_RECORDS = 1000;
export const CLAIMS_UNUSABLE = "外部聲明檔無法使用（必須是非 symlink 的一般檔案、大小在上限內、格式為 { \"records\": [...] }）";
export const REQUIRE_REAL_REFUSED = "--require-real 已拒絕：本工具只能產生模擬證據，無法驗證真 provider 連線；外部聲明也不算驗證。";

function parse(argv) {
  const options = { json: null, claims: null, requireReal: false, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json" || arg === "--external-claims") {
      const value = argv[++i];
      if (!value) throw new Error(arg + " 需要路徑");
      if (arg === "--json") options.json = value; else options.claims = value;
    } else if (arg === "--require-real") options.requireReal = true;
    else if (arg === "--quiet") options.quiet = true;
    else if (arg === "--provider-evidence") throw new Error("--provider-evidence 已移除；外部資料只能用 --external-claims 顯示，不算驗證");
    else throw new Error("未知參數：" + arg);
  }
  return options;
}

/** 只讀非 symlink 的一般檔案，依實際讀到的位元組設上限；任何錯誤都只回泛用訊息。 */
export async function loadClaims(path) {
  let handle;
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error("unusable");
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await handle.stat()).isFile()) throw new Error("unusable");
    const buffer = Buffer.alloc(MAX_CLAIMS_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_CLAIMS_BYTES) throw new Error("unusable");
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length)));
    if (parsed === null || typeof parsed !== "object" || !Array.isArray(parsed.records) || parsed.records.length > MAX_CLAIM_RECORDS) {
      throw new Error("unusable");
    }
    return parsed.records;
  } catch {
    throw new Error(CLAIMS_UNUSABLE);
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function main(argv = process.argv.slice(2), out = console.log, { now = Date.now() } = {}) {
  let options;
  try { options = parse(argv); } catch (error) { out(error.message); return 64; }
  if (options.requireReal) { out(REQUIRE_REAL_REFUSED); return 2; }
  let records = [];
  if (options.claims) {
    try { records = await loadClaims(options.claims); } catch (error) { out(error.message); return 64; }
  }
  const checks = await runScenario({ log: line => { if (!options.quiet) out(line); } });
  const claims = judgeExternalClaims(records, { now, syntheticMarkers: SYNTHETIC_MARKERS });
  const summary = summarize(checks, claims);
  const { simulated, realProvider, externalClaims } = summary;
  const lines = ["", "── 結果 ──",
    `合成情境（simulated 證據）：${simulated.passed}/${simulated.total} 通過 → ${simulated.verdict}`,
    ...Object.entries(simulated.byArea).map(([area, c]) => `  ${area}: ${c.passed}/${c.total}`),
    `真 provider 連線：${realProvider.verdict}（三席皆 unknown；本工具無法驗證）`,
    `外部聲明：${externalClaims.status}（attestation，未驗證，不計分）`,
    ...(externalClaims.status === "none" ? [] : Object.entries(externalClaims.seats).map(([seat, s]) =>
      `  ${seat}: ${s.claim}，被拒 ${s.rejected} 筆`)),
    "注意：模擬結果與外部聲明都不算真連線。"];
  if (simulated.failed.length) lines.push("失敗項目：" + simulated.failed.join(", "));
  for (const line of lines) out(line);
  if (options.json) {
    const report = { schema: "ai-office.e2e-acceptance.v2", synthetic: true, generatedAt: new Date(now).toISOString(),
      checks, externalClaims: claims.records.map(({ index, seat, action, evidence, reason }) => ({ index, seat, action, evidence, reason })),
      summary };
    try { await writeFile(options.json, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 }); }
    catch { out("無法寫入報告（不覆寫既有檔案）"); return 64; }
    out("報告：" + options.json);
  }
  return simulated.verdict === "synthetic-pass" ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main();
