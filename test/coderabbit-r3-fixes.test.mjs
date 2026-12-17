/**
 * coderabbit-r3-fixes.test.mjs —— 第三轮 CodeRabbit 审查（review 6375075079）修复回归。
 * 纯函数 / 临时目录 / 假宿主端口，不启动 DSH、不访问网络。
 */
import nodeFs from "node:fs";
import nodeOs from "node:os";
import nodePath from "node:path";
import { spawnSync } from "node:child_process";
import nodeCrypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createFsPort, createPersistStore } from "../src/rooms/kifu-persist.mjs";
import { addAgentNode, addEdge, addUserNode, createGraph } from "./graph-fixtures.mjs";
import { hasDirectConfigField, scanForeignPresetSourcesDetailed } from "../src/rooms/foreign-presets.mjs";
import { parseEngineBlock } from "../src/rooms/preset-format.mjs";
import { readDefaultModel } from "../src/rooms/offline-fold.mjs";
import { swapCompactionMember, stripManagedSection, extractForeignRows, presetRowsNeedingHomeLayer, MANAGED_MARKER, FOREIGN_MARKER } from "../src/rooms/user-patch.mjs";
import { createBlockScalarTracker } from "../src/rooms/yaml-block-scalar.mjs";
import { sanitizeSummaryIds } from "../src/rooms/fold-quality.mjs";
import { readForeignPresetsSpecInfo, saveConfig, assertProfilePresetTargetsIndependent } from "../src/ui.mjs";
import { load as loadEngine, makeCtx } from "./engine-harness.test.mjs";

const testSha256 = (value) => nodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");
const writePendingWithMeta = (liveFile, pendingText) => {
  const liveText = nodeFs.readFileSync(liveFile, "utf8");
  nodeFs.writeFileSync(`${liveFile}.pending`, pendingText);
  nodeFs.writeFileSync(`${liveFile}.pending.meta.json`, JSON.stringify({ version: 1, liveSha256: testSha256(liveText), pendingSha256: testSha256(pendingText) }));
};

const HERE = nodePath.dirname(fileURLToPath(import.meta.url));
const ROOT = nodePath.resolve(HERE, "..");
const tmpDir = (prefix) => nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), prefix));

export const tests = {};

tests["CR3F-01 persist：delta 恢复返回 idRemap，foldMarks/foldCount/rootUserNodeIds 按语义合并磁盘与本地"] = (t) => {
  const root2 = tmpDir("gokifu-cr3fix-persist2-");
  try {
    const real = createFsPort();
    let fail = false;
    const port = { ...real, readFileSync(p, enc) { if (fail && String(p).endsWith("delta.jsonl")) { const e = new Error("EIO"); e.code = "EIO"; throw e; } return real.readFileSync(p, enc); } };
    const st = createPersistStore({ port, root: root2 });
    const sid = "S";
    const markA = { at: 10, seqStart: 0, seqEnd: 1, trigger: "pressure", summary: "A" };
    const markB = { at: 20, seqStart: 1, seqEnd: 2, trigger: "manual", summary: "B" };
    const base = createGraph({ sessionId: sid, cwd: "/tmp" });
    const bu1 = addUserNode(base, { seq: 1, text: "root", constraints: [] });
    base.foldMarks = [markA];
    base.foldCount = 1;
    base.rootUserNodeIds = [bu1.id];
    t.eq(st.flush({ id: sid }, base, { full: true }).ok, true);
    addUserNode(base, { seq: 2, text: "disk user", constraints: [] });
    const diskN2 = base.order[base.order.length - 1];
    base.foldMarks = [markA, markB];
    base.foldCount = 2;
    base.rootUserNodeIds = [bu1.id, diskN2];
    t.eq(st.flush({ id: sid }, base, {}).ok, true);

    fail = true;
    const loaded = st.load({ id: sid }, { withIndex: false });
    t.eq(loaded.deltaUnreadable, true, "delta 不可读时只装基线");
    const local = loaded.graph;
    const localU = addUserNode(local, { seq: 3, text: "local user", constraints: [] });
    const markC = { at: 30, seqStart: 2, seqEnd: 3, trigger: "archive", summary: "C" };
    local.foldMarks = [markA, markC];
    local.foldCount = 2;
    local.rootUserNodeIds = [bu1.id, localU.id];
    t.eq(localU.id, diskN2, "本地新节点与磁盘 delta 的 n2 冲突");
    fail = false;
    const recovered = st.flush({ id: sid }, local, {});
    t.eq(recovered.ok, true, `恢复成功：${JSON.stringify(recovered)}`);
    t.eq(recovered.idRemap?.nodeRemap?.[diskN2], "n3", "flush 返回本地节点重映射 n2→n3");
    const finalGraph = JSON.parse(nodeFs.readFileSync(nodePath.join(root2, "sessions", sid, "graph.json"), "utf8"));
    t.eq(finalGraph.foldMarks.map((m) => m.summary).join(","), "A,B,C", "折痕按 at 排序合并磁盘历史与本地新增");
    t.eq(finalGraph.foldCount, 3, "foldCount 合并：max(disk,base)+本地新增 = 3");
    t.eq(finalGraph.rootUserNodeIds.join(","), `${bu1.id},${diskN2},n3`, "根引用保序合并磁盘原根与本地重映射后的新根");
    t.eq(finalGraph.nodes[diskN2]?.text, "disk user", "磁盘历史节点保留");
    t.eq(finalGraph.nodes.n3?.text, "local user", "本地节点重分配 ID 后保留");
  } finally {
    nodeFs.rmSync(root2, { recursive: true, force: true });
  }
};

tests["CR3F-02 persist：边 ID 冲突恢复返回 edgeRemap，供引擎同步 keeper 引用"] = (t) => {
  const root = tmpDir("gokifu-cr3fix-edge-");
  try {
    const real = createFsPort();
    let fail = false;
    const port = { ...real, readFileSync(p, enc) { if (fail && String(p).endsWith("delta.jsonl")) { const e = new Error("EIO"); e.code = "EIO"; throw e; } return real.readFileSync(p, enc); } };
    const store = createPersistStore({ port, root });
    const sid = "SE";
    const base = createGraph({ sessionId: sid, cwd: "/tmp" });
    const u = addUserNode(base, { seq: 1, text: "u", constraints: [] });
    t.eq(store.flush({ id: sid }, base, { full: true }).ok, true);
    const diskE = addEdge(base, { from: u.id, intent: "disk edge", action: "bash(disk)", evidence: { start: 1, end: 1 } });
    t.eq(store.flush({ id: sid }, base, {}).ok, true);
    fail = true;
    const loaded = store.load({ id: sid }, { withIndex: false });
    const local = loaded.graph;
    const localE = addEdge(local, { from: u.id, intent: "local edge", action: "bash(local)", evidence: { start: 2, end: 2 } });
    t.eq(localE, diskE, "本地新边与磁盘 delta 边 ID 冲突");
    fail = false;
    const recovered = store.flush({ id: sid }, local, {});
    t.eq(recovered.ok, true);
    t.eq(recovered.idRemap?.edgeRemap?.[diskE], "e2", "flush 返回边重映射 e1→e2");
    const disk = JSON.parse(nodeFs.readFileSync(nodePath.join(root, "sessions", sid, "graph.json"), "utf8"));
    t.eq(disk.edges[diskE]?.action, "bash(disk)", "磁盘历史边保留原 ID");
    t.eq(disk.edges.e2?.action, "bash(local)", "本地边重分配为 e2");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["CR3F-03 engine：flush 返回 idRemap 时同步 runtime 的 pendingEdges/stepEdges/lastNodeId/lastUserNodeId"] = async (t) => {
  const home = tmpDir("gokifu-cr3fix-engine-");
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const { Engine } = await loadEngine();
    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    const sid = "remap-engine";
    const session = { id: sid, cwd: home, seq: 2, surface: { nodes: [] } };
    await ctx.emitRaw("session/event", session, {
      type: "user/message", seq: 1, data: { id: "u1", role: "user", content: [{ type: "text", text: "开始" }], source: { kind: "prompt", rpcId: "r1" } },
    });
    await ctx.emitRaw("session/event", session, {
      type: "assistant/message", seq: 2,
      data: { message: { id: "a1", role: "assistant", content: [{ type: "text", text: "执行。" }, { type: "tool-call", id: "c1", name: "bash", arguments: JSON.stringify({ command: "ls" }) }], source: { kind: "model", provider: "p", model: "m" } } },
    });
    for (const timer of engine.flushTimers.values()) clearTimeout(timer);
    engine.flushTimers.clear();
    const st = engine.runtime.get(sid);
    const g = engine.graphs.get(sid);
    const edgeId = st.pendingEdges.get("c1");
    t.ok(edgeId !== undefined, "前置：工具调用边挂在 pendingEdges");
    t.ok(st.lastNodeId !== undefined && st.lastUserNodeId !== undefined, "前置：游标与用户节点存在");
    const oldNode = st.lastNodeId;
    const oldUser = st.lastUserNodeId;
    t.eq(oldNode, oldUser, "当前仅有用户节点作为游标");
    engine.persist.flush = () => ({ ok: true, idRemap: { nodeRemap: { [oldNode]: "n99" }, edgeRemap: { [edgeId]: "e99" } } });
    await ctx.emitRaw("agent/status", { agent: { session }, status: "idle" });
    t.eq(st.pendingEdges.get("c1"), "e99", "pendingEdges 的边 ID 同步重映射");
    t.eq((st.stepEdges ?? []).join(","), "e99", "stepEdges 同步重映射");
    t.eq(st.lastNodeId, "n99", "lastNodeId 同步重映射");
    t.eq(st.lastUserNodeId, "n99", "lastUserNodeId 同步重映射");
    t.ok(g !== undefined, "图仍可访问");
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["CR3F-04 foreign-presets：引号 config/disabled 键正确识别，块标量示例不算直接字段"] = (t) => {
  const block = (extra) => ["- id: preset-demo", ...extra].join("\n");
  t.eq(hasDirectConfigField(block(['  "config": {plugins: []}']), 0), true, "双引号 config 键识别为配置覆盖");
  t.eq(hasDirectConfigField(block(["  'config':", "    plugins: []"]), 0), true, "单引号 config 键识别");
  t.eq(hasDirectConfigField(block(["  suffix: |", '    "config": {plugins: []}']), 0), false, "块标量正文里的 config 不算");
  t.eq(hasDirectConfigField(block(["  config:", "    nested: true"]), 0), true, "直接 config 字段识别");
  const src = [
    "- id: demo",
    "  disabled: false",
  ].join("\n");
  const block2 = [
    "- id: preset-demo",
    "  plugins: []",
  ].join("\n");
  t.eq(hasDirectConfigField(block2, 0), false, "plugins 不是 config");
  const root = tmpDir("gokifu-cr3fix-shadow-");
  try {
    const profileDir = nodePath.join(root, "profiles", "desktop");
    const writeBundle = (name, text) => {
      const pkgDir = nodePath.join(profileDir, "node_modules", name);
      nodeFs.mkdirSync(pkgDir, { recursive: true });
      nodeFs.writeFileSync(nodePath.join(pkgDir, "package.json"), JSON.stringify({ name, dsh: { bundle: { patch: "./cordis.patch.yml" } } }));
      nodeFs.writeFileSync(nodePath.join(pkgDir, "cordis.patch.yml"), text);
    };
    const native = [
      "- id: preset-demo",
      "  name: '@deepseek-ai/dsh-agent-preset'",
      "  config:",
      "    id: demo",
      "    plugins:",
      "      - id: compaction-basic",
      "        name: '@deepseek-ai/dsh-compaction-basic'",
      "",
    ].join("\n");
    const later = (disabledLiteral) => [
      "- id: preset-demo",
      `  "disabled": ${disabledLiteral}`,
      "  name: '@deepseek-ai/dsh-agent-preset'",
      "",
    ].join("\n");
    writeBundle("early", native);
    writeBundle("later-true", later("true"));
    writeBundle("later-false", later("false"));
    const hidden = scanForeignPresetSourcesDetailed(profileDir, { activeBundles: ["early", "later-true"] });
    t.eq(hidden.complete, true, "真实扫描后置 disabled:true 应完整");
    t.eq(hidden.sources.length, 1, "早候选仍可诊断");
    t.eq(hidden.sources[0]?.shadowedByLater, true, "带引号 disabled:true 的 non-native 同 ID 后置块必须遮蔽早候选");
    const visible = scanForeignPresetSourcesDetailed(profileDir, { activeBundles: ["early", "later-false"] });
    t.eq(visible.complete, true, "真实扫描后置 disabled:false 应完整");
    t.eq(visible.sources.length, 1, "早候选保留");
    t.eq(visible.sources[0]?.shadowedByLater === true, false, "带引号 disabled:false 未给 config，DSH 0.3 保留旧原生压缩，不能遮蔽早候选");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["CR3F-05 offline-fold：整体缩进两空格的列表在下一个同级项结束默认模型解析"] = (t) => {
  const home = tmpDir("gokifu-cr3fix-model-");
  try {
    const prof = nodePath.join(home, "profiles", "desktop");
    nodeFs.mkdirSync(prof, { recursive: true });
    const write = (lines) => nodeFs.writeFileSync(nodePath.join(prof, "cordis.patch.yml"), lines.join("\n"));
    const expected = { provider: "mock", model: "right" };
    write([
      "  - id: other",
      "    provider: wrong",
      "    model: wrong-model",
      "  - id: agent-default-model",
      "    provider: mock",
      "    model: right",
      "  - id: other-next",
      "    provider: next",
      "    model: should-not-win",
      "",
    ]);
    t.eq(readDefaultModel(home, "desktop").provider, expected.provider, "缩进列表：provider 正确");
    t.eq(readDefaultModel(home, "desktop").model, expected.model, "缩进列表：后续同级 - id 不得覆盖 model");
    write([
      "- id: agent-default-model",
      "  provider: mock",
      "  model: right",
      "- id: other-next",
      "  provider: next",
      "  model: should-not-win",
      "",
    ]);
    t.eq(readDefaultModel(home, "desktop").model, "right", "列首列表：同样在下一个同级项结束");
    write([
      "  - id: agent-default-model",
      "    config:",
      "      provider: mock",
      "      model: right",
      "      nested:",
      "        provider: nested",
      "        model: nested-model",
      "  - id: other-next",
      "    model: no",
      "",
    ]);
    t.eq(readDefaultModel(home, "desktop").model, "right", "嵌套字段里的 model 不应覆盖目标条目");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["CR3F-06 offline-tool-guard：PTC/native 统一 allow:[] 遮蔽所有当前与晚注册继承工具"] = async (t) => {
  const guard = await import("../src/rooms/offline-tool-guard.mjs");
  const seen = [];
  const tools = (defs) => ({
    definitions: () => defs,
    restrict: (arg) => seen.push(arg),
  });
  guard.apply({ tools: tools([{ name: "run_code" }, { name: "structured_output" }]) });
  t.eq(JSON.stringify(seen.pop()), JSON.stringify({ allow: [] }), "PTC/code 模式改用 allow:[] 遮蔽全部继承工具");
  guard.apply({ tools: tools([{ name: "read" }, { name: "bash" }, { name: "structured_output" }]) });
  t.eq(JSON.stringify(seen.pop()), JSON.stringify({ allow: [] }), "native 模式也用 allow:[]，不能漏掉晚注册工具");
  guard.apply({ tools: tools([{ name: "structured_output" }]) });
  t.eq(JSON.stringify(seen.pop()), JSON.stringify({ allow: [] }), "即使当前只枚举到子代理自带工具，仍要遮蔽未来新增继承工具");
};

tests["CR3F-07 preset-format：非 foreignPresets 的 YAML 集合值拒绝暂存，foreignPresets 空集合保持历史兼容"] = (t) => {
  const wrap = (configLines) => ["- id: gokifu-compact", "  name: 'dsh-gokifu-compact/engine'", "  config:", ...configLines, ""].join("\n");
  const parsed = parseEngineBlock(wrap(["    modelPolicies: []", "    maxTokens: 8192"]));
  t.ok(typeof parsed?.configError === "string" && parsed.configError.includes("modelPolicies"), "modelPolicies: [] 必须报 configError 而不是读成空串");
  const ok = parseEngineBlock(wrap(["    foreignPresets: '[]'", "    foreignPresetsQuoted: 'x'"]));
  t.eq(ok.configError, undefined, "foreignPresets 带引号空集合与其他标量仍可解析");
  t.eq(ok.config.foreignPresets, "[]", "带引号 '[]' 保留字符串 []");
  const legacy = parseEngineBlock(wrap(["    foreignPresets: []", "    maxTokens: 8192"]));
  t.eq(legacy.configError, undefined, "foreignPresets: [] 不报错");
  t.eq(legacy.config.foreignPresets, "", "foreignPresets: [] 兼容为空串");
  const quoted = parseEngineBlock(wrap(["    foreignPresets: '[all]'"]));
  t.eq(quoted.configError, undefined);
  t.eq(quoted.config.foreignPresets, "[all]", "带引号 '[all]' 解析为字符串 [all] 而非 all");
};

tests["CR3F-08 yaml-block-scalar/user-patch：单引号转义键识别块标量，自愈/清理不改写提示词示例与手写配置"] = (t) => {
  const tracker = createBlockScalarTracker();
  t.eq(tracker.skipLineKind("'team''s note': |").blockScalar, true, "成对单引号转义的块标量键识别为块标量头");
  const tracker2 = createBlockScalarTracker();
  t.eq(tracker2.skipLineKind("'team''s note': |").blockScalar, true);
  t.eq(tracker2.skipLineKind("    - id: compaction-basic").blockScalar, true, "块标量正文行标记 blockScalar");
  const tracker3 = createBlockScalarTracker();
  t.eq(tracker3.skipLineKind("# comment").blockScalar, false, "注释行被跳过但不是块标量正文");

  const lines = [
    "- id: preset-demo",
    "  config:",
    "    plugins:",
    "      - id: 'compaction-basic'",
    "        name: '@deepseek-ai/dsh-compaction-basic'",
    "    suffix: |",
    "      - id: compaction-basic",
    "        name: '@deepseek-ai/dsh-compaction-basic'",
    "      - id: compaction-basic",
    "        name: '@deepseek-ai/dsh-compaction-basic'",
    "  name: '@deepseek-ai/dsh-agent-preset'",
  ];
  const swapped = swapCompactionMember(lines);
  t.ok(swapped !== null, "真实带引号成员被替换");
  const swappedSuffix = swapped.slice(swapped.findIndex((line) => line.trim() === "suffix: |"));
  const originalSuffix = lines.slice(lines.findIndex((line) => line.trim() === "suffix: |"));
  t.eq(swappedSuffix.join("\n"), originalSuffix.join("\n"), "suffix 块标量整段正文逐行原样保留（含两组相同 compaction-basic 示例）");
  t.includes(swapped.slice(0, swapped.findIndex((line) => line.trim() === "suffix: |")).join("\n"), "- id: gokifu-compact", "真实 plugins 成员已替换为引擎");
  t.eq(swapped.filter((l) => l.trim() === "- id: gokifu-compact").length, 1, "示例不被替换成第二个 engine");

  const promptOnly = [
    "- id: preset-gokifu",
    "  config:",
    "    suffix: |",
    `      ${MANAGED_MARKER}`,
    "      retained: yes",
    "      - id: compaction-basic",
    "        name: '@deepseek-ai/dsh-compaction-basic'",
    "      - id: gokifu-compact",
    "        name: dsh-gokifu-compact/engine",
    "    plugins: []",
    "",
  ].join("\n");
  const rows = presetRowsNeedingHomeLayer(promptOnly);
  t.eq(rows.length, 0, "块标量正文含原生 compaction-basic 与 engine 示例成员时也不生成覆盖行");

  const withPromptMarker = [
    "- id: preset-other",
    "  config:",
    "    suffix: |",
    `      ${FOREIGN_MARKER}`,
    "      - id: preset-prompt-extractable",
    "        name: '@deepseek-ai/dsh-agent-preset'",
    "        config:",
    "          plugins:",
    "            - id: compaction-basic",
    "              name: '@deepseek-ai/dsh-compaction-basic'",
    "      keep: this",
    "  other: true",
    "",
  ].join("\n");
  t.eq(stripManagedSection(withPromptMarker), withPromptMarker, "块标量正文包含标记时不得删掉后续手写配置");
  t.eq(extractForeignRows(withPromptMarker).length, 0, "块标量正文包含 FOREIGN_MARKER 时不得误抽取");
  const realManaged = [
    "manual: keep",
    "---",
    MANAGED_MARKER,
    "- id: preset-x",
    "  name: gokifu",
    "",
  ].join("\n");
  const stripped = stripManagedSection(realManaged);
  t.eq(stripped, "manual: keep\n---", "真实托管段仍正常清理");
  const realForeign = [
    "manual: keep",
    FOREIGN_MARKER,
    "- id: preset-f",
    "  name: gokifu",
    "",
  ].join("\n");
  t.eq(extractForeignRows(realForeign).length, 1, "真实 FOREIGN_MARKER 段仍正常提取");
};

tests["CR3F-09 UI：bundle 只声明 presets/live.yml 时读取声明文件，不读残留根文件；引号 '[all]' 不作为全选"] = (t) => {
  const home = tmpDir("gokifu-cr3fix-ui-decl-");
  try {
    const profileDir = nodePath.join(home, "profiles", "desktop");
    const pkg = nodePath.join(profileDir, "node_modules", "dsh-gokifu-compact");
    nodeFs.mkdirSync(nodePath.join(pkg, "presets"), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(profileDir, "package.json"), JSON.stringify({ dsh: { profile: { bundles: ["dsh-gokifu-compact"] } } }));
    nodeFs.writeFileSync(nodePath.join(pkg, "package.json"), JSON.stringify({ name: "dsh-gokifu-compact", dsh: { bundle: { patch: "presets/live.yml" } } }));
    const mk = (foreign) => [
      "- insert:",
      "    - id: preset-live",
      "      name: '@deepseek-ai/dsh-agent-preset'",
      "      config:",
      "        id: live",
      "        plugins:",
      "          - id: gokifu-compact",
      "            name: 'dsh-gokifu-compact/engine'",
      "            config:",
      `              foreignPresets: '${foreign}'`,
      "",
    ].join("\n");
    const live = nodePath.join(pkg, "presets", "live.yml");
    const rootPatch = nodePath.join(pkg, "cordis.patch.yml");
    nodeFs.writeFileSync(rootPatch, mk("all"));
    nodeFs.writeFileSync(live, mk("[all]"));
    const quoted = readForeignPresetsSpecInfo(home, "desktop");
    t.eq(quoted.error, null, `声明文件读取无错误：${JSON.stringify(quoted)}`);
    t.eq(quoted.value, "[all]", "声明文件里的 '[all]' 必须保持字符串 [all]（不能被解释成全选 all）");
    t.eq(nodePath.resolve(quoted.file ?? ""), nodePath.resolve(live), "配置来源是声明的 presets/live.yml");
    nodeFs.writeFileSync(live, mk(""));
    const closed = readForeignPresetsSpecInfo(home, "desktop");
    t.eq(closed.value, "", "声明的 live.yml 留空时不得被残留根 cordis.patch.yml 的 all 覆盖");
    // 有效活动 bundle 的 manifest 未声明 dsh.bundle.patch ⇒ 零份补丁，不能偷读包根残留文件
    nodeFs.writeFileSync(nodePath.join(pkg, "package.json"), JSON.stringify({ name: "dsh-gokifu-compact" }));
    nodeFs.writeFileSync(rootPatch, mk("[all]"));
    const noDeclared = readForeignPresetsSpecInfo(home, "desktop");
    t.eq(noDeclared.value, "", "未声明 dsh.bundle.patch 的活动 bundle 必须视为零份补丁，不读包根残留 cordis.patch.yml");
    t.eq(noDeclared.file, null, "不得把包根残留文件当成配置来源");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

function writeUiProfile(home, profile, bundle = "b", value = 8192) {
  const dir = nodePath.join(home, "profiles", profile);
  const pkgDir = nodePath.join(dir, "node_modules", bundle);
  nodeFs.mkdirSync(pkgDir, { recursive: true });
  nodeFs.writeFileSync(nodePath.join(dir, "package.json"), JSON.stringify({ dsh: { profile: { bundles: [bundle] } } }));
  nodeFs.writeFileSync(nodePath.join(pkgDir, "package.json"), JSON.stringify({ name: bundle, dsh: { bundle: { patch: "./cordis.patch.yml" } } }));
  const file = nodePath.join(pkgDir, "cordis.patch.yml");
  const text = [
    "- insert:",
    "    - id: preset-shared",
    "      name: '@deepseek-ai/dsh-agent-preset'",
    "      config:",
    "        id: shared",
    "        plugins:",
    "          - id: gokifu-compact",
    "            name: 'dsh-gokifu-compact/engine'",
    "            config:",
    `              maxTokens: ${value}`,
    "",
  ].join("\n");
  if (value !== null) nodeFs.writeFileSync(file, text);
  return { dir, pkgDir, file, text };
}

tests["CR3F-10 UI/profile 与 apply-pending：目录别名共享物理 preset 时拒绝保存/应用，独立目标照常应用"] = (t) => {
  const home = tmpDir("gokifu-cr3fix-alias-");
  try {
    const desktop = writeUiProfile(home, "desktop", "b", 8192);
    const webDir = nodePath.join(home, "profiles", "web");
    nodeFs.symlinkSync(desktop.dir, webDir, process.platform === "win32" ? "junction" : "dir");
    let err = null;
    try { saveConfig({ maxTokens: "4096" }, { home, profile: "desktop" }); } catch (e) { err = e; }
    t.ok(err !== null, "profiles/web 指向 desktop 时必须拒绝保存");
    t.includes(String(err?.message ?? ""), "共享同一物理文件", "错误说明共享物理目标");
    t.eq(nodeFs.existsSync(`${desktop.file}.pending`), false, "冲突时不得写 pending");

    const pendingText = desktop.text.replace("maxTokens: 8192", "maxTokens: 4096");
    writePendingWithMeta(desktop.file, pendingText);
    const pendingPath = `${desktop.file}.pending`;
    const metaPath = `${desktop.file}.pending.meta.json`;
    const pendingBefore = nodeFs.readFileSync(pendingPath, "utf8");
    const metaBefore = nodeFs.readFileSync(metaPath, "utf8");
    let checkErr = null;
    try { assertProfilePresetTargetsIndependent(home, "desktop", [{ file: desktop.file }]); } catch (e) { checkErr = e; }
    t.ok(checkErr !== null, "apply-pending 复用的隔离检查必须发现别名");
    const script = nodePath.join(ROOT, "scripts", "apply-pending-preset.mjs");
    const blocked = spawnSync(process.execPath, [script, "--write", "--home", home, "--profile", "desktop"], { encoding: "utf8" });
    t.ok(blocked.status !== 0, `冲突时脚本必须以非零退出（不能把未应用当成功）：${blocked.stdout}`);
    t.includes(`${blocked.stdout}\n${blocked.stderr}`, "共享同一物理文件", "脚本输出冲突原因");
    t.eq(nodeFs.readFileSync(desktop.file, "utf8"), desktop.text, "冲突时实时文件不变");
    t.eq(nodeFs.existsSync(pendingPath), true, "冲突时保留 .pending");
    t.eq(nodeFs.readFileSync(pendingPath, "utf8"), pendingBefore, "冲突时 .pending 原始字节不变");
    t.eq(nodeFs.existsSync(metaPath), true, "冲突时保留 .pending.meta.json");
    t.eq(nodeFs.readFileSync(metaPath, "utf8"), metaBefore, "冲突时 meta 原始字节不变");

    nodeFs.unlinkSync(webDir);
    const applied = spawnSync(process.execPath, [script, "--write", "--home", home, "--profile", "desktop"], { encoding: "utf8" });
    t.eq(applied.status, 0, `独立目标脚本成功：${applied.stderr}`);
    t.eq(nodeFs.readFileSync(desktop.file, "utf8"), pendingText, "独立目标正常应用 pending");
    t.eq(nodeFs.existsSync(pendingPath), false, "应用后移除 pending");
    t.eq(nodeFs.existsSync(metaPath), false, "应用后同时移除 pending.meta.json");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["CR3F-11 fold-quality：长无冒号字母串的 URI 识别保持线性且不误伤 URL 内 id"] = (t) => {
  const graph = createGraph({ sessionId: "fixture-quality-session", cwd: "/tmp" });
  addAgentNode(graph, { seq: 1, text: "节点一" });
  const long = "A".repeat(32000);
  const text = `${long} 正常 n1 与 URL https://example.com/n123 保留，非法 n9999 抹掉`;
  // 子进程 CPU 时间衡量，避免调度暂停/墙钟波动误报；宽松上限只用于抓平方级回溯。
  const fixturesUrl = pathToFileURL(nodePath.join(HERE, "graph-fixtures.mjs")).href;
  const qualityUrl = pathToFileURL(nodePath.join(HERE, "..", "src", "rooms", "fold-quality.mjs")).href;
  const probe = [
    `const fx = await import(${JSON.stringify(fixturesUrl)});`,
    `const q = await import(${JSON.stringify(qualityUrl)});`,
    `const graph = fx.createGraph({ sessionId: "fixture-quality-session", cwd: "/tmp" });`,
    `fx.addAgentNode(graph, { seq: 1, text: "节点一" });`,
    `const long = "A".repeat(32000);`,
    `const text = long + " 正常 n1 与 URL https://example.com/n123 保留，非法 n9999 抹掉";`,
    `const started = process.cpuUsage();`,
    `const out = q.sanitizeSummaryIds(text, graph, { start: 1, end: 5 });`,
    `const cpu = process.cpuUsage(started);`,
    `console.log(JSON.stringify({ text: out.text, micros: cpu.user + cpu.system }));`,
  ].join(String.fromCharCode(10));
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { encoding: "utf8", timeout: 5000 });
  t.eq(run.status, 0, `性能探针子进程必须正常退出：${run.stderr ?? ""}`);
  const measured = JSON.parse((run.stdout ?? "").trim());
  t.ok(measured.micros < 500_000, `32k 字母串不应触发平方级回溯（实际 CPU ${measured.micros}µs）`);
  t.includes(measured.text, "https://example.com/n123", "URL 内的 n123 仍受保护");
  t.includes(measured.text, "正常 n1 与 URL", "正文中的独立有效 id n1 保留（匹配完整上下文而非 URL 内的 n123）");
  t.notIncludes(measured.text, "n9999", "未知 id 仍被清除");
};