/**
 * bench-repro.mjs —— 一条命令复现 README 顶部的两个指标
 *
 *   node scripts/bench-repro.mjs
 *   # hot-list tokens: 417 (fixture=2000-edges, tier=L5)
 *   # failure-retention: 8 / 8
 *
 * 退出码：
 *   0  两个指标与基线一致
 *   2  数字漂移（算法或夹具变了，需要人工确认后更新基线）
 *   1  复跑失败（bench 跑不通 / 渲染抛错 / 保留数不足）
 */
import { spawnSync } from "node:child_process";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";

// ★ C695（AB 复核 M3）：本脚本依赖 `test/` 里的夹具，而 **test/ 不进 npm 包**。
//   静态 import 在安装版里会直接抛 ERR_MODULE_NOT_FOUND，用户看到的是"插件坏了"而不是
//   "这个脚本要源码树"。改成动态 import + 一句人话，退出码 2（区别于断言失败 1）。
let fixtures = null;
try {
  fixtures = await import("../test/graph-fixtures.mjs");
} catch {
  console.error("bench-repro 是**源码树专用**脚本：它需要 test/graph-fixtures.mjs，而 test/ 不在 npm 包里。");
  console.error("请在仓库 checkout 里运行；用 npm 安装的版本无法执行本脚本（这不是插件故障）。");
  process.exit(2);
}
const { createGraph, addUserNodeId, addEdge, settleEdge, addAgentNode } = fixtures;
import { renderFacts } from "../src/rooms/ledger.mjs";

const HERE = nodePath.dirname(fileURLToPath(import.meta.url));
const ROOT = nodePath.join(HERE, "..");

/** 基线：只在有意改变算法/夹具时更新，并同步 README。 */
// ★ 2026-11-01（C18）：446 → 447 —— 失败边新增 ↻k 重试计数（只在同 action 组里最近一条上标，+1 tok）。
// ★ 2026-11-02（C51）：447 → 446 —— L2+ 标记图例压成一行（`a = x · b = y`），夹具只有 1 个标记键，省 1 tok；
//   真实会话图例常有 2–4 个键，省得更多（无任何语义丢失）。
// ★ 2026-11-02（C56）：430 → 415 —— 两处冗余指针（省略行的 "/ by seq in the session log"、
//   UNVERIFIED 计数行的 "— detail in graph.json"）去掉：位置信息已由 graph.json / nodes/<id>.md 承载。
// ★ 2026-11-02（C52）：446 → 430 —— 同类失败把标记提到一行汇总（`# all N failures: blocked:permission`），
//   逐行不再重复 ⇒ 10 行省 16 tok；语义由汇总行 + 图例保住（唯一标记串不同时不会并，如 retry-if 指针）。
// ★ 2026-11-01：351 → 446。原因：新增「出处全档保留」（失败边在 L2+ 也带 (sa-b)）与
//   「OPTIONS 不许沉默」（L2+ 留一行计数）—— 信息多了，token 自然涨。仍在 hotLedgerMaxTokens=500 内。
// ★ C705：模型可见文案从 "omitted for budget" 改为 "not listed here"（不让模型看见内部预算），
//   该行少 1 token ⇒ 基线从 417 → 416。这不是性能回退，是同一个夹具上文案变短的算术结果。
const EXPECTED_TOKENS = 416;
const EXPECTED_TIER = 5;
const EXPECTED_RETENTION = 8;

function fail(code, message) {
  console.error(`\n[FAIL] ${message}`);
  process.exit(code);
}

/* ── 指标一：热清单 tokens（2000 边夹具，L5 降级档） ── */
const benchArgs = [nodePath.join(ROOT, "test", "bench.mjs"), "2000", ...(process.argv.includes("--write") ? ["--write"] : [])];
const bench = spawnSync(process.execPath, benchArgs, {
  cwd: ROOT,
  encoding: "utf8",
});
if (bench.status !== 0) {
  console.error(bench.stdout || "");
  console.error(bench.stderr || "");
  fail(1, "test/bench.mjs 2000 无法跑通");
}
const summary = (bench.stdout.match(/热上下文 (\d+) tokens（丢边 (\d+) 条(?:，档位 L(\d+))?/) || []);
if (!summary.length) fail(1, "无法从 bench 输出解析热上下文 tokens");
const tokens = Number(summary[1]);
const omitted = Number(summary[2]);
// ★ C85：档位从 stdout 拿（旧写法读证据文件，一旦 bench 不写盘就会拿旧档位比对）
const tier = summary[3] === undefined ? null : Number(summary[3]);

/* ── 指标二：失败保留（8 条互不相同的失败原因是否逐字可见） ── */
const CAUSES = Array.from({ length: EXPECTED_RETENTION }, (_, i) => `ERR_${i}: unique failure cause ${i}`);
const g = createGraph({ sessionId: "bench-repro", cwd: process.cwd() });
let last = addUserNodeId(g, { seq: 1, text: "保持全部失败原因逐字可见，不得省略。" });
for (let i = 0; i < CAUSES.length; i += 1) {
  const edge = addEdge(g, {
    from: last,
    intent: `第 ${i} 步：尝试修复模块 ${i}`,
    action: `bash(npm test -- case${i})`,
    evidence: { start: 100 + i * 8, end: 104 + i * 8 },
  });
  settleEdge(g, edge, {
    to: null,
    result: "failure",
    verify: { kind: "exit", summary: "exit 1" },
    errorSnippet: CAUSES[i],
  });
  last = addAgentNode(g, { seq: 10 + i, turn: i, goal: `推进到第 ${i} 步`, worldHash: `W${i}`, constraintHash: "C1" });
}

let facts = "";
try {
  facts = renderFacts(g);
} catch (error) {
  fail(1, `renderFacts 抛错：${String(error?.message ?? error)}`);
}
const retained = CAUSES.filter((cause) => facts.includes(cause)).length;

/* ── 输出 ── */
console.log(`hot-list tokens: ${tokens} (fixture=2000-edges, tier=L${tier ?? "?"})`);
console.log(`failure-retention: ${retained} / ${EXPECTED_RETENTION}`);

if (retained < EXPECTED_RETENTION) {
  fail(1, `失败保留 ${retained}/${EXPECTED_RETENTION} —— 有失败原因被省略，违反「丢边不丢因」`);
}

let drift = 0;
if (tokens !== EXPECTED_TOKENS) {
  console.error(`[DRIFT] hot-list tokens 期望 ${EXPECTED_TOKENS}，实测 ${tokens}（差异 ${tokens - EXPECTED_TOKENS}）`);
  drift += 1;
}
if (tier !== null && tier !== EXPECTED_TIER) {
  console.error(`[DRIFT] 降级档期望 L${EXPECTED_TIER}，实测 L${tier}`);
  drift += 1;
}
if (omitted !== 0) {
  // ★ 2026-11-01：L4/L5 的省略是**设计** —— 只列最近 N 条 + 一行汇总（`… N earlier dead ends omitted …`，
  //   指向 graph.json / nodes/<id>.md），所以「省略」本身不是问题；真正要防的是**静默省略**，
  //   那由 `ledger-boundary` 的 J/K 与 `handoff-check` 的 ⑧ 守住。
  //   旧文案「降级不应丢边」在每次正常降级时都会叫（1191 条边时必响）—— 假警告会让门禁失去意义。
  console.log(
    `[INFO] L${tier ?? "?"} 省略 ${omitted} 条边（设计如此：清单里有汇总行指向 graph.json；静默省略由 ledger-boundary J/K 守住）`,
  );
}

if (drift > 0) {
  console.error("[DRIFT] 数字与基线不一致：确认是有意改动后更新脚本里的 EXPECTED_* 与 README，再提交。");
  process.exit(2);
}
