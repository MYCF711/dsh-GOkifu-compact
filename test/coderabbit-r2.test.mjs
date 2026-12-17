/**
 * coderabbit-r2.test.mjs —— 第二轮 CodeRabbit 审查（review 6372499854）修复的回归钉子。
 * 纯函数 / 临时目录 / 假 fs port，不启动 DSH、不访问网络。
 */
import nodeFs from "node:fs";
import nodePath from "node:path";
import nodeOs from "node:os";
import zlib from "node:zlib";

import {
  buildOverrideRow, buildOverrideRows, extractPresetBlocks, listBundlePatchFiles,
  swapCompaction, hasExternalAnchorReference,
} from "../src/rooms/foreign-presets.mjs";
import {
  acquireHomePatchLock, extractForeignRows, planHomePatch, profileExistsUnderHome, swapCompactionMember,
} from "../src/rooms/user-patch.mjs";
import { parseEngineBlock } from "../src/rooms/preset-format.mjs";
import { sanitizeSummaryIds } from "../src/rooms/fold-quality.mjs";
import { createFsPort, createPersistStore, sessionPaths } from "../src/rooms/kifu-persist.mjs";
import { decodeMultiFrameZstd, sessionLogMatchesId } from "../src/rooms/zstd-log.mjs";
import { saveConfig, findPresetFilesDetailed } from "../src/ui.mjs";
import {
  addAgentNode, createGraph,
} from "./graph-fixtures.mjs";

function tmpDir(prefix) {
  return nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), prefix));
}

const GOOD_BLOCK = (id = "preset-good", indent = 0) => [
  `${" ".repeat(indent)}- id: ${id}`,
  `${" ".repeat(indent)}  config:`,
  `${" ".repeat(indent + 4)}plugins:`,
  `${" ".repeat(indent + 6)}- id: compaction-basic`,
  `${" ".repeat(indent + 8)}name: '@deepseek-ai/dsh-compaction-basic'`,
];

export const tests = {};

tests["CR2-01 embedded preset 换引擎：带引号/行尾注释的 compaction id/name 保留注释且要求同级成员"] = (t) => {
  const source = [
    "- insert:",
    "    - id: \"preset-quoted\" # 块尾注释",
    "      config:",
    "        plugins:",
    "          - id: \"compaction-basic\" # keep-id",
    "            name: \"@deepseek-ai/dsh-compaction-basic\" # keep-name",
    "",
  ].join("\n");
  const blocks = extractPresetBlocks(source);
  t.eq(blocks.length, 1, "应识别引号 ID 的 preset 条目");
  t.eq(blocks[0].id, "preset-quoted", "引号 ID 解析为真实 ID");
  const row = buildOverrideRow(blocks[0]);
  t.ok(row !== null, "引号/注释的 compaction 成员仍可替换");
  t.includes(row.text, "- id: gokifu-compact # keep-id", "保留 id 行注释");
  t.includes(row.text, "name: 'dsh-gokifu-compact/engine' # keep-name", "保留 name 行注释");
  // 缩进不一致的两行不是同一成员，不能误配
  const wrong = [
    "- id: preset-wrong",
    "  config:",
    "    plugins:",
    "      - id: 'compaction-basic'",
    "          name: '@deepseek-ai/dsh-compaction-basic'",
  ].join("\n");
  t.eq(swapCompaction(wrong), null, "id/name 缩进不是 +2 的不同成员必须拒绝替换");
};

tests["CR2-02 块标量/外部锚点：伪 preset 与引用外部锚点的覆盖行不得被抽取/迁移"] = (t) => {
  const source = [
    "- id: preset-real",
    "  config:",
    "    notes: |-",
    "      - id: 'preset-fake'",
    "        name: 'x'",
    "# 顶格注释不截断当前块",
    "    plugins:",
    "      - id: 'compaction-basic'",
    "        name: '@deepseek-ai/dsh-compaction-basic'",
    "",
  ].join("\n");
  const blocks = extractPresetBlocks(source);
  t.eq(blocks.map((b) => b.id), ["preset-real"], "块标量示例不得被识别为独立 preset，顶格注释不截断块");
  const anchorBlock = [
    "- id: preset-anchor",
    "  config:",
    "    plugins:",
    "      - id: compaction-basic",
    "        name: '@deepseek-ai/dsh-compaction-basic'",
    "        extra: *shared",
  ].join("\n");
  t.eq(hasExternalAnchorReference(anchorBlock), true, "引用块外锚点必须检出");
  const block = { id: "preset-anchor", indent: 0, text: anchorBlock, lines: anchorBlock.split("\n") };
  t.eq(buildOverrideRow(block), null, "外部锚点块不得独立迁移");
  const built = buildOverrideRows([{ pkg: "p", file: "f", ...block }]);
  t.eq(built.rows.length, 0, "构建覆盖行时跳过外部锚点块");
  t.includes(built.skipped[0]?.reason ?? "", "锚点", "跳过原因说明锚点");
};

tests["CR2-03 bundle patch 清单严格按 package.json dsh.bundle.patch 声明顺序"] = (t) => {
  const dir = tmpDir("gokifu-cr2-manifest-");
  try {
    t.eq(listBundlePatchFiles(dir, () => {}).length, 0, "缺 package.json 不猜文件");
    nodeFs.mkdirSync(nodePath.join(dir, "presets"), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(dir, "presets", "b.yml"), "b\n");
    nodeFs.writeFileSync(nodePath.join(dir, "a.yml"), "a\n");
    nodeFs.writeFileSync(nodePath.join(dir, "package.json"), JSON.stringify({ name: "p" }));
    const errs = [];
    t.eq(listBundlePatchFiles(dir, (m) => errs.push(m)).length, 0, "未声明 dsh.bundle.patch 不得自动枚举");
    t.eq(errs.length, 0, "未声明 patch 按 DSH 0.3 语义视为空列表，不报错/不阻止接管");
    nodeFs.writeFileSync(nodePath.join(dir, "package.json"), JSON.stringify({ name: "p", dsh: { bundle: { patch: 42 } } }));
    const badErrs = [];
    t.eq(listBundlePatchFiles(dir, (m) => badErrs.push(m)).length, 0);
    t.includes(badErrs[0] ?? "", "必须是文件路径或路径数组", "声明类型错误仍必须报告");
    nodeFs.writeFileSync(nodePath.join(dir, "package.json"), JSON.stringify({ name: "p", dsh: { bundle: { patch: ["presets/b.yml", "a.yml"] } } }));
    t.eq(listBundlePatchFiles(dir).map((f) => nodePath.basename(f)), ["b.yml", "a.yml"], "按声明顺序返回");
  } finally {
    nodeFs.rmSync(dir, { recursive: true, force: true });
  }
};

tests["CR2-04 用户层冲突按解析后 ID 过滤引号定义；根布局不受支持时不写坏 YAML"] = (t) => {
  const profilePatch = [
    "- id: 'preset-ops-ptc'",
    "  config:",
    "    plugins:",
    "      - id: compaction-basic",
    "        name: dsh-compaction-basic",
  ].join("\n");
  const extra = {
    foreignRows: [
      { id: "preset-ops-ptc", text: "- id: preset-ops-ptc\n  config: {}" },
      { id: "preset-hub", text: "- id: preset-hub\n  config: {}" },
    ],
  };
  const plan = planHomePatch(profilePatch, "", extra);
  t.eq(plan.next.includes("preset-ops-ptc"), false, "带引号的用户层同 ID 必须阻止第三方默认块写入");
  t.includes(plan.next, "preset-hub", "无关第三方 preset 仍应写入");
  const mapLayout = planHomePatch(profilePatch, "config: {}\n", { foreignRows: [{ id: "preset-hub", text: "- id: preset-hub\n  config: {}" }] });
  t.ok(typeof mapLayout.layoutError === "string", "home 根为 map 时必须报 layoutError");
  const docMap = planHomePatch(profilePatch, "---\nconfig: {}\n", { foreignRows: [{ id: "preset-hub", text: "- id: preset-hub\n  config: {}" }] });
  t.ok(typeof docMap.layoutError === "string", "文档标记后是顶层映射也必须拒绝，不能拼成序列+映射非法 YAML");
  const seqMap = planHomePatch(profilePatch, "- id: preset-old\n  config: {}\nconfig: {}\n", { foreignRows: [{ id: "preset-hub", text: "- id: preset-hub\n  config: {}" }] });
  t.ok(typeof seqMap.layoutError === "string", "已有序列后的顶格映射行必须拒绝");
  const docEmpty = planHomePatch(profilePatch, "---\n  []\n", { foreignRows: [{ id: "preset-hub", text: "- id: preset-hub\n  config: {}" }] });
  t.eq(docEmpty.layoutError, undefined, "文档头后的缩进空列表应识别为根节点并替换");
  t.ok(docEmpty.next.startsWith("---\n"), "文档头保留");
  t.eq(/^\s*\[\]\s*$/m.test(docEmpty.next), false, "空列表被替换而非在后面拼第二根");
  t.includes(docEmpty.next, "- id: preset-hub");
  const comments = planHomePatch(profilePatch, "# 注释\n[]\n", { foreignRows: [{ id: "preset-hub", text: "- id: preset-hub\n  config: {}" }] })
  t.eq(comments.layoutError, undefined, "带注释的空列表是合法根布局");
  t.eq(comments.next.includes("[]"), false, "追加托管条目前必须移除空 flow list，避免生成非法 YAML");
  t.includes(comments.next, "# 注释", "空列表前的注释保留");
  // swapCompactionMember 对带引号/注释的成员
  const swapped = swapCompactionMember([
    "  - id: 'compaction-basic' # c1",
    "    name: \"@deepseek-ai/dsh-compaction-basic\" # c2",
  ]);
  t.includes(swapped[0], "- id: gokifu-compact # c1");
  t.includes(swapped[1], "name: 'dsh-gokifu-compact/engine' # c2");
  // profileExistsUnderHome 与 runtime 唯一名称校验一致
  const home = tmpDir("gokifu-cr2-profile-");
  try {
    nodeFs.mkdirSync(nodePath.join(home, "profiles", "ops..web"), { recursive: true });
    t.eq(profileExistsUnderHome(home, "ops..web"), true, "ops..web 合法且目录存在时必须认为存在");
    t.eq(profileExistsUnderHome(home, ".."), false, "独立 .. 必须拒绝");
    t.eq(profileExistsUnderHome(home, "a/b"), false, "路径分隔符必须拒绝");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["CR2-05 preset-format 解析引号/转义；内联或嵌套 config 报 configError 拒绝保存"] = (t) => {
  const quoted = parseEngineBlock([
    "  # 块前注释",
    "  - id: \"gokifu-compact\" # 行尾注释",
    "    config: # 配置",
    "      maxTokens: 4096 # 数字",
    "      summarizationProvider: 'it''s'",
    "      summarizationModel: " + "\"a\\nb" + String.fromCharCode(92) + "u4e2d\"",
    "      foreignPresets: []",
  ].join("\n"));
  t.eq(quoted.configError, undefined, `应成功解析：${quoted.configError}`);
  t.eq(quoted.config.maxTokens, 4096);
  t.eq(quoted.config.summarizationProvider, "it's");
  t.eq(quoted.config.summarizationModel, "a\nb中");
  t.eq(quoted.config.foreignPresets, "");
  const inline = parseEngineBlock("- id: gokifu-compact\n  config: { maxTokens: 4096 }\n");
  t.ok(String(inline.configError).includes("内联"), "内联 config 无法安全 round-trip，必须报 configError");
  const nested = parseEngineBlock("- id: gokifu-compact\n  config:\n    nested:\n      x: 1\n");
  t.ok(String(nested.configError).includes("嵌套"), "嵌套 config 必须报 configError");
  const blockScalar = parseEngineBlock("- id: gokifu-compact\n  config:\n    text: |\n      hello\n");
  t.ok(String(blockScalar.configError).includes("块标量"), "块标量 config 必须报 configError");
};

tests["CR2-06 sanitizeSummaryIds 不篡改 URL/URI 内的 n123/e456，只抹未知/未来棋谱 id"] = (t) => {
  const graph = createGraph({ sessionId: "s1", cwd: "/tmp" });
  graph.nodes = {
    n1: { id: "n1", kind: "user", seq: 1, text: "目标", constraints: [] },
    n2: { id: "n2", kind: "agent", seq: 2, text: "答案", constraints: [] },
    n3: { id: "n3", kind: "agent", seq: 9, text: "未来节点", constraints: [] },
  };
  graph.order = ["n1", "n2", "n3"];
  graph.edges = {};
  const result = sanitizeSummaryIds("见 https://example.com/n123/e456 以及 n1、n2、n3、n999 与 e77", graph, { start: 1, end: 2 });
  t.eq(result.text, "见 https://example.com/n123/e456 以及 n1、n2、n?、n? 与 e?", "整段输出：URL 原样保留，范围内 n1/n2 保留，范围外 n3 与未知 n999/e77 替换");
  t.eq(result.removed.includes("n123"), false, "URL 内 n123 不计入移除列表");
  t.eq(result.removed.includes("n1"), false, "有效 n1 不计入移除");
  t.eq(result.removed.includes("n3"), true, "已知但超出范围的 n3 计入移除");
  t.eq(result.removed.includes("n999"), true, "未知 n999 计入移除");
};

tests["CR2-07 persist：未成功读到的 delta 禁止覆盖基线；恢复后合并 dirty 再全量提交"] = (t) => {
  const root = tmpDir("gokifu-cr2-persist-");
  try {
    const real = createFsPort();
    let failDelta = false;
    const port = {
      ...real,
      readFileSync(p, enc) {
        if (failDelta && String(p).endsWith("delta.jsonl")) {
          const error = new Error("injected-EIO-delta");
          error.code = "EIO";
          throw error;
        }
        return real.readFileSync(p, enc);
      },
    };
    const store = createPersistStore({ port, root });
    const sid = "S1";
    const paths = sessionPaths(root, sid);
    const g = createGraph({ sessionId: sid, cwd: "/tmp" });
    addAgentNode(g, { seq: 1, text: "hello", ts: 1 });
    t.eq(store.flush({ id: sid }, g, { full: true }).ok, true, "先写基线");
    const baselineBefore = nodeFs.readFileSync(paths.graphFile, "utf8");
    // 让磁盘出现有效 delta（新增一条节点后增量写）
    addAgentNode(g, { seq: 2, text: "world", ts: 2 });
    t.eq(store.flush({ id: sid }, g, {}).ok, true, "写一条 delta");
    failDelta = true;
    const loaded = store.load({ id: sid }, { withIndex: false });
    t.eq(loaded.deltaUnreadable, true, "delta 读失败必须暴露 deltaUnreadable");
    t.eq(store.isDeltaUnreadable(sid, loaded.graph), true, "store 按图对象标记 delta 不可读");
    const baselineMid = nodeFs.readFileSync(paths.graphFile, "utf8");
    loaded.graph.historyPending = 3;
    const blocked = store.flush({ id: sid }, loaded.graph, {});
    t.eq(blocked.ok, false, "delta 未恢复可读前禁止写盘");
    t.eq(blocked.deltaUnreadable, true, "失败结果保留 deltaUnreadable 标记");
    t.eq(nodeFs.readFileSync(paths.graphFile, "utf8"), baselineMid, "拒绝写盘时不得改动基线");
    failDelta = false;
    loaded.graph.historyPending = 3;
    const recovered = store.flush({ id: sid }, loaded.graph, {});
    t.eq(recovered.ok, true, `delta 恢复可读后应合并提交：${JSON.stringify(recovered)}`);
    t.eq(store.isDeltaUnreadable(sid, loaded.graph), false, "恢复成功后清除图对象的不可读标记");
    const finalGraph = JSON.parse(nodeFs.readFileSync(paths.graphFile, "utf8"));
    t.eq(finalGraph.nodes.n2?.seq, 2, "恢复时必须合并磁盘 delta 中的节点");
    t.eq(finalGraph.historyPending, 3, "恢复后本地标量 historyPending 仍为 3");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["CR2-08 zstd：缺 decompress API 按 unsupported 返回不算坏帧；每个 session 头都必须匹配"] = (t) => {
  const saved = zlib.zstdDecompressSync;
  let unsupported;
  try {
    delete zlib.zstdDecompressSync;
    unsupported = decodeMultiFrameZstd(Buffer.from("not-zstd"));
  } finally {
    zlib.zstdDecompressSync = saved;
  }
  t.eq(unsupported.unsupported, true, "Node 20 缺失 zstd API 应标 unsupported");
  t.eq(unsupported.badFrames, 0, "unsupported 不得计为坏帧");
  t.eq(unsupported.hasZstd, false);
  const sid = "S9";
  t.eq(sessionLogMatchesId([{ type: "session", id: sid }], sid), true, "单个匹配 session 头通过");
  t.eq(sessionLogMatchesId([], sid), false, "没有 session 头不得通过");
  t.eq(sessionLogMatchesId([{ type: "session", id: sid }, { type: "session", id: "other" }], sid), false, "第二个不匹配 session 头必须拒绝整份日志");
  t.eq(sessionLogMatchesId([{ type: "session", id: "other" }, { type: "session", id: sid }], sid), false, "首个不匹配也必须拒绝");
};

tests["CR2-09 UI 保存：内联 config 报错不写 pending；两个 profile 共享物理 preset 时拒绝保存"] = (t) => {
  const home = tmpDir("gokifu-cr2-ui-");
  try {
    const desktopDir = nodePath.join(home, "profiles", "desktop");
    const webDir = nodePath.join(home, "profiles", "web");
    const bundle = "shared-bundle";
    nodeFs.mkdirSync(nodePath.join(desktopDir, "node_modules", bundle), { recursive: true });
    nodeFs.mkdirSync(nodePath.join(webDir, "node_modules"), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(desktopDir, "node_modules", bundle, "package.json"), JSON.stringify({ name: bundle, dsh: { bundle: { patch: "./cordis.patch.yml" } } }));
    nodeFs.writeFileSync(nodePath.join(desktopDir, "package.json"), JSON.stringify({ dsh: { profile: { bundles: [bundle] } } }));
    nodeFs.writeFileSync(nodePath.join(webDir, "package.json"), JSON.stringify({ dsh: { profile: { bundles: [bundle] } } }));
    const preset = nodePath.join(desktopDir, "node_modules", bundle, "cordis.patch.yml");
    const goodPreset = [
      "- insert:",
      "    - id: preset-shared",
      "      name: '@deepseek-ai/dsh-agent-preset'",
      "      config:",
      "        id: shared",
      "        plugins:",
      "          - id: gokifu-compact",
      "            name: 'dsh-gokifu-compact/engine'",
      "            config:",
      "              maxTokens: 8192",
      "",
    ].join("\n");
    nodeFs.writeFileSync(preset, goodPreset);
    const inlinePreset = goodPreset.replace("            config:\n              maxTokens: 8192", "            config: { maxTokens: 8192 }").replace("              maxTokens: 8192", "");
    nodeFs.writeFileSync(preset, inlinePreset);
    let inlineError = null;
    try { saveConfig({ maxTokens: "4096" }, { home, profile: "desktop" }); } catch (error) { inlineError = error; }
    t.ok(inlineError !== null, "内联 config 必须拒绝保存");
    t.includes(String(inlineError?.message ?? ""), "无法安全解析", "错误需说明无法安全解析");
    t.eq(nodeFs.existsSync(`${preset}.pending`), false, "拒绝保存不得留下 pending");
    nodeFs.writeFileSync(preset, goodPreset);
    // web 通过符号链接（Windows 用 junction）共享同一个物理 preset 目录
    nodeFs.symlinkSync(
      nodePath.join(desktopDir, "node_modules", bundle),
      nodePath.join(webDir, "node_modules", bundle),
      process.platform === "win32" ? "junction" : "dir",
    );
    let sharedError = null;
    try { saveConfig({ maxTokens: "4096" }, { home, profile: "desktop" }); } catch (error) { sharedError = error; }
    t.ok(sharedError !== null, "两个 profile 共享同一物理 preset 时必须拒绝保存");
    t.includes(String(sharedError?.message ?? ""), "共享同一物理文件", "错误需说明共享物理目标");
    t.eq(nodeFs.existsSync(`${preset}.pending`), false, "共享冲突不得写 pending");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["CR2-10 UI：旧 preset-bundles 目录读取失败不得静默；显式 foreignPresets 关闭/flow list/内联 config 来源正确"] = async (t) => {
  const { readForeignPresetsSpecInfo, planForeignRows } = await import("../src/ui.mjs");
  const home = tmpDir("gokifu-cr2-presets-");
  try {
    const profileDir = nodePath.join(home, "profiles", "desktop");
    const presetText = [
      "- insert:",
      "    - id: preset-x",
      "      name: '@deepseek-ai/dsh-agent-preset'",
      "      config:",
      "        id: x",
      "        plugins: []",
      "",
    ].join("\n");
    nodeFs.mkdirSync(nodePath.join(home, "preset-bundles"), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(home, "preset-bundles", "not-a-dir"), "x");
    const errs = [];
    const old = nodePath.join(home, "preset-bundles", "old");
    nodeFs.mkdirSync(old, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(old, "cordis.patch.yml"), presetText);
    // 把 preset-bundles 变成普通文件：readdir 应报 ENOTDIR 且 complete=false，而不是当作没有
    nodeFs.rmSync(path_home(home), { recursive: true, force: true });
    function path_home(h) { return nodePath.join(h, "preset-bundles"); }
    nodeFs.writeFileSync(path_home(home), "not-a-directory");
    const detailed = findPresetFilesDetailed(home, "desktop");
    t.eq(detailed.complete, false, "旧 preset-bundles 读成文件必须报不完整");
    t.eq(detailed.errors.length > 0, true, "必须带读取错误");
    nodeFs.rmSync(path_home(home), { force: true });

    const userPatch = nodePath.join(profileDir, "cordis.patch.yml");
    nodeFs.mkdirSync(profileDir, { recursive: true });
    const writePatch = (lines) => nodeFs.writeFileSync(userPatch, `${lines.join("\n")}\n`);
    writePatch([
      "- id: gokifu-compact",
      "  name: 'dsh-gokifu-compact/engine'",
      "  config:",
      "    foreignPresets: []",
    ]);
    let info = readForeignPresetsSpecInfo(home, "desktop");
    t.eq(info.source, "user", "显式空列表仍是用户层配置");
    t.eq(info.value, "", "[] 归一为显式空串");
    // 清单坏掉也不能让显式关闭失效
    nodeFs.writeFileSync(nodePath.join(profileDir, "package.json"), "{bad json");
    const closed = planForeignRows(home, "desktop");
    t.eq(closed.spec, "", "显式关闭优先于坏清单");
    t.eq(closed.planningError, undefined, "显式关闭不因清单坏而保留旧覆盖");
    nodeFs.writeFileSync(nodePath.join(profileDir, "package.json"), JSON.stringify({ dsh: { profile: { bundles: [] } } }));

    writePatch([
      "- id: \"gokifu-compact\" # 注释",
      "  name: 'dsh-gokifu-compact/engine'",
      "  config: { foreignPresets: [preset-a, 'preset-b'] } # 行尾",
    ]);
    info = readForeignPresetsSpecInfo(home, "desktop");
    t.eq(info.source, "user");
    t.eq(info.value, "preset-a,preset-b", "flow list / 引号 / 内联 config 归一为逗号串");

    writePatch([
      "- id: gokifu-compact",
      "  config:",
      "    foreignPresets: 'all'",
    ]);
    info = readForeignPresetsSpecInfo(home, "desktop");
    t.eq(info.value, "all", "带引号字符串值去掉引号");

    writePatch([
      "- id: gokifu-compact",
      "  config:",
      "    foreignPresets: |",
      "      preset-in-block",
    ]);
    info = readForeignPresetsSpecInfo(home, "desktop");
    t.eq(info.error !== null, true, "块标量/无法解析的写法必须报错而非静默回退");
    const broken = planForeignRows(home, "desktop");
    t.includes(broken.planningError ?? "", "无法识别", "规划阶段返回 planningError 保留已有覆盖");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["CR2-11 verify-install：空分段不拉低下界；精确版/不可满足范围与 engines 宿主不匹配均报错"] = async (t) => {
  const { evaluateManifest, rangeExactVersion, rangeIsUnsatisfiable, DSH_PEERS } = await import("./verify-install.mjs");
  t.eq(rangeIsUnsatisfiable(">=0.1.0 <0.1.0 || ^0.2.0"), false, "至少一个非空分段就有解");
  t.eq(rangeIsUnsatisfiable(">=0.2.0 <0.2.0"), true, "空分段并集不可满足");
  t.eq(rangeIsUnsatisfiable(">0.2.0 <0.2.1-0"), true, "独占下界与下一个预发布上界之间没有合法版本");
  t.eq(rangeIsUnsatisfiable(">=0.2.0 <0.2.1-0"), false, "包含下界 0.2.0 时范围非空");
  t.eq(rangeIsUnsatisfiable(">0.2.0-rc.1 <0.2.0-rc.1.1"), false, "预发布独占下界存在最小后继 rc.1.0");
  t.eq(rangeExactVersion(">0.2.0 =0.2.0"), null, "矛盾范围不是精确版");
  t.eq(rangeExactVersion(">=0.2.0 <=0.2.0"), "0.2.0", "等价精确版识别");
  const peerRange = "^0.2.0";
  const manifest = {
    peerDependencies: Object.fromEntries(DSH_PEERS.map((p) => [p, peerRange])),
    engines: { dsh: ">=0.2.0 <0.4.0" },
  };
  const bad = evaluateManifest(manifest, { hostVersion: "0.4.0" });
  t.eq(bad.ok, false, "宿主不满足 engines.dsh 必须失败");
  t.ok(bad.enginesProblems.some((p) => p.includes("不满足宿主 0.4.0")), "enginesProblems 明确记录宿主不匹配");
  const exact = evaluateManifest({
    peerDependencies: Object.fromEntries(DSH_PEERS.map((p) => [p, ">=0.2.0 <=0.2.0"])),
    engines: { dsh: ">=0.2.0 <0.4.0" },
  }, { hostVersion: "0.2.2" });
  t.eq(exact.ok, false, ">=x <=x 等价精确版也必须按精确版拒绝");
  t.ok(exact.rangeProblems.some((p) => p.includes("精确版")), "rangeProblems 说明精确版");
};
