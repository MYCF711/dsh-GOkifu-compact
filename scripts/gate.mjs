/**
 * gate.mjs —— **一条命令跑完所有门禁**（C272 / C273）
 *
 * 为什么要有它：合并/交付前要跑的东西散在六个脚本里（测试、越权审计、文档索引、CHANGELOG 索引、
 * 交接检查、打包可复现），每一步的命令和判据都在不同文件里。人手跑必然漏——
 * 本会话就漏过一次「文档里的测试数没跟着更新」。
 *
 * 两类门：
 *   · **判分门**（judged）—— 失败即门禁红，退出码 1；
 *   · **参考门**（advisory）—— 只报告不判分。用于"卡在需要主人授权"的那些（打 tag / 发版）：
 *     它们不能让门禁永远红，但必须在同一条输出里出现，否则没人看见。
 *
 * 用法：
 *   node scripts/gate.mjs              # 全跑
 *   node scripts/gate.mjs --no-pack    # 跳过 npm pack（慢，且需要磁盘）
 *
 * 退出码：判分门全部通过 0；任一判分门失败 1。
 */
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import * as testCounts from "./test-counts.mjs";

const HERE = nodePath.dirname(fileURLToPath(import.meta.url));
const ROOT = nodePath.resolve(HERE, "..");

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/**
 * 门禁清单（顺序 = 从便宜到贵；失败时先看到便宜的那几条，反馈更快）。
 * `expect` = 通过时该步的输出特征（正则），也可以是 `(out) => ({ ok, note })`。
 * 光有退出码 0 不算过 —— 否则"命令没报错但什么都没检查"会被当成绿。
 */
export const GATES = Object.freeze([
  { id: "privacy", name: "新增改动无敏感信息（--changed）", script: "privacy-audit.mjs", args: ["--changed"], expect: /✅ privacy-audit changed: pass/ },
  { id: "boundary", name: "越权审计 0 条", script: "boundary-audit.mjs", expect: /越界线索 0 条/ },
  {
    id: "k2-hash",
    name: "AX-03 双哈希口径（prereg / fixtures / sidecar）",
    script: "k2-hash-check.mjs",
    // ★ GH1（2026-11-08）：**门禁模式**，不是兼容模式 —— 三种「没东西可查」都不许变成绿：
    //   · `--require-source`：源码 QUESTIONS/buildPrereg 加载失败 ⇒ C07/C10 红（H3-O2），不许 skip 冒充通过；
    //   · `--require-manifest`：sidecar 缺失 ⇒ M00 红（G2-F2）—— v1 冻结产物按设计没有 sidecar，
    //     这正是要它红的那种情况；sidecar 存在时 M01–M13 逐项校验声明的双哈希口径；
    //   · 冻结产物本身缺失（`tmp/` 是 git 忽略的私有产物，干净 checkout 上必然没有）⇒ 脚本以
    //     `✗ 文件不存在：…` + 退出码 2 结束，**判据不命中 ⇒ 门禁红**，并在失败块里贴出缺哪个文件。
    //   判据取汇总行 `== PASS（N checks: P pass, F fail, S skip）==`：verdict 必须是 PASS，
    //   且 fail 与 skip 都必须是 0 —— 只认退出码 0 的话，「全 skip 但没报错」会被当成绿。
    args: ["--require-source", "--require-manifest"],
    expect: (out) => {
      const m = /== (PASS|FAIL)（(\d+) checks: (\d+) pass, (\d+) fail, (\d+) skip）==/.exec(String(out ?? ""));
      if (m === null) return { ok: false, note: "输出里没有汇总行（产物缺失 / 判据消失？）" };
      const [, verdict, total, pass, fail, skip] = m;
      const ok = verdict === "PASS" && Number(fail) === 0 && Number(skip) === 0 && Number(pass) === Number(total) && Number(total) > 0;
      return {
        ok,
        note: ok === true ? `${total} checks 全 pass（源码 + sidecar 口径都在）` : `${verdict}：${pass}/${total} pass, ${fail} fail, ${skip} skip`,
      };
    },
  },
  { id: "docs-index", name: "文档都登记在索引里", script: "docs-index-check.mjs", expect: /未索引文档 0 个/ },
  { id: "changelog-index", name: "CHANGELOG 索引与正文一致", script: "changelog-index.mjs", args: ["--check"], expect: /一致|索引/ },
  {
    id: "handoff",
    name: "交接文档无新的 FAIL",
    script: "handoff-check.mjs",
    ignoreExit: true,
    // ★ C279：legacy foldMark 已由 repair-foldmarks 修掉（FAIL 1 → 0）⇒ 现在要求**必须 0**，
    //   以后再出现 FAIL 就是真回归，不再是"已知遗留"。
    expect: (out) => {
      const m = out.match(/FAIL\s+(\d+)/);
      if (m === null) return { ok: false, note: "输出里没有 FAIL 计数（判据消失？）" };
      const n = Number(m[1]);
      return { ok: n === 0, note: n === 0 ? "0 条（legacy 已修）" : `FAIL=${n}（真回归）` };
    },
  },
  // 从仓库根跑：部分测试按 CWD 解析路径（在 test/ 下跑会 ENOENT）
  { id: "test", name: "全量测试全绿", script: "test/run.mjs", expect: /0 failed/ },
  { id: "pack", name: "打包内容可从任意 commit 复现", script: "pack-check.mjs", expect: /打包内容全部有出处/, optional: true },
  {
    id: "release-notes",
    name: "发布说明漂移（本版漏了哪些改动）—— 仅供参考",
    script: "release-notes-drift.mjs",
    // ★ C355：发布说明是**用户唯一会读的版本级文档**，而它已经落后过两次（C327 / C337）。
    //   这条以前靠"我想起来"才发现 —— 现在每次门禁都顺带看一眼。
    //   不做判分门：漏一条说明不该挡住交付，但必须**出现在同一份输出里**。
    advisory: true,
    ignoreExit: true,
    expect: /没有遗漏|漏了 \d+ 条/,
  },
  {
    id: "maintenance",
    name: "维护性（版本 / tag / 发版）—— 仅供参考，不算门禁",
    script: "check-maintenance.mjs",
    // ★ C273：这条卡在**需要主人授权**（打 tag / npm publish）上，不能当门禁红；
    //   但必须在同一条命令的输出里出现，否则"没发版"永远没人看见。
    advisory: true,
    ignoreExit: true,
    expect: /通过 \d+/,
  },
  {
    id: "field-reads",
    name: "自有结构字段审计（读了但没人写）—— 仅供参考",
    script: "audit-field-reads.mjs",
    // ★ C281：C280 那种「读了不存在的字段却永远报正常」的错，靠人眼发现不了 —— 每次门禁顺带扫一遍。
    //   不做判分门：它扫的是"疑似"，需要人看一眼再决定，红了不该挡住交付。
    advisory: true,
    ignoreExit: true,
    expect: /字段审计/,
  },
  {
    id: "duplicates",
    name: "重复函数体扫描（同一段代码写了两遍）—— 仅供参考",
    script: "audit-duplicates.mjs",
    // ★ C303：一个函数改了、另一份没改，是最安静的一类 bug。
    //   只列出候选，不判分（有些重复是合理的，要人看一眼）。
    advisory: true,
    ignoreExit: true,
    expect: /重复函数体扫描/,
  },
  {
    id: "restart",
    name: "重启后核对（运行实例 vs 磁盘代码）—— 仅供参考",
    script: "post-restart-check.mjs",
    // ★ C274：这条回答的是"我改的东西到底跑起来了没有"——**每次门禁都该顺带看一眼**。
    //   它天然会红（代码新、进程旧），所以只能当参考门；红的时候正是该重启的时候。
    advisory: true,
    ignoreExit: true,
    expect: /重启后核对/,
  },
]);

function scriptPathOf(gate) {
  return gate.script.startsWith("test/")
    ? nodePath.join(ROOT, "test", "run.mjs")
    : nodePath.join(ROOT, "scripts", gate.script);
}

/** ★ C485：全量测试跑完，把实测通过数回写基线 —— 让「文档里的数字 vs 现实」有闭环。 */
function recordPassedFromOutput(out) {
  const text = String(out ?? "");
  const passed = /(\d+)\s+passed/.exec(text);
  if (passed === null) return null;
  const skipped = /(\d+)\s+skipped/.exec(text);
  const failed = /(\d+)\s+failed/.exec(text);
  try {
    return testCounts.recordPassedCount(Number(passed[1]), {
      skipped: skipped === null ? undefined : Number(skipped[1]),
      failed: failed === null ? undefined : Number(failed[1]),
    }).passed;
  } catch {
    return null;
  }
}

function runOne(gate) {
  const started = Date.now();
  const res = spawnSync(process.execPath, [scriptPathOf(gate), ...(gate.args ?? [])], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const ms = Date.now() - started;
  const out = `${String(res.stdout ?? "")}\n${String(res.stderr ?? "")}`;
  const verdict = typeof gate.expect === "function" ? gate.expect(out) : { ok: gate.expect.test(out), note: undefined };
  const ok = verdict.ok === true && (res.status === 0 || gate.ignoreExit === true);
  return { ...gate, ok, note: verdict.note, ms, status: res.status, out };
}

/** 参考门的结论行：把"通过 N · 警告 M · 失败 K"和第一条 ✗ 摘出来。 */
function advisorySummary(out) {
  const plain = out.replace(ANSI, "");
  const stat = (plain.match(/通过\s+\d+\s*·\s*警告\s+\d+\s*·\s*失败\s+\d+/) ?? [])[0];
  // 有的参考门（如 post-restart-check）没有统计行，只有逐条 ✓/!/✗ —— 那就摘前两条问题行
  const badLines = plain
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("✗") || line.startsWith("!"));
  if (stat === undefined) {
    if (badLines.length === 0) return null;
    return badLines.slice(0, 2).join(" · ") + (badLines.length > 2 ? ` · …另 ${badLines.length - 2} 条` : "");
  }
  const bad = badLines[0];
  return bad === undefined ? stat.trim() : `${stat.trim()} · ${bad}`;
}

/**
 * ★ 文档计数漂移专项（2026-11-05）：文档里那些**手写的计数**（全量 `passed` / `C1–C<n>` /
 * `xxx 条条目` / `xxx 个编号`）交给 `sync-doc-numbers.mjs` 一处维护，这里挂**参考位**：
 * 只报告、不判分。
 *
 * 为什么不在 `GATES` 里：判分门/参考门的清单被 `test/gate.test.mjs` 逐项钉死（多一项就红），
 * 而这条只要求「每次门禁都出现在同一份输出里」—— 走汇总区就够了，不必动清单。
 * 红的时候该跑什么直接写在输出里，下一个改 CHANGELOG 的人不用猜。
 */
function docNumbersAdvisory() {
  const res = spawnSync(process.execPath, [nodePath.join(HERE, "sync-doc-numbers.mjs"), "--check"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const out = `${String(res.stdout ?? "")}${String(res.stderr ?? "")}`.replace(ANSI, "");
  const bad = out
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("✗") || line.startsWith("!"));
  const tail = (out.match(/[❌✅][^\n]*/) ?? [])[0] ?? "跑不了 sync-doc-numbers.mjs";
  return { ok: res.status === 0, tail: tail.trim(), bad: bad.slice(0, 3), more: Math.max(0, bad.length - 3) };
}

export function main(argv = process.argv.slice(2)) {
  const skipPack = argv.includes("--no-pack");
  const gates = GATES.filter((g) => !(skipPack && g.optional));

  const results = [];
  for (const gate of gates) {
    const r = runOne(gate);
    // ★ C485：全量测试跑完，把实测通过数回写基线（文档里的数字才有闭环可对）
    if (gate.id === "test" && r.ok === true) {
      const n = recordPassedFromOutput(r.out);
      if (n !== null) r.passedRecorded = n;
    }
    results.push(r);
    const mark = r.advisory === true ? "—" : r.ok ? "✓" : "✗";
    process.stdout.write(`  ${mark} ${r.name}（${(r.ms / 1000).toFixed(1)}s）${r.advisory !== true && r.note ? ` — ${r.note}` : ""}\n`);
    if (r.advisory === true) {
      const summary = advisorySummary(r.out);
      if (summary !== null) process.stdout.write(`     ↳ ${summary}\n`);
      continue;
    }
    if (!r.ok) {
      // 失败时把子进程的输出尾部贴出来 —— 否则"为什么红"还要再跑一遍才知道
      const tail = r.out.replace(ANSI, "").trim().split("\n").slice(-12).join("\n");
      process.stdout.write(`     ↳ exit=${r.status}\n${tail.replace(/^/gm, "     ")}\n`);
    }
  }

  // ★ T43（2026-11-05）：**源码里的字面 NUL（0x00）**。它会让 git 把整个文件判 binary ——
  //   `git diff --stat` 报 `Bin 16735 -> 21499 bytes`（0 insertions / 0 deletions）、`git diff` 输出为空、
  //   grep 判 binary。keeper.mjs 就因为这个字节，一晚上改了什么都看不见（得加 `-a`）。
  //
  //   为什么放在这里、不进 `GATES`：`test/gate.test.mjs` 把那张清单**逐项钉死**（多一项就红），
  //   而这条只要求"出现在同一份输出里 + 有 NUL 就判红"。所以子进程结果**塞进 results** ——
  //   它照样是判分门（进 failed ⇒ 退出码 1、进 `门禁 n/n` 计数），但不动那张被钉住的清单。
  //   已知遗留（docs/派单表.md 那处当轮不可写）在 nul-byte-audit.mjs 的白名单里，处数上限只许缩小。
  {
    const startedAt = Date.now();
    const res = spawnSync(process.execPath, [nodePath.join(HERE, "nul-byte-audit.mjs"), "--check", "--quiet"], {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    const out = `${String(res.stdout ?? "")}${String(res.stderr ?? "")}`.replace(ANSI, "");
    const headline = (out.match(/^(✅|❌|⚠)[^\n]*/gm) ?? []).slice(0, 2).map((line) => line.trim());
    const ok = res.status === 0;
    const ms = Date.now() - startedAt;
    results.push({ id: "nul-byte", name: "源码无字面 NUL", ok, ms, status: res.status, out: headline.join("\n") });
    process.stdout.write(`  ${ok ? "✓" : "✗"} 源码无字面 NUL（${(ms / 1000).toFixed(1)}s）\n`);
    for (const line of headline) process.stdout.write(`     ↳ ${line}\n`);
  }

  // ★ 文档计数漂移专项：跑完所有门再看一眼「文档里的数字 vs 权威源」（参考位，永不影响退出码）
  const docNumbers = docNumbersAdvisory();
  process.stdout.write("  — 文档数字（passed / CHANGELOG 条目）—— 仅供参考\n");
  if (docNumbers.ok) {
    process.stdout.write(`     ↳ ${docNumbers.tail}\n`);
  } else {
    // tail 里已经写了「跑 --write」，别再重复一遍（否则一行里出现两次同一句话）
    const hint = docNumbers.tail.includes("--write") ? "" : "｜跑 node scripts/sync-doc-numbers.mjs --write 一次改完";
    process.stdout.write(`     ↳ ${docNumbers.tail}${hint}\n`);
    for (const line of docNumbers.bad) process.stdout.write(`       ${line}\n`);
    if (docNumbers.more > 0) process.stdout.write(`       …另 ${docNumbers.more} 条\n`);
  }

  const judged = results.filter((r) => r.advisory !== true);
  const failed = judged.filter((r) => r.ok !== true);
  const advisory = results.filter((r) => r.advisory === true);
  const total = results.reduce((sum, r) => sum + r.ms, 0);
  process.stdout.write(
    `\n${failed.length === 0 ? "✅" : "❌"} 门禁 ${judged.length - failed.length}/${judged.length} 通过，用时 ${(total / 1000).toFixed(1)}s` +
      (advisory.length > 0 ? `（另有 ${advisory.length} 条仅供参考）` : "") +
      (skipPack ? "（已跳过 pack）" : "") +
      "\n",
  );
  if (failed.length > 0) process.stdout.write(`失败：${failed.map((r) => r.id).join(" / ")}\n`);
  return failed.length === 0 ? 0 : 1;
}

const invokedDirectly = process.argv[1] !== undefined && nodePath.resolve(process.argv[1]) === nodePath.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) process.exitCode = main();
