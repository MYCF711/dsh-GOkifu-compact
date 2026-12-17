/**
 * coderabbit-r18-fixes.test.mjs —— Round18（review 6381201976）修复回归。
 * 离线单元测试：只动 os.tmpdir() 下的临时 home。
 */
import nodeFs from "node:fs";
import nodeOs from "node:os";
import nodePath from "node:path";
import { createHash } from "node:crypto";
import { createGraph, addUserNodeId } from "./graph-fixtures.mjs";
import { createPersistStore, sessionPaths } from "../src/rooms/kifu-persist.mjs";
import { observeEvent } from "../src/rooms/keeper.mjs";
import { parseEngineBlock, replaceEngineBlockRaw, renderEngineBlock, rewriteEngineName } from "../src/rooms/preset-format.mjs";
import { extractPresetBlocks, hasExternalAnchorReference, swapCompactionWithReport } from "../src/rooms/foreign-presets.mjs";
import { presetRowsNeedingHomeLayer } from "../src/rooms/user-patch.mjs";
import { findPresetFilesDetailed, inspectPendingPreset, readForeignPresetsSpec, saveConfig } from "../src/ui.mjs";
import { generateBundlePatch } from "../scripts/make-presets-override.mjs";

const tmpDir = (prefix) => nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), prefix));
const sha = (value) => createHash("sha256").update(value, "utf8").digest("hex");
export const tests = {};

const LIVE_ENGINE = (maxTokens) => renderEngineBlock({ auto: true, maxTokens });

tests["R18-01 foreign：六格缩进 insert 子项可提取/替换，嵌套普通 config 示例仍不误收"] = (t) => {
  const nested = [
    "- insert:",
    "      - id: preset-six",
    "        name: '@deepseek-ai/dsh-agent-preset'",
    "        config:",
    "          plugins:",
    "            - id: compaction-basic",
    "              name: '@deepseek-ai/dsh-compaction-basic'",
    "- id: other-plugin",
    "  config:",
    "    examples:",
    "      - insert:",
    "          - id: preset-example",
    "            config: {}",
    "",
  ].join("\n");
  const blocks = extractPresetBlocks(nested);
  t.eq(blocks.map((b) => b.id).join(","), "preset-six", "顶层 insert 的六格缩进直接子项必须识别，嵌套示例不能当条目");
  t.eq(blocks[0].indent, 6, "记录六格起始缩进");
  t.eq(blocks[0].keyIndent, 8, "记录短横后的真实键列");
  const swapped = swapCompactionWithReport(blocks[0].text);
  t.ok(swapped.text !== null, "结构化成员可替换");
  t.includes(swapped.text, "id: gokifu-compact", "真实成员换成棋谱引擎");
  t.eq(blocks[0].text.includes("preset-example"), false, "被提取的块在 dedent 前只包含真实 preset 内容");
  const ordinaryConfigInsert = [
    "plugins:",
    "  - insert:",
    "      - id: preset-example",
    "        name: '@deepseek-ai/dsh-agent-preset'",
    "        config: {}",
    "",
  ].join("\n");
  t.eq(extractPresetBlocks(ordinaryConfigInsert).length, 0, "普通插件配置里的 insert 不是宿主补丁操作，不能提取");
};

tests["R18-02 foreign：块标量正文里的锚点/别名文本不参与真实锚点检查"] = (t) => {
  const bodyOnly = [
    "- id: preset-anchor-demo",
    "  config:",
    "    suffix: |",
    "      example *outer and &inner are literal text",
    "    plugins: []",
  ].join("\n");
  t.eq(hasExternalAnchorReference(bodyOnly), false, "块标量正文里的 *outer / &inner 只是字面文本");
  const internal = [
    "- id: preset-anchor-demo",
    "  config:",
    "    defaults: &local",
    "      a: 1",
    "    use: *local",
  ].join("\n");
  t.eq(hasExternalAnchorReference(internal), false, "块内先定义后引用允许");
  const external = [
    "- id: preset-anchor-demo",
    "  config:",
    "    use: *defined-earlier-outside",
  ].join("\n");
  t.eq(hasExternalAnchorReference(external), true, "引用块外锚点必须识别");
  const replaceable = [
    "- id: preset-anchor-demo",
    "  name: '@deepseek-ai/dsh-agent-preset'",
    "  config:",
    "    plugins:",
    "      - id: compaction-basic",
    "        name: '@deepseek-ai/dsh-compaction-basic'",
    "",
  ].join("\n");
  t.eq(presetRowsNeedingHomeLayer(replaceable).length, 1, "去掉外部引用时可替换成员会生成一条 home 覆盖（对照组）");
  const replaceableWithExternal = replaceable.replace("  config:\n", "  config:\n    use: *defined-earlier-outside\n");
  t.eq(hasExternalAnchorReference(replaceableWithExternal), true, "对照夹具确实引用块外锚点");
  t.eq(presetRowsNeedingHomeLayer(replaceableWithExternal).length, 0, "外部锚点是拒绝复制的唯一原因：有引用时生成零条");
};

tests["R18-03 preset-format：引号 config/id、多行引号 name、CRLF+分隔空行保留"] = (t) => {
  const quoted = [
    "-  'id': 'gokifu-compact'",
    "   \"config\":",
    "     maxTokens: 4096",
  ].join("\n");
  const parsedQuoted = parseEngineBlock(quoted);
  t.eq(parsedQuoted?.configError, undefined, "引号键配置可安全解析");
  t.eq(parsedQuoted?.config.maxTokens, 4096, "读取引号 config 下的配置");

  const oldName = [
    "- id: gokifu-compact",
    '  name: "dsh-gokifu-compact"',
    "  config:",
    "    maxTokens: 4096",
  ].join("\n");
  const rewritten = rewriteEngineName(oldName);
  t.ok(typeof rewritten === "string", "旧包根入口 name 能完整迁移");
  t.includes(rewritten, "name: 'dsh-gokifu-compact/engine'", "换成新入口名");
  const otherMultiline = oldName.replace('name: "dsh-gokifu-compact"', 'name: "other\n    continuation"');
  t.eq(rewriteEngineName(otherMultiline), null, "多行且解码值不是旧根入口的 name 保持不动");

  const block = renderEngineBlock({ maxTokens: 100 });
  const eolBlock = block.replace(/\n/g, "\r\n");
  const source = `${eolBlock}\r\n\r\n- id: command-compact\r\n  name: '@deepseek-ai/dsh-compact-command'\r\n`;
  const parsed = parseEngineBlock(source);
  const next = renderEngineBlock({ maxTokens: 300 }, parsed.indent, parsed.commentLines);
  const out = replaceEngineBlockRaw(source, parsed, next);
  t.ok(out.endsWith("\r\n\r\n- id: command-compact\r\n  name: '@deepseek-ai/dsh-compact-command'\r\n"), "块尾分隔空行与 CRLF 原样保留");
  t.includes(out, "maxTokens: 300", "配置已更新");
};

tests["R18-04 ui：legacy/live-changed 暂存不作为编辑基线，显式确认后可丢弃并从实时重存"] = (t) => {
  const home = tmpDir("gokifu-r18-pending-");
  try {
    const liveDir = nodePath.join(home, "preset-bundles", "personal-assistant");
    nodeFs.mkdirSync(liveDir, { recursive: true });
    nodeFs.mkdirSync(nodePath.join(home, "profiles", "desktop"), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(home, "profiles", "desktop", "package.json"), JSON.stringify({ name: "desktop" }), "utf8");
    const live = nodePath.join(liveDir, "cordis.patch.yml");
    const liveText = LIVE_ENGINE(8192) + "\n- id: command-compact\n  name: '@deepseek-ai/dsh-compact-command'\n";
    nodeFs.writeFileSync(live, liveText, "utf8");
    nodeFs.writeFileSync(`${live}.pending`, LIVE_ENGINE(1111), "utf8");
    const inspected = inspectPendingPreset(live);
    t.eq(inspected.pendingState.state, "legacy", "无 meta 的暂存被识别为 legacy");
    t.eq(inspected.text, liveText, "legacy 暂存不得遮蔽实时编辑基线");
    let err = null;
    try { saveConfig({ maxTokens: 4096 }, { home }); } catch (error) { err = error; }
    t.eq(err?.code, "pending-legacy", "默认保存明确阻止并要求确认");
    t.eq(err?.canReloadLive, true, "错误携带可重载标志");
    t.ok(typeof err?.pendingRecoveryVersion === "string" && err.pendingRecoveryVersion.length > 0, "错误携带暂存恢复版本令牌");
    t.eq(nodeFs.readFileSync(`${live}.pending`, "utf8"), LIVE_ENGINE(1111), "未确认时旧暂存保持原样");
    let missingErr = null;
    try { saveConfig({ maxTokens: 4096 }, { home, pendingRecovery: "reload-live" }); } catch (error) { missingErr = error; }
    t.eq(missingErr?.code, "pending-recovery-version-required", "缺少版本令牌的确认必须拒绝");
    t.eq(missingErr?.pendingRecoveryVersion, err.pendingRecoveryVersion, "拒绝时返回当前暂存版本令牌");

    const saved = saveConfig({ maxTokens: 4096 }, { home, pendingRecovery: "reload-live", pendingRecoveryVersion: err.pendingRecoveryVersion });
    t.eq(JSON.stringify(saved.discardedPending), JSON.stringify([`${live}.pending`]), "报告弃用的旧暂存");
    const pendingAfter = nodeFs.readFileSync(`${live}.pending`, "utf8");
    t.includes(pendingAfter, "maxTokens: 4096", "基于实时内容重新暂存本次修改");
    t.eq(pendingAfter.includes("maxTokens: 1111"), false, "旧暂存内容不混入新暂存");

    const liveChanged = nodeFs.readFileSync(live, "utf8").replace("maxTokens: 8192", "maxTokens: 9999");
    nodeFs.writeFileSync(live, liveChanged, "utf8");
    let err2 = null;
    try { saveConfig({ maxTokens: 2048 }, { home }); } catch (error) { err2 = error; }
    t.eq(err2?.code, "pending-live-changed", "实时变化后拒绝继续旧暂存");
    t.ok(typeof err2?.pendingRecoveryVersion === "string" && err2.pendingRecoveryVersion.length > 0, "实时变化错误携带新暂存版本令牌");
    saveConfig({ maxTokens: 2048 }, { home, pendingRecovery: "reload-live", pendingRecoveryVersion: err2.pendingRecoveryVersion });
    const pendingReload = nodeFs.readFileSync(`${live}.pending`, "utf8");
    t.includes(pendingReload, "maxTokens: 2048", "最新修改写入新暂存");
    t.includes(pendingReload, "auto: true", "以最新实时配置为基线");
    t.eq(nodeFs.readFileSync(live, "utf8"), liveChanged, "不静默覆盖实时 preset");
    const meta = JSON.parse(nodeFs.readFileSync(`${live}.pending.meta.json`, "utf8"));
    t.eq(meta.liveSha256, sha(liveChanged), "新 meta 绑定最新实时摘要");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["R18-05 ui：多 preset 暂存发布失败时整批回滚，保留上一代正文与 meta"] = (t) => {
  const home = tmpDir("gokifu-r18-batch-");
  try {
    nodeFs.mkdirSync(nodePath.join(home, "profiles", "desktop"), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(home, "profiles", "desktop", "package.json"), JSON.stringify({ name: "desktop" }), "utf8");
    const files = [];
    for (const name of ["a", "b"]) {
      const dir = nodePath.join(home, "preset-bundles", `bundle-${name}`);
      nodeFs.mkdirSync(dir, { recursive: true });
      const file = nodePath.join(dir, "cordis.patch.yml");
      nodeFs.writeFileSync(file, LIVE_ENGINE(8192) + "\n- id: command-compact\n  name: '@deepseek-ai/dsh-compact-command'\n", "utf8");
      files.push(file);
    }
    const detail = findPresetFilesDetailed(home, "desktop");
    t.eq(detail.complete, true, "两个旧式 preset 均可发现");
    t.eq(detail.files.length, 2, "测试确实覆盖多 preset 批次");
    saveConfig({ maxTokens: 4096 }, { home });
    const oldPending = files.map((f) => nodeFs.readFileSync(`${f}.pending`, "utf8"));
    const oldMeta = files.map((f) => nodeFs.readFileSync(`${f}.pending.meta.json`, "utf8"));

    const originalRename = nodeFs.renameSync;
    let failed = false;
    let firstMetaTarget = null;
    let otherFullyPublishedBeforeFailure = false;
    nodeFs.renameSync = function injectSecondMetaFailure(from, to) {
      const target = String(to);
      if (target.endsWith(".pending.meta.json")) {
        if (firstMetaTarget === null) {
          const result = originalRename.call(this, from, to);
          firstMetaTarget = target;
          return result;
        }
        if (!failed) {
          failed = true;
          const otherIndex = files.findIndex((f) => f !== target.slice(0, -".pending.meta.json".length));
          otherFullyPublishedBeforeFailure = otherIndex >= 0
            && nodeFs.readFileSync(`${files[otherIndex]}.pending`, "utf8") !== oldPending[otherIndex]
            && nodeFs.readFileSync(`${files[otherIndex]}.pending.meta.json`, "utf8") !== oldMeta[otherIndex];
          const error = new Error("injected second meta rename");
          error.code = "EIO";
          throw error;
        }
      }
      return originalRename.call(this, from, to);
    };
    let err = null;
    try { saveConfig({ maxTokens: 2048 }, { home }); } catch (error) { err = error; }
    nodeFs.renameSync = originalRename;
    t.ok(err !== null, "任一副本发布失败时保存报错");
    t.eq(failed, true, "故障注入真实命中第二个 meta");
    t.eq(otherFullyPublishedBeforeFailure, true, "注入失败前第一个目标的正文与 meta 都已更新到新版本");
    for (let i = 0; i < files.length; i += 1) {
      t.eq(nodeFs.readFileSync(`${files[i]}.pending`, "utf8"), oldPending[i], `文件 ${i} 上一代暂存正文完整保留`);
      t.eq(nodeFs.readFileSync(`${files[i]}.pending.meta.json`, "utf8"), oldMeta[i], `文件 ${i} 上一代 meta 摘要完整保留`);
    }
    const leftovers = files.flatMap((f) => nodeFs.readdirSync(nodePath.dirname(f)).filter((n) => n.includes(".tmp-")));
    t.eq(leftovers, [], "失败批次不遗留临时文件");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["R18-06 ui：引号 'id' 键的引擎配置也参与 foreignPresets 来源读取"] = (t) => {
  const home = tmpDir("gokifu-r18-quoted-id-");
  try {
    nodeFs.mkdirSync(nodePath.join(home, "profiles", "desktop"), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(home, "profiles", "desktop", "package.json"), JSON.stringify({ name: "desktop" }), "utf8");
    const dir = nodePath.join(home, "preset-bundles", "q");
    nodeFs.mkdirSync(dir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(dir, "cordis.patch.yml"), [
      "- 'id': 'gokifu-compact'",
      "  name: 'dsh-gokifu-compact/engine'",
      "  config:",
      "    foreignPresets: 'preset-z'",
      "",
    ].join("\n"), "utf8");
    t.eq(readForeignPresetsSpec(home, "desktop"), "preset-z", "引号 id 键不能漏读");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["R18-07 keeper：历史待补期间保留 cutoff 后首个 step/end 边界，不随后续事件覆盖"] = (t) => {
  const g = createGraph({ sessionId: "fixture-r18-keeper", cwd: "/tmp/fixture" });
  const state = {
    pendingEdges: new Map(),
    callInfo: new Map(),
    stepEdges: [],
    rehydratePending: true,
    rehydrateCutoff: 10,
    lastStepEndEvent: null,
    lastStepEndSeq: null,
  };
  const first = { type: "step/end", seq: 12, data: {} };
  const later = { type: "step/end", seq: 15, data: {} };
  observeEvent(g, { type: "step/start", seq: 9, data: {} }, state);
  observeEvent(g, first, state);
  observeEvent(g, later, state);
  t.eq(state.lastStepEndSeq, 12, "首个 cutoff 后 step/end 作为边界保留");
  t.eq(state.lastStepEndEvent, first, "边界事件对象不被后续覆盖");
  state.rehydratePending = false;
  const after = { type: "step/end", seq: 20, data: {} };
  observeEvent(g, after, state);
  t.eq(state.lastStepEndSeq, 20, "待补完成后恢复记录最新 step/end");
};

tests["R18-08 kifu-persist：坏尾但历史标记写失败时保留有效基线与原 delta、不截断不隔离"] = async (t) => {
  const root = tmpDir("gokifu-r18-marker-");
  try {
    const id = "fixture-r18-history";
    const p = sessionPaths(root, id);
    const seed = createPersistStore({ root });
    const g = createGraph({ sessionId: id, cwd: "/tmp/fixture" });
    addUserNodeId(g, { seq: 1, text: "基线节点" });
    t.eq(seed.flush({ id, cwd: "/tmp/fixture" }, g).ok, true, "种子基线写入");
    addUserNodeId(g, { seq: 2, text: "增量节点" });
    t.eq(seed.flush({ id, cwd: "/tmp/fixture" }, g).ok, true, "种子增量写入");
    const baseBefore = nodeFs.readFileSync(p.graphFile, "utf8");
    const deltaBefore = `${nodeFs.readFileSync(p.deltaFile, "utf8")}BROKEN-TAIL`;
    nodeFs.writeFileSync(p.deltaFile, deltaBefore, "utf8");

    const originalWrite = nodeFs.writeFileSync;
    nodeFs.writeFileSync = function injectedMarkerFailure(file, ...args) {
      if (String(file) === p.historyIncompleteFile) {
        const error = new Error("injected marker EIO");
        error.code = "EIO";
        throw error;
      }
      return originalWrite.call(this, file, ...args);
    };
    let loaded;
    try {
      loaded = createPersistStore({ root }).load({ id, cwd: "/tmp/fixture" });
    } finally {
      nodeFs.writeFileSync = originalWrite;
    }
    t.includes(String(loaded.deltaDropped ?? ""), "标记写入失败", "如实报告不完整标记写入失败");
    t.eq(loaded.deltaUnreadable, true, "保留不可读保护，禁止破坏性清理");
    t.eq(nodeFs.readFileSync(p.graphFile, "utf8"), baseBefore, "有效基线逐字保留");
    t.eq(nodeFs.readFileSync(p.deltaFile, "utf8"), deltaBefore, "原 delta（含坏尾）未被截断或挪走");
    t.eq(nodeFs.readdirSync(p.dir).some((n) => n.includes(".bad-")), false, "标记写失败前不得隔离 delta");
    t.eq(Object.keys(loaded.graph.nodes).length, 2, "内存仍加载可读前缀");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["R18-09 generateBundlePatch：提供可复用的完整生成入口并做自检"] = (t) => {
  const fakeAsar = {
    readFile(file) {
      const name = nodePath.basename(file, ".patch.yml");
      return [
        "- id: preset-" + name,
        "      config:",
        "        id: " + name,
        "        order: 1",
        "        plugins:",
        "          - id: persona",
        "            name: '@deepseek-ai/dsh-persona'",
        "          - id: compaction-basic",
        "            name: '@deepseek-ai/dsh-compaction-basic'",
        "",
      ].join("\n");
    },
  };
  const generated = generateBundlePatch(fakeAsar, { presetNames: ["standard"] });
  t.eq(JSON.stringify(generated.entries.map((entry) => entry.id ?? entry.presetId ?? entry.name)), JSON.stringify(["preset-standard"]), "按指定 preset 生成且仅生成该条目");
  t.includes(generated.patch, "- insert:", "返回完整 patch 文本");
  t.includes(generated.patch, "id: preset-standard", "生成 patch 包含指定条目");
  t.includes(generated.patch, "id: gokifu-compact", "真实转换已执行");
  t.eq(Array.isArray(generated.problems), true, "自检结果随入口返回");
  t.eq(generated.problems.some((item) => String(item).includes("缺 preset-ptc 覆盖")), true, `入口自检必须点出缺少的官方 preset 覆盖：${JSON.stringify(generated.problems)}`);
};
