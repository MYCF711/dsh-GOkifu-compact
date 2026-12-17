/**
 * coderabbit-r17-fixes.test.mjs —— Round17（review 6379649660）修复回归。
 * 离线单元测试：临时目录 / 假端口，不启动 DSH、不访问网络。
 */
import nodeFs from "node:fs";
import nodeOs from "node:os";
import nodePath from "node:path";
import nodeZlib from "node:zlib";
import nodeCrypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import { addAgentNode, addUserNode, createGraph } from "./graph-fixtures.mjs";
import { createPersistStore, sessionPaths } from "../src/rooms/kifu-persist.mjs";
import { parseEngineBlock, replaceEngineBlockRaw, renderEngineBlock } from "../src/rooms/preset-format.mjs";
import { readDefaultModel } from "../src/rooms/offline-fold.mjs";
import { findCompactionPluginMembers } from "../src/rooms/yaml-block-scalar.mjs";
import { swapCompactionMemberWithReport, planHomePatch, MANAGED_MARKER } from "../src/rooms/user-patch.mjs";
import { scanForeignPresetSourcesDetailed, selectForeignPresets, swapCompactionWithReport } from "../src/rooms/foreign-presets.mjs";
import { sanitizeSummaryIds } from "../src/rooms/fold-quality.mjs";
import { streamSessionEvents } from "../src/rooms/zstd-log.mjs";
import { readForeignPresetsSpec, saveConfig } from "../src/ui.mjs";
import { load as loadEngine } from "./engine-harness.test.mjs";

const HERE = nodePath.dirname(fileURLToPath(import.meta.url));
const ROOT = nodePath.resolve(HERE, "..");
const tmpDir = (prefix) => nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), prefix));
const sha256 = (value) => nodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");

export const tests = {};

tests["R17-15 engine：离线补折 preset 注册失败与组合校验失败返回不同 stage"] = async (t) => {
  const { mod } = await loadEngine();
  const ensureOfflineSummaryPreset = mod.ensureOfflineSummaryPreset;
  const missing = await ensureOfflineSummaryPreset({});
  t.eq(missing.id, null, "无 register 时不接受");
  t.eq(missing.stage, "register", "缺注册能力归为 register 阶段");

  const okPreset = { id: "gokifu-offline-summary", modules: [{ moduleName: "dsh-gokifu-compact/offline-guard" }] };
  const okCtx = { agentPresets: { async register() {}, async inspectCompositions() { return [okPreset]; } } };
  const ok = await ensureOfflineSummaryPreset(okCtx);
  t.eq(ok.stage, "ok", "注册且组合校验通过返回 ok");
  t.eq(ok.id, "gokifu-offline-summary", "返回专用 preset id");

  const compCtx = { agentPresets: { async register() {}, async inspectCompositions() { return [{ id: "gokifu-offline-summary", modules: [{ moduleName: "other-plugin" }] }]; } } };
  const comp = await ensureOfflineSummaryPreset(compCtx);
  t.eq(comp.id, null, "组合不含 offline-guard 必须拒绝");
  t.eq(comp.stage, "composition", "注册成功但组合校验失败必须区分出来");

  const regFailCtx = { agentPresets: { async register() { throw new Error("boom register"); } } };
  const regFail = await ensureOfflineSummaryPreset(regFailCtx);
  t.eq(regFail.id, null, "register 抛非重复错误时拒绝");
  t.eq(regFail.stage, "register", "基础注册失败保持 register 阶段，不误报组合校验失败");

  const dupCtx = { agentPresets: { async register() { throw new Error("Duplicate agent preset"); }, async inspectCompositions() { return [okPreset]; } } };
  const dupOk = await ensureOfflineSummaryPreset(dupCtx);
  t.eq(dupOk.stage, "ok", "同名 preset 经宿主组合查询确认为唯一 offline-guard 时可接受");
  const dupBadCtx = { agentPresets: { async register() { throw new Error("Duplicate agent preset"); } } };
  const dupBad = await ensureOfflineSummaryPreset(dupBadCtx);
  t.eq(dupBad.stage, "composition", "同名但无法组合确认时归为 composition 并拒绝");
};

tests["R17-01 preset-format：EOF 结束行哨兵不越界，相邻条目/CRLF 替换保留分隔换行"] = (t) => {
  const block = renderEngineBlock({ maxTokens: 100 });
  const parsedEof = parseEngineBlock(block);
  t.ok(parsedEof !== null, "无尾换行的引擎块可解析");
  const nextRaw = renderEngineBlock({ maxTokens: 200 }, parsedEof.indent, parsedEof.commentLines);
  const replacedEof = replaceEngineBlockRaw(block, parsedEof, nextRaw);
  t.ok(typeof replacedEof === "string", "rawEndLine 指向换行数+1 的 EOF 哨兵必须映射到 text.length");
  t.ok(replacedEof.includes("maxTokens: 200"), "EOF 情况也能替换配置");

  const adjacency = `${block}\r\n- id: command-compact\r\n  name: '@deepseek-ai/dsh-compact-command'\r\n`;
  const parsed = parseEngineBlock(adjacency);
  const replaced = replaceEngineBlockRaw(adjacency, parsed, renderEngineBlock({ maxTokens: 300 }, parsed.indent, parsed.commentLines));
  t.ok(typeof replaced === "string", "存在下一条配置时替换成功");
  t.ok(replaced.includes("maxTokens: 300"), "新配置已写入");
  t.ok(replaced.includes("\r\n- id: command-compact"), "旧引擎块与下一条配置之间的 CRLF 分隔不得丢失");
  t.eq(replaced.includes("300           # 摘要输出上限- id"), false, "不得把下一条配置粘到最后一行配置上");
};

tests["R17-02 offline-fold：根序列首项为独占一行 `-` 时仍能读取后续默认模型"] = (t) => {
  const home = tmpDir("gokifu-r17-model-");
  try {
    const dir = nodePath.join(home, "profiles", "desktop");
    nodeFs.mkdirSync(dir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(dir, "cordis.patch.yml"), [
      "-",
      "  id: some-other-entry",
      "- id: agent-default-model",
      "  config:",
      "    provider: fixture-provider",
      "    model: fixture-model",
      "",
    ].join("\n"), "utf8");
    const found = readDefaultModel(home, "desktop");
    t.eq(found.provider, "fixture-provider", "独立短横后的正常条目必须被识别（provider）");
    t.eq(found.model, "fixture-model", "独立短横后的正常条目必须被识别（model）");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["R17-03 yaml-block-scalar：`-  id:` 额外空格按实际首键列解析并替换"] = (t) => {
  const lines = [
    "- id: preset-x",
    "  name: '@deepseek-ai/dsh-agent-preset'",
    "  config:",
    "    plugins:",
    "      -  id: compaction-basic",
    "         name: '@deepseek-ai/dsh-compaction-basic'",
    "      -  id: command-compact",
    "         name: '@deepseek-ai/dsh-compact-command'",
  ];
  const found = findCompactionPluginMembers(lines);
  t.eq(found.structured, true, "识别为结构化 config.plugins");
  t.eq(found.members.length, 2, "两个成员都能定位");
  const report = swapCompactionMemberWithReport(lines);
  t.ok(report.lines !== null, "非相邻但字段列正确的成员可安全替换");
  t.ok(report.lines.some((line) => line.includes("id: gokifu-compact")), "id 已替换");
  t.ok(report.lines.some((line) => line.includes("name: 'dsh-gokifu-compact/engine'")), "name 已替换");
  t.ok(report.lines.some((line) => line.includes("id: command-compact")), "非目标成员保持不变");
};

tests["R17-04 user-patch：结构化原生成员任一无法安全替换时整条拒绝并报告"] = (t) => {
  const lines = [
    "- id: preset-x",
    "  config:",
    "    plugins:",
    "      - id: compaction-basic",
    "        # 缺 name，无法安全替换",
    "      - id: compaction-basic",
    "        name: '@deepseek-ai/dsh-compaction-basic'",
  ];
  const found = findCompactionPluginMembers(lines);
  t.eq(found.structured, true, "结构化插件列表");
  const report = swapCompactionMemberWithReport(lines);
  t.eq(report.lines, null, "任一原生成员替换失败必须拒绝整条覆盖");
  t.eq(report.unreplaced.length, 1, "报告无法替换的原生成员");
  t.includes(report.unreplaced[0], "compaction-basic", "报告指明未替换成员 id");
};

tests["R17-05 user-patch：清空最后一段托管覆盖后留下合法顶层空数组（含纯注释基底）"] = (t) => {
  const managed = [MANAGED_MARKER, "- id: preset-standard", "  config:", "    id: standard", ""].join("\n");
  const emptyBase = planHomePatch("", managed, { foreignRows: [] });
  t.eq(emptyBase.next.trim(), "[]", "空基底清完必须生成 `[]`，不能是空文件");
  const comments = "# 用户注释必须保留\n# 第二条\n";
  const commentBase = planHomePatch("", comments + managed, { foreignRows: [] });
  t.includes(commentBase.next, "# 用户注释必须保留", "纯注释保留");
  t.eq(commentBase.next.trim().endsWith("[]"), true, "纯注释基底也补顶层空数组");
};

tests["R17-06 foreign-presets：多原生来源后继配置移除压缩时，两者都不得参与最终覆盖"] = (t) => {
  const root = tmpDir("gokifu-r17-foreign-shadow-");
  try {
    const profile = nodePath.join(root, "desktop");
    const nativePatch = (title) => [
      "- id: preset-x",
      "  name: '@deepseek-ai/dsh-agent-preset'",
      "  config:",
      "    id: x",
      `    # ${title}`,
      "    plugins:",
      "      - id: compaction-basic",
      "        name: '@deepseek-ai/dsh-compaction-basic'",
      "",
    ].join("\n");
    const removedPatch = [
      "- id: preset-x",
      "  name: '@deepseek-ai/dsh-agent-preset'",
      "  config:",
      "    id: x",
      "    plugins: []",
      "",
    ].join("\n");
    const mk = (name, text) => {
      const dir = nodePath.join(profile, "node_modules", name);
      nodeFs.mkdirSync(dir, { recursive: true });
      nodeFs.writeFileSync(nodePath.join(dir, "package.json"), JSON.stringify({ name, dsh: { bundle: { patch: "./cordis.patch.yml" } } }), "utf8");
      nodeFs.writeFileSync(nodePath.join(dir, "cordis.patch.yml"), text, "utf8");
    };
    mk("bundle-a", nativePatch("A"));
    mk("bundle-b", nativePatch("B"));
    mk("bundle-c", removedPatch);

    const withRemoved = scanForeignPresetSourcesDetailed(profile, { activeBundles: ["bundle-a", "bundle-b", "bundle-c"] });
    t.eq(withRemoved.complete, true, "扫描完整");
    const targets = withRemoved.sources.filter((s) => s.id === "preset-x");
    t.eq(targets.length, 2, "A/B 两个原生来源都被扫描");
    t.eq(targets.every((s) => s.shadowedByLater === true), true, "最终配置 C 移除压缩后 A/B 都标记为被后置覆盖");
    t.eq(selectForeignPresets("all", withRemoved.sources).selected.some((s) => s.id === "preset-x"), false, "最终覆盖不得再包含旧原生来源");

    const onlyNative = scanForeignPresetSourcesDetailed(profile, { activeBundles: ["bundle-a", "bundle-b"] });
    const nativeSources = onlyNative.sources.filter((s) => s.id === "preset-x");
    t.eq(nativeSources.some((s) => s.shadowedByLater === true), false, "只有 A/B 时不得互相遮蔽");
    const picked = selectForeignPresets("all", onlyNative.sources);
    t.eq(picked.ambiguous.includes("preset-x"), true, "A/B 仍是需要拒绝消歧的同 ID 多原生来源");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["R17-07 foreign-presets：成员注释分隔 id/name 时仍整体替换，缺安全替换的成员则整条拒绝"] = (t) => {
  const okText = [
    "- id: preset-x",
    "  config:",
    "    plugins:",
    "      - id: compaction-basic",
    "        # 注释隔开 id 与 name",
    "        name: '@deepseek-ai/dsh-compaction-basic'",
    "      - id: compaction-basic",
    "        name: '@deepseek-ai/dsh-compaction-basic'",
    "",
  ].join("\n");
  const ok = swapCompactionWithReport(okText);
  t.ok(ok.text !== null, "非物理相邻但字段位置可定位的成员可替换");
  t.eq((ok.text.match(/id: gokifu-compact/g) ?? []).length, 2, "两个原生成员全部替换");
  t.eq(ok.text.includes("id: compaction-basic"), false, "不残留只换一半的原生成员");

  const badText = [
    "- id: preset-x",
    "  config:",
    "    plugins:",
    "      - id: compaction-basic",
    "        # name 缺失",
    "      - id: compaction-basic",
    "        name: '@deepseek-ai/dsh-compaction-basic'",
    "",
  ].join("\n");
  const bad = swapCompactionWithReport(badText);
  t.eq(bad.text, null, "有原生成员无法安全替换时整条拒绝");
  t.eq(bad.unreplaced.length, 1, "报告未替换成员");
};

tests["R17-08 doctor：GOkifu 共存检测不再用宽泛 includes('gokifu')"] = (t) => {
  const src = nodeFs.readFileSync(nodePath.join(ROOT, "scripts", "doctor.mjs"), "utf8");
  t.eq(src.includes('String(name).includes("gokifu")'), false, "不得把 gokifu-theme 等无关名称当成本插件");
  t.includes(src, '/(^|[/@])dsh-gokifu-compact$/i', "只匹配精确包名或 scoped 精确包名");
  const home = tmpDir("gokifu-r17-coexist-");
  const runCoexist = (bundles) => {
    const prof = nodePath.join(home, "profiles", "desktop");
    nodeFs.mkdirSync(prof, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(prof, "package.json"), JSON.stringify({ name: "fixture-desktop", dsh: { profile: { bundles } } }, null, 2), "utf8");
    const out = spawnSync(process.execPath, [nodePath.join(ROOT, "scripts", "doctor.mjs"), "--json"], { cwd: ROOT, env: { ...process.env, DSH_HOME: home }, encoding: "utf8" });
    const parsed = JSON.parse(out.stdout);
    const checks = parsed.checks ?? parsed.results ?? parsed;
    return (Array.isArray(checks) ? checks : []).find((row) => String(row?.name ?? "").includes("压缩后端共存"));
  };
  try {
    const themeRow = runCoexist(["gokifu-theme", "billion-context"]);
    t.eq(themeRow?.status, "ok", `gokifu-theme 不是本插件，不得报共存：${JSON.stringify(themeRow)}`);
    t.eq(String(themeRow?.detail ?? "").includes("billion-context —— 它们与棋谱压缩"), false, "控制组不得点名 billion-context 同装");
    const realRow = runCoexist(["dsh-gokifu-compact", "billion-context"]);
    t.eq(realRow?.status, "warn", `换成实际包名后必须报共存：${JSON.stringify(realRow)}`);
    t.includes(String(realRow?.detail ?? ""), "billion-context", "真实共存要显式点名竞争后端");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["R17-09 kifu-persist：截断状态标记持久化，重载后 tree 清理仍保留缺失历史节点文档，显式恢复后才解除"] = (t) => {
  const root = tmpDir("gokifu-r17-history-marker-");
  try {
    const store = createPersistStore({ port: nodeFs, root });
    const g = createGraph({ sessionId: "fixture-r17-history", cwd: "/tmp" });
    addUserNode(g, { seq: 1, text: "起点" });
    addAgentNode(g, { seq: 2, text: "已落盘" });
    const first = store.flush({ id: "fixture-r17-history" }, g, { tree: true, full: true });
    t.eq(first.ok, true, "基线首次落盘");
    const p = sessionPaths(root, "fixture-r17-history");
    const orphanDoc = nodePath.join(p.nodesDir, "n99.md");
    nodeFs.mkdirSync(p.nodesDir, { recursive: true });
    nodeFs.writeFileSync(orphanDoc, "历史可能缺失的节点文档\n", "utf8");
    nodeFs.writeFileSync(p.deltaFile, "deadbeef\t000000\t{\"v\":1", "utf8");

    const bad = store.load({ id: "fixture-r17-history", cwd: "/tmp" });
    t.eq(bad.incomplete, true, "坏尾加载必须标不完整");
    t.eq(nodeFs.existsSync(p.historyIncompleteFile), true, "截断/隔离前必须持久化不完整标记");

    const reloadedStore = createPersistStore({ port: nodeFs, root });
    const reloaded = reloadedStore.load({ id: "fixture-r17-history", cwd: "/tmp" });
    t.eq(reloaded.incomplete, true, "重载后仍从持久化标记恢复不完整状态");
    const kept = reloadedStore.flush({ id: "fixture-r17-history" }, reloaded.graph, { tree: true });
    t.eq(kept.ok, true, "不完整图允许安全落盘");
    t.eq(nodeFs.existsSync(orphanDoc), true, "历史未补回前 tree 清理不得删除缺失历史节点文档");

    reloadedStore.clearHistoryTruncated("fixture-r17-history", reloaded.graph);
    const cleared = reloadedStore.flush({ id: "fixture-r17-history" }, reloaded.graph, { tree: true });
    t.eq(cleared.ok, true, "解除保护后落盘成功");
    t.eq(nodeFs.existsSync(p.historyIncompleteFile), false, "修复基线替换成功后删除持久化不完整标记");
    t.eq(nodeFs.existsSync(orphanDoc), true, "基线提交前的本轮清理仍受保护，不提前删缺失历史节点文档");
    const clearedAgain = reloadedStore.flush({ id: "fixture-r17-history" }, reloaded.graph, { tree: true });
    t.eq(clearedAgain.ok, true, "后续 tree 落盘成功");
    t.eq(nodeFs.existsSync(orphanDoc), false, "实际恢复并解除保护后才允许在后续清理中删除节点文档");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["R17-10 fold-quality：URL: 标签紧贴地址只保护标签后的 URL，不误删内部 id"] = (t) => {
  const input = "参考 URL:https://example.com/n123 以及 n9999";
  const g = createGraph({ sessionId: "fixture-r17-quality", cwd: "/tmp" });
  addAgentNode(g, { seq: 1, text: "已知" });
  const out = sanitizeSummaryIds(input, g, { start: 1, end: 1 }).text;
  t.includes(out, "https://example.com/n123", "标签后的 URL（含 n123）完整保留");
  t.eq(out.includes("n9999"), false, "未知独立 id 仍按规则清除");
};

tests["R17-11 zstd-log：尾部损坏字节前未换行的有效 JSON 不得在 EOF 被提交"] = (t) => {
  if (typeof nodeZlib.zstdCompressSync !== "function") { t.skip("当前 Node 无 zstd"); return; }
  const home = tmpDir("gokifu-r17-zstd-");
  try {
    const file = nodePath.join(home, "sessions", "p", "r17", "session.v4.jsonl.zstd");
    nodeFs.mkdirSync(nodePath.dirname(file), { recursive: true });
    const noNewline = nodeZlib.zstdCompressSync(Buffer.from(JSON.stringify({ type: "user/message", seq: 1 }), "utf8"));
    const skippable = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 0, 0, 0, 0]);
    nodeFs.writeFileSync(file, Buffer.concat([noNewline, Buffer.from("XXXX", "utf8"), skippable]));
    const events = [];
    const stats = streamSessionEvents(file, (event) => events.push(event));
    t.ok(stats.badFrames >= 1, "损坏字节计入 badFrames");
    t.eq(events.length, 0, "损坏间隔后的 EOF 不得提交未换行的旧 carry 记录");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["R17-12 ui：foreignPresets 多行 flow 列表可跳过注释闭合且元素完整"] = (t) => {
  const root = tmpDir("gokifu-r17-flow-");
  try {
    const dir = nodePath.join(root, "profiles", "desktop");
    nodeFs.mkdirSync(dir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(dir, "package.json"), JSON.stringify({ dsh: { profile: { bundles: [] } } }), "utf8");
    nodeFs.writeFileSync(nodePath.join(dir, "cordis.patch.yml"), [
      "- id: gokifu-compact",
      "  name: 'dsh-gokifu-compact/engine'",
      "  config:",
      "    foreignPresets: [preset-one, # 行内注释",
      "      preset-two",
      "    ]",
      "",
    ].join("\n"), "utf8");
    const spec = readForeignPresetsSpec(root, "desktop");
    t.includes(spec, "preset-one", "第一项保留");
    t.includes(spec, "preset-two", "跨行第二项保留");
    t.eq(spec.includes("#"), false, "注释不得混入配置值");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

function makeLivePresetHome() {
  const home = tmpDir("gokifu-r17-ui-save-");
  const liveDir = nodePath.join(home, "preset-bundles", "personal-assistant");
  nodeFs.mkdirSync(liveDir, { recursive: true });
  nodeFs.mkdirSync(nodePath.join(home, "profiles", "desktop"), { recursive: true });
  nodeFs.writeFileSync(nodePath.join(home, "profiles", "desktop", "package.json"), JSON.stringify({ name: "desktop", dependencies: {} }), "utf8");
  const live = nodePath.join(liveDir, "cordis.patch.yml");
  const liveText = renderEngineBlock({ auto: true, maxTokens: 8192 }) + "\n- id: command-compact\n  name: '@deepseek-ai/dsh-compact-command'\n";
  nodeFs.writeFileSync(live, liveText, "utf8");
  return { home, live, liveText };
}

tests["R17-13 ui：连续保存保留原始实时基线，不把旧暂存摘要刷成 liveSha；实时变化则拒绝"] = (t) => {
  const { home, live, liveText } = makeLivePresetHome();
  try {
    saveConfig({ maxTokens: "4096" }, { home });
    const meta1 = JSON.parse(nodeFs.readFileSync(`${live}.pending.meta.json`, "utf8"));
    t.eq(meta1.liveSha256, sha256(liveText), "首次暂存绑定原始实时摘要");
    const pending1 = nodeFs.readFileSync(`${live}.pending`, "utf8");
    t.eq(meta1.pendingSha256, sha256(pending1), "首次暂存正文摘要");

    saveConfig({ maxTokens: "2048" }, { home });
    const meta2 = JSON.parse(nodeFs.readFileSync(`${live}.pending.meta.json`, "utf8"));
    const pending2 = nodeFs.readFileSync(`${live}.pending`, "utf8");
    t.eq(meta2.liveSha256, sha256(liveText), "第二次保存仍沿用原始实时摘要，而非第一次暂存摘要");
    t.eq(meta2.liveSha256 === sha256(pending1), false, "liveSha 不得被错误刷新为旧暂存摘要");
    t.eq(meta2.pendingSha256, sha256(pending2), "新暂存摘要正确");
    t.includes(pending2, "maxTokens: 2048", "第二次编辑基于暂存并写入新值");

    const changedLive = liveText.replace("maxTokens: 8192", "maxTokens: 9999");
    nodeFs.writeFileSync(live, changedLive, "utf8");
    let err = null;
    try { saveConfig({ maxTokens: "1024" }, { home }); } catch (error) { err = error; }
    t.ok(err !== null, "实时文件变化后拒绝继续保存旧暂存");
    t.includes(String(err?.message ?? ""), "实时 preset 已在首次暂存后发生变化", "错误明确说明实时基线变化");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["R17-14 ui/apply：元数据发布失败留下的无 meta 暂存不可被应用端当旧格式接受"] = (t) => {
  const { home, live } = makeLivePresetHome();
  const originalRename = nodeFs.renameSync;
  try {
    let failed = false;
    let pendingPublished = false;
    nodeFs.renameSync = function injectMetaRenameFailure(from, to) {
      const target = String(to);
      if (target === `${live}.pending`) {
        const result = originalRename.call(this, from, to);
        pendingPublished = nodeFs.existsSync(target);
        return result;
      }
      if (!failed && target.endsWith(".pending.meta.json")) {
        failed = true;
        t.eq(pendingPublished, true, "失败发生在 pending 正文已发布到最终路径之后");
        const error = new Error("injected meta rename failure"); error.code = "EIO"; throw error;
      }
      return originalRename.call(this, from, to);
    };
    let err = null;
    try { saveConfig({ maxTokens: "4096" }, { home }); } catch (error) { err = error; }
    nodeFs.renameSync = originalRename;
    t.ok(err !== null, "元数据发布失败时保存必须报错");
    t.includes(String(err?.message ?? ""), "injected meta rename failure", "saveConfig 返回注入的底层错误");
    t.eq(pendingPublished, true, "正文确实先发布到最终路径，再在 meta 发布处失败");
    t.eq(nodeFs.existsSync(`${live}.pending`), false, "发布事务回滚后不得留下半份无 meta 的新暂存");
    t.eq(nodeFs.existsSync(`${live}.pending.meta.json`), false, "基线元数据确实未发布");
    const missingMetaPending = renderEngineBlock({ maxTokens: 4096 });
    const check = validatePendingImported(live, missingMetaPending);
    t.eq(check.ok, false, "应用端必须拒绝无基线记录的旧暂存");
    t.includes(String(check.reason), "缺少基线记录", "明确报告未提交或旧版暂存缺少基线记录");
  } finally {
    nodeFs.renameSync = originalRename;
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

import { validatePending as validatePendingImported } from "../scripts/apply-pending-preset.mjs";

