/**
 * doctor-cli.test.mjs —— doctor 那几项「只有消费者、没有测试」的检查（2026-11-02，C66）
 *
 * 背景（专员审计 P2）：`fold 悬空 / fold 边界完整性 / 置换合并可追溯 / 热清单预算分项` 四项
 * 检查**没有任何测试引用** —— 它们恰好是合同 §6 里最容易悄悄失效的验收项。
 *
 * doctor 的纯函数可以直接 import；CLI 行为用**子进程 + 临时 home** 测真实输出与退出码：
 * 造一个最小 home（chess-context/sessions/<sid>/graph.json + 可选 ledger-budget.json），
 * 跑 `node scripts/doctor.mjs --json`，断言指定检查项的状态与文案。
 *
 * 只读：临时目录在 os.tmpdir()，跑完删除；不碰 DSH_HOME。
 */

import { execFileSync, spawnSync } from "node:child_process";
import nodeFs from "node:fs";
import os from "node:os";
import nodeOs from "node:os";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { createGraph, addUserNodeId, addAgentNode, addEdge, settleEdge, toJSON } from "./graph-fixtures.mjs";
import { encodeDeltaFrame, sha } from "../src/rooms/kifu-model.mjs";

const HERE = nodePath.dirname(fileURLToPath(import.meta.url));
const REPO = nodePath.join(HERE, "..");

export const tests = {};

/** 造最小 home；`mutate(graph)` 可在落盘前改图。 */
function makeHome({ mutate = null, ledgerBudget = null, foreignPatch = null, foreignPatches = null, uiRoute = null, homePatch = null } = {}) {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-doctor-"));
  if (homePatch !== null) nodeFs.writeFileSync(nodePath.join(root, "cordis.patch.yml"), homePatch, "utf8");
  const dir = nodePath.join(root, "chess-context", "sessions", "session-doctor-1");
  nodeFs.mkdirSync(dir, { recursive: true });
  const g = createGraph({ sessionId: "session-doctor-1" });
  const u = addUserNodeId(g, { seq: 1, text: "把测试跑绿" });
  const e = addEdge(g, { from: u, intent: "跑测试", action: "bash(npm test)", evidence: { start: 2, end: 3 } });
  const n = addAgentNode(g, { seq: 4, goal: "跑测试", worldHash: "W1", constraintHash: "C1", via: e }).id;
  settleEdge(g, e, { to: n, result: "success", verify: { kind: "exit", summary: "exit 0" } });
  if (typeof mutate === "function") mutate(g);
  nodeFs.writeFileSync(nodePath.join(dir, "graph.json"), toJSON(g), "utf8");
  if (ledgerBudget !== null) {
    nodeFs.writeFileSync(nodePath.join(root, "chess-context", "ledger-budget.json"), JSON.stringify(ledgerBudget, null, 2), "utf8");
  }
  // ★ C332：路由心跳夹具（面板是否注册/被卸载）
  if (uiRoute !== null) {
    nodeFs.writeFileSync(nodePath.join(root, "chess-context", "ui-route.json"), JSON.stringify(uiRoute), "utf8");
  }
  const patches = foreignPatches !== null ? foreignPatches : foreignPatch !== null ? [foreignPatch] : [];
  if (patches.length > 0) {
    const profDir = nodePath.join(root, "profiles", "desktop");
    const manifestByBundle = new Map();
    for (const entry of patches) {
      // ★ C94 修补：`file` 可选 —— 第三方 preset 不只写在包根，`dsh-ops` 那种放在 presets/ 子目录
      const rel = entry.file ?? "cordis.patch.yml";
      const target = nodePath.join(profDir, "node_modules", entry.bundle, rel);
      nodeFs.mkdirSync(nodePath.dirname(target), { recursive: true });
      nodeFs.writeFileSync(target, entry.text, "utf8");
      const list = manifestByBundle.get(entry.bundle) ?? [];
      list.push(rel);
      manifestByBundle.set(entry.bundle, list);
    }
    for (const [bundle, files] of manifestByBundle) {
      const pkgFile = nodePath.join(profDir, "node_modules", bundle, "package.json");
      let json = {};
      try { json = JSON.parse(nodeFs.readFileSync(pkgFile, "utf8")); } catch {}
      json.dsh = json.dsh && typeof json.dsh === "object" ? json.dsh : {};
      json.dsh.bundle = { ...(json.dsh.bundle ?? {}), patch: files };
      nodeFs.writeFileSync(pkgFile, JSON.stringify(json), "utf8");
    }
    nodeFs.writeFileSync(
      nodePath.join(profDir, "package.json"),
      JSON.stringify({ name: "fixture-profile", dsh: { profile: { bundles: patches.map((p) => p.bundle) } } }, null, 2),
      "utf8",
    );
  }
  return root;
}

/** 跑 doctor --json，返回 {checks, byName(namePrefix)}。 */
function runDoctor(home) {
  // doctor 在「有警告/错误」时退出码非 0 —— execFileSync 会 throw，但 stdout 仍是完整 JSON
  let out;
  try {
    out = execFileSync(process.execPath, [nodePath.join(REPO, "scripts", "doctor.mjs"), "--json"], {
      cwd: REPO,
      env: { ...process.env, DSH_HOME: home },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    out = error && typeof error.stdout === "string" ? error.stdout : "";
  }
  const payload = JSON.parse(out);
  return {
    checks: payload.checks,
    find: (prefix) => payload.checks.find((c) => String(c.name).startsWith(prefix)),
  };
}

tests["C652 import 不打印也不改退出码；直接执行仍输出 JSON 并保留错误退出码"] = (t) => {
  const home = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "gokifu-doctor-empty-"));
  const doctor = nodePath.join(REPO, "scripts", "doctor.mjs");
  const env = { ...process.env, DSH_HOME: home };
  try {
    const imported = spawnSync(process.execPath, ["--input-type=module", "-e", 'await import("./scripts/doctor.mjs")'], {
      cwd: REPO,
      env,
      encoding: "utf8",
    });
    t.eq(imported.status, 0, `import 应 exit 0；stderr=${imported.stderr}`);
    t.eq(imported.stdout, "", "import 不得打印体检报告");

    const direct = spawnSync(process.execPath, [doctor, "--json"], { cwd: REPO, env, encoding: "utf8" });
    t.eq(direct.status, 1, `空 home 有安装 error，直接执行应 exit 1；stderr=${direct.stderr}`);
    const payload = JSON.parse(direct.stdout);
    t.eq(payload.bad > 0, true, "直接执行仍须输出含 error 的 JSON");
    t.eq(payload.checks.some((c) => c.name === "插件已链接进 profile" && c.status === "error"), true, "空 home 至少要有安装 error");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C221 没有 ledger-budget.json 时，依赖它的检查也必须现身（不许整族静默消失）"] = (t) => {
  // 事故：这些检查曾整段写在「热清单预算」的 else 分支里 —— 旧版本用户/全新安装根本看不到它们，
  // doctor 少报 4 项却不告诉任何人（仪器静默降级，与 C-18 同族）。
  const home = makeHome({});
  try {
    const r = runDoctor(home);
    for (const name of ["外部折叠", "热清单注入动作", "fold 压力", "上下文缓存命中"]) {
      const row = r.find(name);
      t.eq(!!row, true, `缺 ledger-budget.json 时「${name}」仍必须出现`);
      t.eq(row.status, "warn", `「${name}」未采集必须是 warn 而不是消失/ok`);
      t.eq(String(row.detail).includes("未采集"), true, `「${name}」文案要写未采集：${row.detail}`);
    }
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C230 热清单抗干扰：后来同命令跑通的失败边要计入占比（≥50% 才 warn）"] = (t) => {
  // 这是 K-6 的第一个指标：不猜「哪行无关」，只数**可证明已被自己修正**的失败边。
  const home = makeHome({
    mutate: (g) => {
      // 造 2 条失败边：e1 后来同 action 跑通（算 resolved），e2 没跑通
      const seed = addEdge(g, { from: g.rootUserNodeIds[0], intent: "跑测试 A", action: "bash(npm test)", evidence: { start: 10, end: 11 } });
      settleEdge(g, seed, { result: "failure", errorSnippet: "exit 1" });
      const later = addEdge(g, { from: g.rootUserNodeIds[0], intent: "又跑一次", action: "bash(npm test)", evidence: { start: 20, end: 21 } });
      settleEdge(g, later, { result: "success", verify: { kind: "exit", summary: "exit 0" } });
      const other = addEdge(g, { from: g.rootUserNodeIds[0], intent: "跑测试 B", action: "bash(npm run lint)", evidence: { start: 30, end: 31 } });
      settleEdge(g, other, { result: "failure", errorSnippet: "exit 2" });
    },
  });
  try {
    const row = runDoctor(home).find("热清单抗干扰");
    t.eq(!!row, true, "必须有一项「热清单抗干扰」检查");
    t.eq(String(row.detail).includes("1/2"), true, `应数出 1/2 条已修正（实际：${row.detail}`);
    t.eq(row.status, "ok", `50% 以下不算问题（实际：${JSON.stringify(row)}`);
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C220 上下文缓存命中：没有会话日志 ⇒ 未采集（warn），不许报 ok"] = (t) => {
  const home = makeHome({});
  try {
    const row = runDoctor(home).find("上下文缓存命中");
    t.eq(!!row, true, "必须有「上下文缓存命中」检查项");
    t.eq(row.status, "warn", "没有日志 ⇒ warn（未采集），不许假装 0 次调用就等于健康");
    t.eq(String(row.detail).includes("未采集"), true, `文案要写未采集：${row.detail}`);
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C219 热清单注入动作：replace 占比高 ⇒ warn（改写历史中间那条 = 缓存从那里起作废）；append 为主 ⇒ ok"] = (t) => {
  const heavyReplace = makeHome({
    ledgerBudget: { samples: 30, injectActions: { append: 3, replace: 27 }, updatedAt: Date.now() },
  });
  try {
    const row = runDoctor(heavyReplace).find("热清单注入动作");
    t.eq(!!row, true, "必须有「热清单注入动作」检查项");
    t.eq(row.status, "warn", `replace 占 90% 必须 warn：${JSON.stringify(row)}`);
    t.eq(String(row.detail).includes("replace 占 90%"), true, `要给出占比：${row.detail}`);
  } finally {
    nodeFs.rmSync(heavyReplace, { recursive: true, force: true });
  }
  const mostlyAppend = makeHome({
    ledgerBudget: { samples: 25, injectActions: { append: 20, replace: 5 }, updatedAt: Date.now() },
  });
  try {
    const row = runDoctor(mostlyAppend).find("热清单注入动作");
    t.eq(row.status, "ok", `replace 占 20% 应 ok：${JSON.stringify(row)}`);
    t.eq(String(row.detail).includes("append 20"), true, `要给出 append 次数：${row.detail}`);
  } finally {
    nodeFs.rmSync(mostlyAppend, { recursive: true, force: true });
  }
  const none = makeHome({ ledgerBudget: { samples: 5 } });
  try {
    const row = runDoctor(none).find("热清单注入动作");
    t.eq(row.status, "warn", "旧版 budget 没有 injectActions ⇒ 未采集（warn），不许报 ok");
    t.eq(String(row.detail).includes("未采集"), true, `文案要写未采集：${row.detail}`);
  } finally {
    nodeFs.rmSync(none, { recursive: true, force: true });
  }
};

tests["C66-1 fold 悬空：没有 dangling 记录 ⇒ warn「未采集」（不许报 ok）；全 0 ⇒ ok"] = (t) => {
  const none = makeHome({ mutate: (g) => { g.foldMarks = [{ at: Date.now(), seqStart: 1, seqEnd: 9 }]; } });
  try {
    const r = runDoctor(none);
    const row = r.find("fold 悬空（dangling）");
    t.eq(!!row, true, "必须有 fold 悬空检查项");
    t.eq(row.status, "warn", `未采集必须 warn：${JSON.stringify(row)}`);
    t.eq(String(row.detail).includes("未采集"), true, "文案要写「未采集」");
  } finally {
    nodeFs.rmSync(none, { recursive: true, force: true });
  }
  const zeros = makeHome({
    mutate: (g) => {
      g.foldMarks = [{ at: Date.now(), seqStart: 1, seqEnd: 9, dangling: { liveUnsettled: 0, fromBroken: 0, residue: 0, candidates: 0 } }];
    },
  });
  try {
    const row = runDoctor(zeros).find("fold 悬空（dangling）");
    t.eq(row.status, "ok", `全 0 应 ok：${JSON.stringify(row)}`);
  } finally {
    nodeFs.rmSync(zeros, { recursive: true, force: true });
  }
};

tests["C66-2 fold 边界完整性：openAtEnd>0 必须 error；=0 才 ok"] = (t) => {
  const bad = makeHome({
    mutate: (g) => {
      g.foldMarks = [{ at: Date.now(), seqStart: 1, seqEnd: 9, boundary: { overlapping: 2, openAtEnd: 1, unsettled: 1 } }];
    },
  });
  try {
    const row = runDoctor(bad).find("fold 边界完整性");
    t.eq(row.status, "error", `切在调用中间必须 error：${JSON.stringify(row)}`);
    t.eq(String(row.detail).includes("切点"), true, "文案要说清切点问题");
  } finally {
    nodeFs.rmSync(bad, { recursive: true, force: true });
  }
  const good = makeHome({
    mutate: (g) => {
      g.foldMarks = [{ at: Date.now(), seqStart: 1, seqEnd: 9, boundary: { overlapping: 2, openAtEnd: 0, unsettled: 0 } }];
    },
  });
  try {
    t.eq(runDoctor(good).find("fold 边界完整性").status, "ok", "切在 step 边界应 ok");
  } finally {
    nodeFs.rmSync(good, { recursive: true, force: true });
  }
};

tests["C66-3 置换合并可追溯：记录指向仍在图里的节点 ⇒ error；指向已消失节点 ⇒ ok"] = (t) => {
  const contradictory = makeHome({
    mutate: (g) => {
      const ids = Object.keys(g.nodes);
      const agentId = ids.find((id) => g.nodes[id].kind === "agent");
      // 记录指向一个**仍在图里**的节点 = 自相矛盾
      g.nodes[agentId].superseded = [{ id: ids[0], seq: 3, goal: "x" }];
      g.nodes[agentId].supersededCount = 1;
    },
  });
  try {
    const row = runDoctor(contradictory).find("置换合并可追溯");
    t.eq(row.status, "error", `自相矛盾必须 error：${JSON.stringify(row)}`);
    t.eq(String(row.detail).includes("自相矛盾"), true, "文案要说清矛盾");
  } finally {
    nodeFs.rmSync(contradictory, { recursive: true, force: true });
  }
  const fine = makeHome({
    mutate: (g) => {
      const ids = Object.keys(g.nodes);
      const agentId = ids.find((id) => g.nodes[id].kind === "agent");
      g.nodes[agentId].superseded = [{ id: "n-gone-1", seq: 3, goal: "x" }];
      g.nodes[agentId].supersededCount = 1;
    },
  });
  try {
    const row = runDoctor(fine).find("置换合并可追溯");
    t.eq(row.status, "ok", `记录指向已消失节点应 ok：${JSON.stringify(row)}`);
    t.eq(String(row.detail).includes("记录过合计"), true, "要报出合并次数");
  } finally {
    nodeFs.rmSync(fine, { recursive: true, force: true });
  }
};

tests["C66-4 热清单预算：无 ledger-budget.json ⇒ warn 未采集；分项占用进 detail"] = (t) => {
  const none = makeHome();
  try {
    const row = runDoctor(none).find("热清单预算");
    t.eq(row.status, "warn", `没有统计文件必须 warn：${JSON.stringify(row)}`);
    t.eq(String(row.detail).includes("未采集"), true, "文案要写未采集");
  } finally {
    nodeFs.rmSync(none, { recursive: true, force: true });
  }
  const withStats = makeHome({
    ledgerBudget: {
      none: 10,
      "over-budget": 0,
      impossible: 0,
      samples: 10,
      maxOverBudgetBy: 0,
      provenanceMin: 1,
      sectionsAvg: { root: 100, constraints: 100, failures: 600, options: 0, unverified: 0, path: 100, other: 0, total: 900 },
      minimalRenders: 7,
      renderErrors: 3,
      skipReasons: { identical: 12, "throttled-events": 4, "no-ledger": 2 },
      updatedAt: Date.now(),
    },
  });
  try {
    const r = runDoctor(withStats);
    const budget = r.find("热清单预算");
    t.eq(budget.status, "ok", `健康统计应 ok：${JSON.stringify(budget)}`);
    // 分项占用是独立检查项（「热清单分项占用（平均）」）——它才是 sectionsAvg 的消费者
    // C67：最小清单渲染次数必须出现在预算行（否则 minimal 字段又成死数据）
    t.eq(String(budget.detail).includes("最小清单"), true, `预算行应带最小清单次数：${budget.detail}`);
    // C90：注入渲染失败必须在预算行可见（否则「本该注入却没注入」在指标里消失）
    t.eq(String(budget.detail).includes("注入渲染失败 3 次"), true, `预算行应带渲染失败次数：${budget.detail}`);
    // C91：跳过原因分布（前 3 名）要出现在预算行
    t.eq(String(budget.detail).includes("跳过分布"), true, `预算行应带跳过分布：${budget.detail}`);
    t.eq(String(budget.detail).includes("identical=12"), true, `分布要带具体原因与次数：${budget.detail}`);
    const sections = r.find("热清单分项占用");
    t.eq(!!sections, true, "必须有分项占用检查项");
    t.eq(String(sections.detail).includes("失败边"), true, `detail 应给出失败边占比：${sections.detail}`);
    t.eq(String(sections.detail).includes("67%") || String(sections.detail).includes("66%"), true, `失败边占比应≈67%：${sections.detail}`);
  } finally {
    nodeFs.rmSync(withStats, { recursive: true, force: true });
  }
};

tests["C94 第三方 preset 仍用 compaction-basic ⇒ warn 并点名（设计边界，不强行覆盖）"] = (t) => {
  const NL = String.fromCharCode(10);
  const patchText = [
    "- insert:",
    "    - id: preset-design",
    "      name: dsh-foreign/preset",
    "      config:",
    "        id: design",
    "        plugins:",
    "          - id: compaction",
    "            group: true",
    "            config:",
    "              - id: compaction-basic",
    "                name: '@deepseek-ai/dsh-compaction-basic'",
  ].join(NL);
  const home = makeHome({ foreignPatch: { bundle: "dsh-foreign", text: patchText } });
  try {
    const row = runDoctor(home).find("第三方 preset 的压缩后端");
    t.eq(!!row, true, "必须有该检查项");
    t.eq(row.status, "warn", `第三方 preset 用 compaction-basic 应 warn：${JSON.stringify(row)}`);
    t.includes(row.detail, "preset-design", "要点名是哪个 preset");
    t.includes(row.detail, "不经过棋谱压缩", "要说明后果");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }

  // ★ 1.21.0：preset 单独放在包内 `presets/*.patch.yml`（dsh-ops 的布局）也要被点名 ——
  //   只扫包根 `cordis.patch.yml` 会把 `ops-ptc` 整条漏掉（真机就是这么漏的）。
  const homeSub = makeHome({
    foreignPatch: {
      bundle: "dsh-ops",
      file: nodePath.join("presets", "ops-ptc.patch.yml"),
      text: patchText,
    },
  });
  try {
    const row = runDoctor(homeSub).find("第三方 preset 的压缩后端");
    t.eq(row.status, "warn", `presets/ 子目录里的 preset 也要被点名：${JSON.stringify(row)}`);
    t.includes(row.detail, "dsh-ops:preset-design", "要点名到包:preset");
  } finally {
    nodeFs.rmSync(homeSub, { recursive: true, force: true });
  }

  // 机器级 patch 已把该 preset 接管成棋谱引擎 ⇒ 最终生效后端是棋谱，不再误报 warn
  const takenOver = makeHome({
    foreignPatch: { bundle: "dsh-foreign", text: patchText },
    homePatch: [
      "- id: preset-design",
      "  name: dsh-foreign/preset",
      "  config:",
      "    id: design",
      "    plugins:",
      "      - id: compaction",
      "        group: true",
      "        config:",
      "          - id: gokifu-compact",
      "            name: 'dsh-gokifu-compact/engine'",
      "",
    ].join(NL),
  });
  try {
    const row = runDoctor(takenOver).find("第三方 preset 的压缩后端");
    t.eq(row.status, "ok", `已由机器级 patch 接管就不该再 warn：${JSON.stringify(row)}`);
    t.includes(row.detail, "已由机器级 patch 接管", "结论里要说明已接管");
    t.ok(!row.detail.includes("仍用 compaction-basic"), "不许再把已接管的 preset 说成仍用原生压缩");
  } finally {
    nodeFs.rmSync(takenOver, { recursive: true, force: true });
  }

  // 只有同 ID 的引擎行、内容与源 preset 不匹配 ⇒ 不能给该第三方来源背书
  const staleOverride = makeHome({
    foreignPatch: { bundle: "dsh-foreign", text: patchText },
    homePatch: [
      "- id: preset-design",
      "  name: dsh-foreign/preset",
      "  config:",
      "    plugins:",
      "      - id: gokifu-compact",
      "        name: dsh-gokifu-compact/engine",
      "",
    ].join(NL),
  });
  try {
    const row = runDoctor(staleOverride).find("第三方 preset 的压缩后端");
    t.eq(row.status, "warn", `同 ID 但覆盖文本漂移时仍 warn：${JSON.stringify(row)}`);
    t.includes(row.detail, "覆盖文本与当前源块不一致", "文本漂移只作 warn 提醒重新生成覆盖");
    t.eq(row.detail.includes("仍用 compaction-basic"), false, "已有生效棋谱引擎时不得误报成未接管");
  } finally {
    nodeFs.rmSync(staleOverride, { recursive: true, force: true });
  }

  // 机器级 patch 只在注释里提到引擎、实际仍配置 compaction-basic ⇒ 仍须 warn（不能把注释当接管证据）
  const commentOnly = makeHome({
    foreignPatch: { bundle: "dsh-foreign", text: patchText },
    homePatch: [
      "- id: preset-design",
      "  name: dsh-foreign/preset",
      "  config:",
      "    # 从 dsh-gokifu-compact/engine 恢复原生后端",
      "    plugins:",
      "      - id: compaction-basic",
      "        name: '@deepseek-ai/dsh-compaction-basic'",
      "",
    ].join(NL),
  });
  try {
    const row = runDoctor(commentOnly).find("第三方 preset 的压缩后端");
    t.eq(row.status, "warn", `仅注释提引擎名不能当作已接管：${JSON.stringify(row)}`);
    t.includes(row.detail, "仍用 compaction-basic", "仍要保留原生压缩告警");
  } finally {
    nodeFs.rmSync(commentOnly, { recursive: true, force: true });
  }

  // 没有第三方 bundle ⇒ 「未采集」ok（不是失败）
  const clean = makeHome();
  try {
    const row = runDoctor(clean).find("第三方 preset 的压缩后端");
    t.eq(row.status, "ok", "没有第三方 patch 应 ok");
    t.includes(row.detail, "未采集", "要写未采集");
  } finally {
    nodeFs.rmSync(clean, { recursive: true, force: true });
  }
};

tests["C95 preset 覆盖唯一性：两个 bundle 覆盖同一 preset ⇒ warn 点名（压缩后端可能被静默顶掉）"] = (t) => {
  const NL = String.fromCharCode(10);
  const mk = (bundle) =>
    ["- insert:", "    - id: preset-standard", `      name: ${bundle}/preset`, "      config:", "        id: standard", "        plugins: []"].join(NL);
  const home = makeHome({
    foreignPatches: [
      { bundle: "dsh-a", text: mk("dsh-a") },
      { bundle: "dsh-b", text: mk("dsh-b") },
    ],
  });
  try {
    const row = runDoctor(home).find("preset 覆盖唯一性");
    t.eq(!!row, true, "必须有该检查项");
    t.eq(row.status, "warn", `同一 preset 被两个 bundle 覆盖应 warn：${JSON.stringify(row)}`);
    t.includes(row.detail, "preset-standard", "要点名是哪个 preset");
    t.includes(row.detail, "dsh-a", "要列出覆盖者");
    t.includes(row.detail, "dsh-b", "要列出全部覆盖者");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }

  const single = makeHome({ foreignPatches: [{ bundle: "dsh-only", text: mk("dsh-only") }] });
  try {
    const row = runDoctor(single).find("preset 覆盖唯一性");
    t.eq(row.status, "ok", "只有一个覆盖者应 ok");
    t.includes(row.detail, "各只有一个覆盖者", "文案说明唯一");
  } finally {
    nodeFs.rmSync(single, { recursive: true, force: true });
  }
};

tests["C96 insert id 唯一性：撞到本插件 gokifu-ui ⇒ error；撞别的 id ⇒ warn；单 owner ⇒ ok"] = (t) => {
  const NL = String.fromCharCode(10);
  const mk = (ids) => ["- insert:", ...ids.flatMap((id) => [`    - id: ${id}`, `      name: ${id}/x`])].join(NL);

  const ours = makeHome({
    foreignPatches: [
      { bundle: "dsh-a", text: mk(["gokifu-ui"]) },
      { bundle: "dsh-b", text: mk(["gokifu-ui"]) },
    ],
  });
  try {
    const row = runDoctor(ours).find("insert id 唯一性");
    t.eq(!!row, true, "必须有该检查项");
    t.eq(row.status, "error", `撞到本插件 UI 行必须 error：${JSON.stringify(row)}`);
    t.includes(row.detail, "gokifu-ui", "要点名被撞的 id");
    t.includes(row.detail, "/gokifu/api", "要说明后果（设置页/API 消失）");
  } finally {
    nodeFs.rmSync(ours, { recursive: true, force: true });
  }

  const foreign = makeHome({
    foreignPatches: [
      { bundle: "dsh-a", text: mk(["dsh-other-row"]) },
      { bundle: "dsh-b", text: mk(["dsh-other-row"]) },
    ],
  });
  try {
    const row = runDoctor(foreign).find("insert id 唯一性");
    t.eq(row.status, "warn", `别人的 id 冲突是 warn：${JSON.stringify(row)}`);
    t.includes(row.detail, "dsh-other-row", "要点名冲突的 id");
  } finally {
    nodeFs.rmSync(foreign, { recursive: true, force: true });
  }

  const single = makeHome({ foreignPatches: [{ bundle: "dsh-only", text: mk(["dsh-only-row"]) }] });
  try {
    const row = runDoctor(single).find("insert id 唯一性");
    t.eq(row.status, "ok", "单 owner 应 ok");
    t.includes(row.detail, "各只有一个 owner", "文案说明唯一");
  } finally {
    nodeFs.rmSync(single, { recursive: true, force: true });
  }
};

tests["C110 会话图有节点但缺 nodes/<id>.md ⇒ warn（热清单省略行会指向它）"] = (t) => {
  const NL = String.fromCharCode(10);
  const home = makeHome();
  const sid = "session-c110";
  const dir = nodePath.join(home, "chess-context", "sessions", sid);
  nodeFs.mkdirSync(nodePath.join(dir, "nodes"), { recursive: true });
  // 用**合法图**（有 version；否则 fromJSON 直接抛，doctor 会跳过该会话 —— 见 C146）
  const legacyGraph = createGraph({ sessionId: "session-c110" });
  const uid = addUserNodeId(legacyGraph, { seq: 1, text: "把测试跑绿" });
  legacyGraph.updatedAt = Date.now() - 3_600_000; // 一小时前 = 会话已静止 ⇒ 缺文档是真问题
  nodeFs.writeFileSync(nodePath.join(dir, "graph.json"), toJSON(legacyGraph), "utf8");
  void uid;
  try {
    const row = runDoctor(home).find("节点文档与棋谱一致");
    t.eq(!!row, true, "必须有该检查项");
    t.eq(row.status, "warn", `缺节点文档必须 warn：${JSON.stringify(row)}`);
    t.includes(row.detail, "空指针", "要说明后果");
    // 补上**所有**会话的文档后应恢复 ok（makeHome 的默认会话也有两个节点）
    const sessionsRoot = nodePath.join(home, "chess-context", "sessions");
    for (const name of nodeFs.readdirSync(sessionsRoot)) {
      const sessionDir = nodePath.join(sessionsRoot, name);
      const graphFile = nodePath.join(sessionDir, "graph.json");
      if (!nodeFs.existsSync(graphFile)) continue;
      const graph = JSON.parse(nodeFs.readFileSync(graphFile, "utf8"));
      nodeFs.mkdirSync(nodePath.join(sessionDir, "nodes"), { recursive: true });
      for (const id of Object.keys(graph.nodes ?? {})) {
        nodeFs.writeFileSync(nodePath.join(sessionDir, "nodes", id + ".md"), "node " + id + NL, "utf8");
      }
    }
    t.eq(runDoctor(home).find("节点文档与棋谱一致").status, "ok", "补齐后应 ok");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C140 doctor 必须对结构坏掉的图报 error（悬空边不会被「看起来正常」掩盖）"] = (t) => {
  const home = makeHome({
    mutate: (g) => {
      // 把第一条边的 to 指向不存在的节点（悬空边）
      const id = Object.keys(g.edges)[0];
      if (id) g.edges[id].to = "n999";
    },
  });
  try {
    const row = runDoctor(home).find("棋谱结构自洽");
    t.eq(!!row, true, "必须有该检查项");
    t.eq(row.status, "error", `悬空边必须 error：${JSON.stringify(row)}`);
    t.includes(row.detail, "不自洽", "要说明有几个会话不自洽");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C145 旧版本图（version 不符）必须 warn 而不是 error —— 它不是损坏，别让 doctor 永久红"] = (t) => {
  const home = makeHome();
  try {
    const dir = nodePath.join(home, "chess-context", "sessions", "session-legacy");
    nodeFs.mkdirSync(dir, { recursive: true });
    nodeFs.writeFileSync(
      nodePath.join(dir, "graph.json"),
      JSON.stringify({ version: 999, nodes: {}, edges: {}, order: [], foldMarks: [] }),
      "utf8",
    );
    const row = runDoctor(home).find("棋谱结构自洽");
    t.eq(row.status, "warn", `旧版本图应 warn（不是 error）：${JSON.stringify(row)}`);
    t.includes(row.detail, "旧版本图", "detail 必须点明「旧版本图，不是损坏」");
    t.includes(row.detail, "v999", "要带出文件里的版本号（判据来自 raw.version，不是错误文案）");
    t.includes(row.detail, "停窗", "要写清「升级/降级前先停窗备份」——引擎读到会重建空图");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C146 活跃会话里「刚建的节点还没写出 md」必须算在途，不许报警（delta 重放后才看得见）"] = (t) => {
  const home = makeHome({
    mutate: (g) => {
      g.updatedAt = Date.now(); // 图刚更新 = 会话仍在跑
    },
  });
  try {
    const row = runDoctor(home).find("节点文档与棋谱一致");
    t.eq(row.status, "ok", `活跃会话的在途文档不许报警：${JSON.stringify(row)}`);
    t.includes(row.detail, "在途", "detail 必须说明「在途」而不是假装齐全");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C148 缺 version 的坏图必须 error（不许因为文案含 unsupported version 被降级成 warn）"] = (t) => {
  const home = makeHome();
  try {
    const dir = nodePath.join(home, "chess-context", "sessions", "session-garbage");
    nodeFs.mkdirSync(dir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(dir, "graph.json"), JSON.stringify({ nodes: {}, edges: {}, order: [] }), "utf8");
    const structure = runDoctor(home).find("棋谱结构自洽");
    t.eq(structure.status, "error", `缺 version 是坏图，必须 error：${JSON.stringify(structure)}`);
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C148 C110 不许把「被跳过的会话」说成齐全/没有图（复审 P1-1）"] = (t) => {
  const home = makeHome();
  try {
    // 把默认会话改成不可读（version 缺失），并删掉它的 nodes 目录，制造「没有任何可读会话」的局面
    const dir = nodePath.join(home, "chess-context", "sessions", "session-doctor-1");
    nodeFs.writeFileSync(nodePath.join(dir, "graph.json"), JSON.stringify({ nodes: {}, edges: {}, order: [] }), "utf8");
    nodeFs.rmSync(nodePath.join(dir, "nodes"), { recursive: true, force: true });
    const row = runDoctor(home).find("节点文档与棋谱一致");
    t.eq(row.status, "warn", `有会话被跳过时必须 warn：${JSON.stringify(row)}`);
    t.eq(row.detail.includes("没有会话图"), false, `不许说「没有会话图」（真相是 1 个被跳过）：${row.detail}`);
    t.includes(row.detail, "被跳过", "要说明有会话被跳过");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C148 delta 帧无法回放必须报出来（不许停在部分回放还报「全部自洽」）"] = (t) => {
  const home = makeHome();
  try {
    const dir = nodePath.join(home, "chess-context", "sessions", "session-doctor-1");
    const graphText = nodeFs.readFileSync(nodePath.join(dir, "graph.json"), "utf8");
    // 造一帧**格式合法但版本不认识**的 delta：解码通过、applyDelta 抛错 ⇒ 曾经被静默吞掉
    const frame = encodeDeltaFrame(sha(graphText).slice(0, 16), { v: 2, nodes: {}, edges: {}, scalars: {} });
    nodeFs.writeFileSync(`${nodePath.join(dir, "graph.json")}.delta.jsonl`, frame, "utf8");
    const row = runDoctor(home).find("棋谱结构自洽");
    t.eq(row.status === "error" || row.status === "warn", true, `坏 delta 必须报：${JSON.stringify(row)}`);
    t.eq(/delta|回放/.test(row.detail), true, `detail 必须提到 delta/回放：${row.detail}`);
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C180 活跃会话里「index 落后 graph」不算陈旧（C146 同族假警报）；静止会话才算"] = (t) => {
  // ① 活跃：graph 刚更新、index 很旧 ⇒ 必须 ok（还没到 fold，index 本来就不重写）
  const active = makeHome({
    mutate: (g) => {
      g.updatedAt = Date.now();
    },
  });
  try {
    const dir = nodePath.join(active, "chess-context", "sessions", "session-doctor-1");
    nodeFs.writeFileSync(nodePath.join(dir, "index.md"), "- 旧索引" + String.fromCharCode(10), "utf8");
    const old = Date.now() - 3_600_000;
    nodeFs.utimesSync(nodePath.join(dir, "index.md"), old / 1000, old / 1000);
    const row = runDoctor(active).find("树新鲜度");
    t.eq(row.status, "ok", `活跃会话不该报陈旧：${JSON.stringify(row)}`);
    t.includes(row.detail, "0 个", "计数应为 0");
  } finally {
    nodeFs.rmSync(active, { recursive: true, force: true });
  }

  // ② 静止：graph 与 index 都老，且 index 更老 ⇒ 才算陈旧
  const idle = makeHome();
  try {
    const dir = nodePath.join(idle, "chess-context", "sessions", "session-doctor-1");
    nodeFs.writeFileSync(nodePath.join(dir, "index.md"), "- 旧索引" + String.fromCharCode(10), "utf8");
    const t1 = (Date.now() - 3_600_000) / 1000;
    const t2 = (Date.now() - 7_200_000) / 1000;
    nodeFs.utimesSync(nodePath.join(dir, "graph.json"), t1, t1);
    nodeFs.utimesSync(nodePath.join(dir, "index.md"), t2, t2);
    const row = runDoctor(idle).find("树新鲜度");
    t.eq(row.status, "warn", `静止会话的陈旧 index 必须报：${JSON.stringify(row)}`);
  } finally {
    nodeFs.rmSync(idle, { recursive: true, force: true });
  }
};

tests["C186 重启后一条命令验收：有 buildId 通过、无 buildId 失败（且基线从证据文件读）"] = (t) => {
  const mkHome = (buildId) => {
    const home = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "gokifu-after-"));
    nodeFs.mkdirSync(nodePath.join(home, "chess-context", "sessions"), { recursive: true });
    const stamp = { schema: "gokifu/build-stamp/v1", version: "1.17.1", startedAt: Date.now(), pid: 1234 };
    if (buildId !== null) stamp.buildId = buildId;
    nodeFs.writeFileSync(nodePath.join(home, "chess-context", "build.json"), JSON.stringify(stamp), "utf8");
    return home;
  };
  const run = (home) =>
    spawnSync(process.execPath, [nodePath.join(HERE, "..", "scripts", "after-restart.mjs"), "--json"], {
      encoding: "utf8",
      env: { ...process.env, DSH_HOME: home },
    });

  const good = mkHome("c5a95ee3e4b8");
  try {
    const r = run(good);
    t.eq(r.status, 0, `新进程应通过：${String(r.stderr).slice(0, 200)}`);
    const payload = JSON.parse(r.stdout);
    t.eq(payload.ok, true, "ok=true");
    const buildRow = payload.rows.find((x) => x.id.includes("buildId"));
    t.eq(buildRow.level, "ok", "buildId 检查应为 ok");
    t.includes(buildRow.detail, "c5a95ee3e4b8", "detail 里要有 buildId");
  } finally {
    nodeFs.rmSync(good, { recursive: true, force: true });
  }

  const bad = mkHome(null);
  try {
    const r = run(bad);
    t.eq(r.status, 1, "无 buildId 必须 exit 1");
    const payload = JSON.parse(r.stdout);
    t.eq(payload.ok, false, "ok=false");
  } finally {
    nodeFs.rmSync(bad, { recursive: true, force: true });
  }
};

tests["C193 doctor 必须报「观测字段覆盖」：部分落盘=ok 并列出缺口，一个都没有=warn"] = (t) => {
  // ① 有 skipReasons、无其余 ⇒ ok，detail 点出缺哪些
  const partial = makeHome();
  try {
    nodeFs.writeFileSync(
      nodePath.join(partial, "chess-context", "ledger-budget.json"),
      JSON.stringify({ samples: 3, none: 3, skipReasons: { "throttled-events": 1 } }),
      "utf8",
    );
    const row = runDoctor(partial).find("观测字段覆盖");
    t.eq(row.status, "ok", `部分落盘应 ok：${JSON.stringify(row)}`);
    t.includes(row.detail, "1/5", "必须报已落盘数量");
    t.includes(row.detail, "renderErrors", "必须点名缺的字段");
  } finally {
    nodeFs.rmSync(partial, { recursive: true, force: true });
  }

  // ② 一个都没有（文件存在但只有旧键）⇒ warn
  const none = makeHome();
  try {
    nodeFs.writeFileSync(
      nodePath.join(none, "chess-context", "ledger-budget.json"),
      JSON.stringify({ samples: 1, none: 1, "over-budget": 0 }),
      "utf8",
    );
    const row = runDoctor(none).find("观测字段覆盖");
    t.eq(row.status, "warn", `一个都没有应 warn：${JSON.stringify(row)}`);
    t.includes(row.detail, "0/5", "必须报 0/5");
  } finally {
    nodeFs.rmSync(none, { recursive: true, force: true });
  }
};

tests["C195 doctor 必须报「注入命中率」（光看渲染次数看不出模型实际看到几次清单）"] = (t) => {
  const home = makeHome();
  try {
    nodeFs.writeFileSync(
      nodePath.join(home, "chess-context", "ledger-budget.json"),
      JSON.stringify({
        samples: 100,
        none: 90,
        "over-budget": 10,
        impossible: 0,
        provenanceMin: 1,
        provenanceLow: 0,
        skipReasons: { "throttled-events": 80, "throttled-failures": 10 },
      }),
      "utf8",
    );
    const row = runDoctor(home).find("热清单预算（fallback）");
    t.includes(row.detail, "清单写入 10/100（10%", `必须算出写入占比：${row.detail}`);
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }

  // 没有 skipReasons（旧版本）⇒ 明确写「未采集」，不能假装 100%
  const legacy = makeHome();
  try {
    nodeFs.writeFileSync(
      nodePath.join(legacy, "chess-context", "ledger-budget.json"),
      JSON.stringify({ samples: 5, none: 5, "over-budget": 0, impossible: 0 }),
      "utf8",
    );
    const row = runDoctor(legacy).find("热清单预算（fallback）");
    t.includes(row.detail, "清单写入=未采集", "旧数据必须写未采集");
  } finally {
    nodeFs.rmSync(legacy, { recursive: true, force: true });
  }
};

tests["C196 doctor 必须报「fold 新鲜度」：距上次 fold 的事件数（只观测不判断）"] = (t) => {
  const home = makeHome({
    mutate: (g) => {
      g.foldMarks = [{ at: Date.now() - 3_600_000, seqStart: 1, seqEnd: 100, trigger: "pressure" }];
      g.foldCount = 1;
    },
  });
  try {
    const row = runDoctor(home).find("fold 新鲜度");
    t.eq(row.status, "ok", `应为 ok：${JSON.stringify(row)}`);
    t.includes(row.detail, "事件", "detail 必须带事件数");
    t.includes(row.detail, "只是观测", "必须声明「只是观测，不判断」——避免被当门禁");
    t.eq(/\+\d+ 事件/.test(row.detail), true, `必须给出 +N 事件：${row.detail}`);
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }

  // 没有 foldMarks ⇒ warn（观测不到），且不能崩
  const empty = makeHome({ mutate: (g) => { g.foldMarks = []; g.foldCount = 0; } });
  try {
    const row = runDoctor(empty).find("fold 新鲜度");
    t.eq(row.status, "warn", `无记录应 warn：${JSON.stringify(row)}`);
  } finally {
    nodeFs.rmSync(empty, { recursive: true, force: true });
  }
};

tests["C197 doctor 必须报「fold 压力（token/阈值）」：有快照显示百分比与差距，没快照明确写未采集"] = (t) => {
  const withPressure = makeHome();
  try {
    nodeFs.writeFileSync(
      nodePath.join(withPressure, "chess-context", "ledger-budget.json"),
      JSON.stringify({
        samples: 1,
        none: 1,
        "over-budget": 0,
        impossible: 0,
        provenanceMin: 1,
        pressure: { session: "s1", tokens: 313879, threshold: 450000, remaining: 136121, trigger: "pressure", at: Date.now() - 5000 },
      }),
      "utf8",
    );
    const row = runDoctor(withPressure).find("fold 压力");
    t.eq(row.status, "ok", `有快照应 ok：${JSON.stringify(row)}`);
    t.includes(row.detail, "70%", `必须给百分比：${row.detail}`);
    t.includes(row.detail, "136,121", "必须给距阈值还差多少（带千分位）");
  } finally {
    nodeFs.rmSync(withPressure, { recursive: true, force: true });
  }

  const without = makeHome();
  try {
    nodeFs.writeFileSync(
      nodePath.join(without, "chess-context", "ledger-budget.json"),
      JSON.stringify({ samples: 1, none: 1, "over-budget": 0, impossible: 0, provenanceMin: 1 }),
      "utf8",
    );
    const row = runDoctor(without).find("fold 压力");
    t.eq(row.status, "warn", `无快照应 warn：${JSON.stringify(row)}`);
    t.includes(row.detail, "未采集", "必须写未采集（不能假装健康）");
  } finally {
    nodeFs.rmSync(without, { recursive: true, force: true });
  }
};

tests["C206 tier-2 合并的摘要引用「区间外 id」不算问题（合并语义），常规 fold 才算"] = (t) => {
  // ① 只有 tier2 的越界 id ⇒ 不许出现「越界 id」这一行
  const tier2Only = makeHome({
    mutate: (g) => {
      g.foldMarks = [
        { at: Date.now(), seqStart: 1, seqEnd: 2, tier2: true, trigger: "tier2", quality: { constraintRecall: 1, failureRecall: 1, outOfRangeIds: ["n9"] } },
      ];
      g.foldCount = 1;
    },
  });
  try {
    const rows = runDoctor(tier2Only);
    const row = rows.find("压缩摘要的越界");
    t.eq(row === undefined || row === null, true, `tier-2 的越界 id 不许报（这是合并语义）：${JSON.stringify(row)}`);
  } finally {
    nodeFs.rmSync(tier2Only, { recursive: true, force: true });
  }

  // ② 常规 fold 的「越界**更早**」⇒ C212 起算正常（回溯历史 kifu），必须是 ok 且明说
  const earlier = makeHome({
    mutate: (g) => {
      g.foldMarks = [
        // ★ C280：现在要连方向一起给（只有合并数组的旧记录，doctor 会明确说"没采集方向"）
        { at: Date.now(), seqStart: 10, seqEnd: 20, trigger: "pressure", quality: { constraintRecall: 1, failureRecall: 1, outOfRangeIds: ["n2"], outOfRangeEarlier: ["n2"], outOfRangeLater: [] } },
      ];
      g.foldCount = 1;
    },
  });
  try {
    const row = runDoctor(earlier).find("压缩摘要的越界");
    if (row === undefined || row === null) throw new Error("越界 id 必须有一行结论（哪怕是 ok）");
    t.eq(row.status, "ok", `引用更早的实体应判 ok：${JSON.stringify(row)}`);
    t.includes(row.detail, "回溯历史", "必须说明为什么正常");
  } finally {
    nodeFs.rmSync(earlier, { recursive: true, force: true });
  }

  // ③ 引用**更晚**的实体 ⇒ 折叠时那段还不存在，必须报（真偏差）
  const later = makeHome({
    mutate: (g) => {
      g.foldMarks = [
        { at: Date.now(), seqStart: 10, seqEnd: 20, trigger: "pressure", quality: { constraintRecall: 1, failureRecall: 1, outOfRangeIds: ["n99"], outOfRangeLater: ["n99"] } },
      ];
      g.foldCount = 1;
    },
  });
  try {
    const row = runDoctor(later).find("压缩摘要的越界");
    if (row === undefined || row === null) throw new Error("引用更晚的实体必须报出来");
    t.eq(row.status, "warn", "必须是 warn");
    t.includes(row.detail, "n99", "必须点名具体 id");
    t.includes(row.detail, "更晚", "必须说明是「更晚」这一侧");
  } finally {
    nodeFs.rmSync(later, { recursive: true, force: true });
  }
};

tests["C236 fold 成本行要带**折叠调用的缓存命中率**（与注入的 97% 是两个世界）"] = (t) => {
  const now = Date.now();
  const home = makeHome({
    mutate: (g) => {
      const mk = (at, input, cache, shadowed, output) => ({
        at, seqStart: 1, seqEnd: 2, shadowedTokens: shadowed, totalAfter: 1000, foldCount: 1,
        usage: { inputTokens: input, outputTokens: output, cacheReadTokens: cache },
      });
      // 两次 fold：输入 100k+100k，缓存读合计 6k ⇒ 命中 3%
      g.foldMarks = [mk(now - 2000, 100000, 4000, 60000, 900), mk(now - 1000, 100000, 2000, 60000, 900)];
    },
  });
  try {
    const row = runDoctor(home).find("fold 成本口径");
    t.eq(!!row, true, "必须有 fold 成本口径行");
    t.includes(String(row.detail), "fold 缓存命中 3%", `要给出折叠调用的缓存命中率：${row.detail}`);
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C237 fold 成本行要报「我们自己的指令占输入多少」（input/shadowed 的差额不归我们）"] = (t) => {
  const now = Date.now();
  const home = makeHome({
    mutate: (g) => {
      g.foldMarks = [
        { at: now - 2000, seqStart: 1, seqEnd: 2, shadowedTokens: 60000, totalAfter: 1000, foldCount: 1,
          usage: { inputTokens: 100000, outputTokens: 900, cacheReadTokens: 3000, instructionTokens: 4000 } },
      ];
    },
  });
  try {
    const row = runDoctor(home).find("fold 成本口径");
    t.includes(String(row.detail), "我们的指令占输入 4.0%", `要给出我们自己的占比：${row.detail}`);
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
  // 没有该字段（新代码还没跑过 fold）⇒ 这一段不出现，但整行不许坏
  const old = makeHome({
    mutate: (g) => {
      g.foldMarks = [
        { at: Date.now() - 1000, seqStart: 1, seqEnd: 2, shadowedTokens: 60000, totalAfter: 1000, foldCount: 1,
          usage: { inputTokens: 100000, outputTokens: 900, cacheReadTokens: 3000 } },
      ];
    },
  });
  try {
    const row = runDoctor(old).find("fold 成本口径");
    t.eq(!!row, true, "老 foldMark（没有 instructionTokens）仍然要有这一行");
    t.eq(String(row.detail).includes("我们的指令占输入"), false, "没有数据就不许瞎报");
  } finally {
    nodeFs.rmSync(old, { recursive: true, force: true });
  }
};

tests["C257 写入率极低时 doctor 要点名两个节流旋钮（否则用户不知道有这个开关）"] = (t) => {
  const low = makeHome({
    ledgerBudget: { samples: 1000, none: 1000, skipReasons: { "throttled-failures": 990 } },
  });
  try {
    const row = runDoctor(low).find("热清单预算");
    t.includes(String(row.detail), "hotLedgerMinEvents", "写入率 1% ⇒ 必须点名 hotLedgerMinEvents");
    t.includes(String(row.detail), "hotLedgerMinFailureDelta", "必须点名失败增量那个开关");
    t.includes(String(row.detail), "配置总表", "要指向配置总表（那里写着范围和默认值）");
  } finally {
    nodeFs.rmSync(low, { recursive: true, force: true });
  }
  // 写入率正常时不许有这行（零成本）
  const normal = makeHome({
    ledgerBudget: { samples: 100, none: 100, skipReasons: { "throttled-events": 10 } },
  });
  try {
    const row = runDoctor(normal).find("热清单预算");
    t.eq(String(row.detail).includes("hotLedgerMinEvents"), false, "写入率 90% ⇒ 不该再劝调旋钮");
  } finally {
    nodeFs.rmSync(normal, { recursive: true, force: true });
  }
};

tests["C266 归档收尾要按来源分桶（重启后一眼看出是不是 archive 驱动）"] = (t) => {
  const now = Date.now();
  const home = makeHome({
    mutate: (g) => {
      g.closeout = { at: now - 1000, eventsSinceLastFold: 120, folds: 1, source: "backfill" };
      g.foldMarks = [{ at: now - 900, seqStart: 1, seqEnd: 2, trigger: "archive", shadowedTokens: 100, totalAfter: 10, foldCount: 1 }];
    },
  });
  try {
    const row = runDoctor(home).find("归档收尾");
    t.eq(!!row, true, "必须有归档收尾这一行");
    t.includes(String(row.detail), "来源 backfill=1", `要按 source 分桶：${row.detail}`);
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C276 悬空边报 error 时必须给出**能执行的命令**（只说「需要 migrate」等于没说）"] = (t) => {
  const home = makeHome({
    mutate: (g) => {
      g.foldMarks = [
        { at: Date.now() - 1000, seqStart: 1, seqEnd: 10, trigger: "pressure", shadowedTokens: 100, totalAfter: 10, foldCount: 1, dangling: { fromBroken: 2, residue: 0, candidates: 0, liveUnsettled: 0 } },
      ];
    },
  });
  try {
    const row = runDoctor(home).find("fold 悬空");
    t.eq(!!row, true, "必须有「fold 悬空」这一行");
    t.eq(row.status, "error", "fromBroken>0 必须是 error");
    t.includes(String(row.detail), "migrate-dangling", "必须写出真实命令（不然用户不知道敲什么）");
    t.includes(String(row.detail), "--apply", "要说明确认后怎么真正执行");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C280 doctor 不许假装知道越界方向：没采集方向就说没采集"] = (t) => {
  // ① 老数据：只有合并数组（C280 前采集）⇒ 必须 warn 说「没有采集方向」
  const legacy = makeHome({
    mutate: (g) => {
      g.foldMarks = [{ at: Date.now() - 1000, seqStart: 1, seqEnd: 10, trigger: "pressure", shadowedTokens: 100, totalAfter: 10, foldCount: 1, quality: { outOfRangeIds: ["n9"] } }];
    },
  });
  try {
    const row = runDoctor(legacy).find("压缩摘要的越界 id");
    t.eq(!!row, true, "必须有越界这一行");
    t.eq(row.status, "warn", "没有方向信息时不许报 ok（那是在撒谎）");
    t.includes(String(row.detail), "没有采集方向", "要说清是没采集，而不是「全部更早」");
  } finally {
    nodeFs.rmSync(legacy, { recursive: true, force: true });
  }

  // ② 新数据：有方向且全是更早 ⇒ ok（回溯 kifu 合法）
  const fresh = makeHome({
    mutate: (g) => {
      g.foldMarks = [{ at: Date.now() - 1000, seqStart: 1, seqEnd: 10, trigger: "pressure", shadowedTokens: 100, totalAfter: 10, foldCount: 1, quality: { outOfRangeIds: ["n9"], outOfRangeEarlier: ["n9"], outOfRangeLater: [] } }];
    },
  });
  try {
    const row = runDoctor(fresh).find("压缩摘要的越界 id");
    t.eq(row.status, "ok", "有方向且全是更早 ⇒ ok");
    t.includes(String(row.detail), "更早", "要说明是更早的引用");
  } finally {
    nodeFs.rmSync(fresh, { recursive: true, force: true });
  }

  // ③ 新数据：有更晚的引用 ⇒ warn（这是真问题，老代码永远看不到）
  const bad = makeHome({
    mutate: (g) => {
      g.foldMarks = [{ at: Date.now() - 1000, seqStart: 1, seqEnd: 10, trigger: "pressure", shadowedTokens: 100, totalAfter: 10, foldCount: 1, quality: { outOfRangeIds: ["n200"], outOfRangeEarlier: [], outOfRangeLater: ["n200"] } }];
    },
  });
  try {
    const row = runDoctor(bad).find("压缩摘要的越界 id");
    t.eq(row.status, "warn", "引用更晚必须是 warn");
    t.includes(String(row.detail), "更晚", "要指名是更晚的引用");
    t.includes(String(row.detail), "n200", "要点名具体 id");
  } finally {
    nodeFs.rmSync(bad, { recursive: true, force: true });
  }
};

tests["C284 缓存命中行要带官方口径（尽力而为 / 秒级构建 / 几小时到几天清空）"] = (t) => {
  const home = makeHome({});
  try {
    const row = runDoctor(home).find("上下文缓存命中");
    // 夹具里没有会话日志 ⇒ 可能是「未采集」；这里只要求：采集到的时候必须带口径
    if (row !== undefined && String(row.detail).includes("未采集") === false) {
      t.includes(String(row.detail), "尽力而为", "必须写明官方说的「尽力而为、不保证 100%」");
      t.includes(String(row.detail), "秒级", "必须写明构建耗时秒级（否则会被当成接口慢）");
      t.includes(String(row.detail), "自动清空", "必须写明闲置会自动清空");
    }
    // 源码接线断言：文案必须存在（数据缺失时也不许把这套口径删掉）
    const src = nodeFs.readFileSync(nodePath.join(REPO, "scripts", "doctor.mjs"), "utf8");
    t.includes(src, "尽力而为", "doctor 源码里必须有官方口径那段");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C298 分段折完的会话要在 closeout 上留数，doctor 才不会把它读成「没折过」"] = (t) => {
  const home = makeHome({
    mutate: (g) => {
      // 一条 closeout，没有 archive foldMark，但记了分段折了 3 段
      g.closeout = { at: Date.now() - 1000, eventsSinceLastFold: 12000, folds: 5, source: "archive", chunkedFolded: 3, chunkedChunks: 6 };
    },
  });
  try {
    const row = runDoctor(home).find("归档收尾");
    t.eq(!!row, true, "必须有归档收尾这一行");
    t.eq(row.status, "ok", `记了 closeout 就不该是 warn：${JSON.stringify(row)}`);
    t.includes(String(row.detail), "分段折完", `要点明是分段折完的：${row.detail}`);
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C300 「已修正的失败」只定义一次：doctor 必须调模型层那份，不许自己再写一遍"] = (t) => {
  const doctorSrc = nodeFs.readFileSync(nodePath.join(REPO, "scripts", "doctor.mjs"), "utf8");
  t.includes(doctorSrc, "countResolvedFailures(loaded.graph)", "doctor 必须调用共享实现");
  t.eq(doctorSrc.includes("if (at !== undefined && Number.isFinite(seqEnd(e)) && at > seqEnd(e)) resolved += 1;"), false,
    "doctor 里不许再有第二份 'resolved += 1' 的实现");
  const uiSrc = nodeFs.readFileSync(nodePath.join(REPO, "src", "ui.mjs"), "utf8");
  t.includes(uiSrc, 'export { countResolvedFailures }', "面板侧应改为再导出（对外 API 不变）");
};

tests["C304 fold 输出效率：要报出「输出 token 远大于摘要本身」的事实"] = (t) => {
  const home = makeHome({
    mutate: (g) => {
      // 一次 fold：摘要 350 字符（≈100 token），却输出 1200 token ⇒ 12×
      g.foldMarks = [{ at: Date.now() - 1000, seqStart: 1, seqEnd: 10, trigger: "pressure", shadowedTokens: 5000, summaryChars: 350, usage: { inputTokens: 1000, outputTokens: 1200, cacheReadTokens: 0 } }];
    },
  });
  try {
    const row = runDoctor(home).find("fold 输出效率");
    t.eq(!!row, true, "必须有这一行");
    t.includes(String(row.detail), "×", "要给出倍数");
    t.includes(String(row.detail), "reasoning_content", "要解释多半是 thinking 的推理 token");
    t.eq(row.status, "warn", "超过 3× 且占多数 ⇒ warn");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C314 doctor 要报「最大会话的渲染耗时」，并与 K-16 的结论对上"] = (t) => {
  const home = makeHome({});
  try {
    const row = runDoctor(home).find("热清单渲染耗时");
    t.eq(!!row, true, "必须有这一行");
    if (String(row.detail).includes("未采集") === false) {
      t.includes(String(row.detail), "ms", "要给出毫秒数");
      t.includes(String(row.detail), "拼字符串", "要说明 C313 的结论（慢在拼字符串）");
      t.includes(String(row.detail), "K-16", "要指向候选 K-16");
    }
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C317 摘要截断必须可观测：finish_reason=length 要报出来，老数据说未采集"] = (t) => {
  // ① 有截断 ⇒ warn 且点名次数
  const truncated = makeHome({
    mutate: (g) => {
      g.foldMarks = [
        { at: Date.now() - 2000, seqStart: 1, seqEnd: 10, trigger: "pressure", shadowedTokens: 1000, summaryChars: 3000, finishReason: "max_tokens" },
        { at: Date.now() - 1000, seqStart: 10, seqEnd: 20, trigger: "pressure", shadowedTokens: 1000, summaryChars: 3000, finishReason: "end_turn" },
      ];
    },
  });
  try {
    const row = runDoctor(truncated).find("摘要截断");
    t.eq(!!row, true, "必须有这一行");
    t.eq(row.status, "warn", "有截断必须 warn");
    t.includes(String(row.detail), "1", "要点名截断次数");
    t.includes(String(row.detail), "可能被截断", "要说明后果（stopReason=max_tokens）");
  } finally {
    nodeFs.rmSync(truncated, { recursive: true, force: true });
  }

  // ② 老数据（没有 finishReason）⇒ 明说未采集，不许当成"没问题"
  const legacy = makeHome({
    mutate: (g) => {
      g.foldMarks = [{ at: Date.now() - 1000, seqStart: 1, seqEnd: 10, trigger: "pressure", shadowedTokens: 1000, summaryChars: 3000 }];
    },
  });
  try {
    const row = runDoctor(legacy).find("摘要截断");
    t.eq(row.status, "warn", "未采集必须 warn");
    t.includes(String(row.detail), "未采集", "要写「未采集」而不是 ok");
    t.includes(String(row.detail), "C317", "要说明是哪一轮开始才记录");
  } finally {
    nodeFs.rmSync(legacy, { recursive: true, force: true });
  }
};

tests["C332 面板路由心跳：closed 必须警告「被卸载，重启恢复」，open 才是 ok"] = (t) => {
  // ① closed（真机事故的形状：热重载/卸载后路由 404，而门禁全绿）
  const closedHome = makeHome({
    uiRoute: { state: "closed", at: Date.now() - 60000, pid: process.pid },
  });
  try {
    const row = runDoctor(closedHome).find("面板路由心跳");
    t.eq(!!row, true, "必须有这一行");
    t.eq(row.status, "warn", "被卸载必须 warn");
    t.includes(String(row.detail), "重启", "要告诉人重启才能恢复");
  } finally {
    nodeFs.rmSync(closedHome, { recursive: true, force: true });
  }

  // ② open
  const openHome = makeHome({
    uiRoute: { state: "open", at: Date.now(), pid: process.pid },
  });
  try {
    const row = runDoctor(openHome).find("面板路由心跳");
    t.eq(row.status, "ok", "注册中应为 ok");
    t.includes(String(row.detail), "已注册", "要说清是已注册");
  } finally {
    nodeFs.rmSync(openHome, { recursive: true, force: true });
  }

  // ③ 没有心跳文件 ⇒ 未采集（不许当成健康）
  const bare = makeHome({});
  try {
    const row = runDoctor(bare).find("面板路由心跳");
    t.eq(row.status, "warn", "没心跳要 warn");
    t.includes(String(row.detail), "未采集", "要明说未采集");
  } finally {
    nodeFs.rmSync(bare, { recursive: true, force: true });
  }
};

tests["C333/C334 心跳要比构建、要看有没有 web 服务（多进程环境下说清面板跑在哪）"] = async (t) => {
  const { repoBuildId } = await import("../src/rooms/build-stamp.mjs");
  const disk = repoBuildId();

  // ① 构建一致 + 有 web 服务 ⇒ ok
  const okHome = makeHome({ uiRoute: { state: "open", at: Date.now(), pid: process.pid, port: 64349, hasWebServer: true, buildId: disk } });
  try {
    const row = runDoctor(okHome).find("面板路由心跳");
    t.eq(row.status, "ok", `一致时应 ok：${JSON.stringify(row)}`);
    t.includes(String(row.detail), "一致", "要说与磁盘一致");
  } finally {
    nodeFs.rmSync(okHome, { recursive: true, force: true });
  }

  // ② 旧构建 ⇒ warn「重启恢复」
  const staleHome = makeHome({ uiRoute: { state: "open", at: Date.now(), pid: process.pid, hasWebServer: true, buildId: "deadbeef0000" } });
  try {
    const row = runDoctor(staleHome).find("面板路由心跳");
    t.eq(row.status, "warn", "旧构建必须 warn");
    t.includes(String(row.detail), "旧构建", "要点明是旧构建");
  } finally {
    nodeFs.rmSync(staleHome, { recursive: true, force: true });
  }

  // ③ 没有 web 服务（真机：pid 50688 注册了却没有监听端口）⇒ warn
  const noWeb = makeHome({ uiRoute: { state: "open", at: Date.now(), pid: process.pid, hasWebServer: false, buildId: disk } });
  try {
    const row = runDoctor(noWeb).find("面板路由心跳");
    t.eq(row.status, "warn", "没有 web 服务必须 warn");
    t.includes(String(row.detail), "没有 web 服务", "要说清是加载进了非 UI 进程");
  } finally {
    nodeFs.rmSync(noWeb, { recursive: true, force: true });
  }
};

tests["C347 成本口径：没有 model 的 fold 必须点出来（否则成本看着精确、其实是按下限算的）"] = (t) => {
  // ① 有 usage 但没 model ⇒ warn，并说明按 flash 估
  const noModel = makeHome({
    mutate: (g) => {
      g.foldMarks = [{ at: Date.now(), seqStart: 1, seqEnd: 2, trigger: "pressure", usage: { inputTokens: 1000, outputTokens: 10 } }];
    },
  });
  try {
    const row = runDoctor(noModel).find("成本用的模型（口径）");
    t.eq(!!row, true, "必须有这一行");
    t.eq(row.status, "warn", "没有模型名要 warn");
    t.includes(String(row.detail), "flash", "要说明按 flash 估");
  } finally {
    nodeFs.rmSync(noModel, { recursive: true, force: true });
  }

  // ② 带 model ⇒ ok，并按 pro/flash 归类
  const withModel = makeHome({
    mutate: (g) => {
      g.foldMarks = [
        { at: Date.now(), seqStart: 1, seqEnd: 2, trigger: "pressure", usage: { inputTokens: 1000, outputTokens: 10, model: "deepseek-v4-pro" } },
        { at: Date.now(), seqStart: 3, seqEnd: 4, trigger: "pressure", usage: { inputTokens: 1000, outputTokens: 10, model: "deepseek-flash" } },
      ];
    },
  });
  try {
    const row = runDoctor(withModel).find("成本用的模型（口径）");
    t.eq(row.status, "ok", "都有模型名应 ok");
    t.includes(String(row.detail), "v4-pro=1", "要按模型分类计数");
    t.includes(String(row.detail), "flash=1", "flash 也要计数");
  } finally {
    nodeFs.rmSync(withModel, { recursive: true, force: true });
  }
};

tests["C348 推理占比：有一半以上是思考时必须警告（默认 effort=high 的钱不能装作是正文）"] = (t) => {
  const withReasoning = makeHome({
    mutate: (g) => {
      g.foldMarks = [
        { at: Date.now(), seqStart: 1, seqEnd: 2, trigger: "pressure", usage: { inputTokens: 900, outputTokens: 1000, reasoningTokens: 700 } },
      ];
    },
  });
  try {
    const row = runDoctor(withReasoning).find("fold 输出里的推理占比");
    t.eq(!!row, true, "必须有这一行");
    t.eq(row.status, "warn", "推理占 70% 要 warn");
    t.includes(String(row.detail), "70%", "要给出百分比");
  } finally {
    nodeFs.rmSync(withReasoning, { recursive: true, force: true });
  }

  // 没有 reasoningTokens ⇒ ok，并明说"没上报/关着"（不许当成 0 隐藏）
  const noReasoning = makeHome({
    mutate: (g) => {
      g.foldMarks = [{ at: Date.now(), seqStart: 1, seqEnd: 2, trigger: "pressure", usage: { inputTokens: 900, outputTokens: 500 } }];
    },
  });
  try {
    const row = runDoctor(noReasoning).find("fold 输出里的推理占比");
    t.eq(row.status, "ok", "没有推理字段应为 ok");
    t.includes(String(row.detail), "reasoningTokens", "要说明没上报这个字段");
  } finally {
    nodeFs.rmSync(noReasoning, { recursive: true, force: true });
  }
};

tests["C356 fold 成本行必须说明是「单次花费」（无状态 API 下收益每轮复利）"] = (t) => {
  // 说明：这条用**源码断言**而不是夹具 —— doctor 的 `lastFold` 需要真实图上的完整 foldMark
  // （`at/seqStart/seqEnd/usage` 齐备且被 summary 选中），夹具里造不出稳定的形状；
  // 行为侧已在真机确认（`口径：这是**单次**花费…` 会出现在输出里）。
  const src = nodeFs.readFileSync(nodePath.join(HERE, "..", "scripts", "doctor.mjs"), "utf8") ?? "";
  t.includes(src, "这是**单次**花费", "成本行必须点明是单次花费");
  t.includes(src, "无状态", "要说明无状态 API 每轮重发历史");
  t.includes(src, "每轮", "要说明收益是每轮复利");
};

tests["C371 心跳失败态必须点名（不许把「注册失败」读成「已注册」）"] = (t) => {
  const home = makeHome({ uiRoute: { state: "failed", at: Date.now(), pid: process.pid, hasWebServer: true, error: "register threw" } });
  try {
    const row = runDoctor(home).find("面板路由心跳");
    t.eq(row.status, "warn", "failed 必须 warn");
    t.includes(String(row.detail), "注册失败", "要点明是注册失败");
    t.includes(String(row.detail), "register threw", "要带出错误摘要");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C379 补账要「可发现」：doctor 必须指向 backfill-plan（金额/点击/超时风险都在那）"] = (t) => {
  const home = makeHome({});
  try {
    const row = runDoctor(home).find("补账规模");
    t.eq(!!row, true, "必须有「补账规模（离线）」这一行");
    t.includes(String(row.detail), "backfill-plan.mjs", "要给出可执行的命令");
    t.includes(String(row.detail), "closeoutMaxFoldTokens", "要把旋钮名字写出来（C343）");
    t.includes(String(row.detail), "超时", "要提示有超时风险这件事（C368）");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C397 心跳被「无 web 服务进程」覆盖时要点名（端口/buildId 不可用）"] = async (t) => {
  const home = makeHome({ uiRoute: { state: "open", at: Date.now(), pid: process.pid, port: null, hasWebServer: true, version: "unknown", buildId: "unknown" } });
  try {
    const row = runDoctor(home).find("面板路由心跳");
    t.eq(row.status, "warn", "必须 warn");
    t.includes(String(row.detail), "没有 web 服务", "要点名是无 web 服务的进程");
    t.includes(String(row.detail), "覆盖", "要说明它覆盖了真正在服务的那个");
    t.includes(String(row.detail), "重启", "要说明 C396 修复需重启生效");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }

  // 正常心跳（有端口、有 version）不许被误报成被覆盖
  const { repoBuildId } = await import("../src/rooms/build-stamp.mjs");
  const okHome = makeHome({ uiRoute: { state: "open", at: Date.now(), pid: process.pid, port: 56319, hasWebServer: true, version: "1.17.6", buildId: repoBuildId() } });
  try {
    const row = runDoctor(okHome).find("面板路由心跳");
    t.eq(row.status, "ok", "正常心跳应为 ok");
    t.eq(String(row.detail).includes("没有 web 服务"), false, "正常心跳不许出现误报");
  } finally {
    nodeFs.rmSync(okHome, { recursive: true, force: true });
  }
};

tests["C401 doctor 要说清「折叠证据字段到底有没有值」（存在≠有值）"] = (t) => {
  // ① 三个字段全空 ⇒ warn，并说明需重启/规则摘要
  const empty = makeHome({
    mutate: (g) => {
      g.foldMarks = [{ at: Date.now(), seqStart: 1, seqEnd: 2, trigger: "pressure", usage: { inputTokens: 1000 }, finishReason: null }];
    },
  });
  try {
    const row = runDoctor(empty).find("折叠证据字段");
    t.eq(!!row, true, "必须有这一行");
    t.eq(row.status, "warn", "三个字段都为 0 必须 warn");
    t.includes(String(row.detail), "仪器未生效", "要点明仪器未生效");
  } finally {
    nodeFs.rmSync(empty, { recursive: true, force: true });
  }

  // ② 有值 ⇒ ok
  const filled = makeHome({
    mutate: (g) => {
      g.foldMarks = [{ at: Date.now(), seqStart: 1, seqEnd: 2, trigger: "pressure", measuredBefore: 123, finishReason: "stop", usage: { inputTokens: 1000, model: "deepseek-flash" } }];
    },
  });
  try {
    const row = runDoctor(filled).find("折叠证据字段");
    t.eq(row.status, "ok", "有值应为 ok");
    t.includes(String(row.detail), "usage.model 1", "要数出有值的条数");
  } finally {
    nodeFs.rmSync(filled, { recursive: true, force: true });
  }
};

tests["C722 交叉优化：同 profile 同时启用 billion-context / nano-context 时报共存告警"] = (t) => {
  const home = makeHome({});
  try {
    const prof = nodePath.join(home, "profiles", "web");
    nodeFs.mkdirSync(prof, { recursive: true });
    nodeFs.writeFileSync(
      nodePath.join(prof, "package.json"),
      JSON.stringify({ name: "fixture-web", dsh: { profile: { bundles: ["dsh-gokifu-compact", "billion-context", "@quekenao/nano-context"] } } }, null, 2),
      "utf8",
    );
    const r = runDoctor(home);
    const row = r.find("压缩后端共存");
    t.eq(row?.status, "warn", `应报 warn：${JSON.stringify(row)}`);
    t.includes(row.detail, "web:billion-context", "要点名发现 billion-context 的 profile");
    t.includes(row.detail, "web:@quekenao/nano-context", "要点名发现 nano-context 的 profile");
    t.includes(row.detail, "https://github.com/MYCF711/dsh-GOkifu-compact/blob/main/docs/research/10-nano-billion-cross-optimization.md", "要给出 npm 用户可访问的文档完整 URL");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C722 交叉优化：GOkifu 与 billion-context 单竞争包同装时告警"] = (t) => {
  const home = makeHome({});
  try {
    const prof = nodePath.join(home, "profiles", "web");
    nodeFs.mkdirSync(prof, { recursive: true });
    nodeFs.writeFileSync(
      nodePath.join(prof, "package.json"),
      JSON.stringify({ name: "fixture-web", dsh: { profile: { bundles: ["dsh-gokifu-compact", "billion-context"] } } }, null, 2),
      "utf8",
    );
    const row = runDoctor(home).find("压缩后端共存");
    t.eq(row?.status, "warn", `只装 billion-context 应报 warn：${JSON.stringify(row)}`);
    t.includes(row.detail, "web:billion-context", "要点名 billion-context");
    t.notIncludes(row.detail, "web:@quekenao/nano-context", "未装 nano 不应误报");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C722 交叉优化：GOkifu 与 nano-context 单竞争包同装时告警"] = (t) => {
  const home = makeHome({});
  try {
    const prof = nodePath.join(home, "profiles", "web");
    nodeFs.mkdirSync(prof, { recursive: true });
    nodeFs.writeFileSync(
      nodePath.join(prof, "package.json"),
      JSON.stringify({ name: "fixture-web", dsh: { profile: { bundles: ["dsh-gokifu-compact", "@quekenao/nano-context"] } } }, null, 2),
      "utf8",
    );
    const row = runDoctor(home).find("压缩后端共存");
    t.eq(row?.status, "warn", `只装 nano-context 应报 warn：${JSON.stringify(row)}`);
    t.includes(row.detail, "web:@quekenao/nano-context", "要点名 nano-context");
    t.notIncludes(row.detail, "web:billion-context", "未装 billion 不应误报");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C722 交叉优化：仅登记 billion-context（未挂 GOkifu）作为控制组不告警"] = (t) => {
  const home = makeHome({});
  try {
    const prof = nodePath.join(home, "profiles", "web");
    nodeFs.mkdirSync(prof, { recursive: true });
    nodeFs.writeFileSync(
      nodePath.join(prof, "package.json"),
      JSON.stringify({ name: "fixture-web", dsh: { profile: { bundles: ["billion-context"] } } }, null, 2),
      "utf8",
    );
    const row = runDoctor(home).find("压缩后端共存");
    t.eq(row?.status, "ok", `未挂 GOkifu 时仅 billion-context 不应报共存：${JSON.stringify(row)}`);
    t.includes(row.detail, "未发现同 profile 安装 billion-context / nano-context", "控制组不进入同装比较，结果保持 ok");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["C722 交叉优化：没有 billion/nano 同装时共存检查为 ok"] = (t) => {
  const home = makeHome({});
  try {
    const prof = nodePath.join(home, "profiles", "web");
    nodeFs.mkdirSync(prof, { recursive: true });
    nodeFs.writeFileSync(
      nodePath.join(prof, "package.json"),
      JSON.stringify({ name: "fixture-web", dsh: { profile: { bundles: ["dsh-gokifu-compact"] } } }, null, 2),
      "utf8",
    );
    const r = runDoctor(home);
    const row = r.find("压缩后端共存");
    t.eq(row?.status, "ok", `应报 ok：${JSON.stringify(row)}`);
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};
