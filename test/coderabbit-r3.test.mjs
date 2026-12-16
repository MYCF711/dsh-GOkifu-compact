/**
 * coderabbit-r3.test.mjs —— 第二轮 CodeRabbit 审查（review 6373857340）持久化/恢复回归。
 * 纯函数 / 临时目录 / 假 fs port，不启动 DSH、不访问网络。
 */
import nodeFs from "node:fs";
import nodeOs from "node:os";
import nodePath from "node:path";
import { createFsPort, createPersistStore, sessionPaths } from "../src/rooms/kifu-persist.mjs";
import { addAgentNode, addEdge, addUserNode, createGraph } from "./graph-fixtures.mjs";
import { markNodeDirty, peekDirty } from "../src/rooms/kifu-model.mjs";
import { extractPresetBlocks, hasExternalAnchorReference, scanForeignPresetSourcesDetailed } from "../src/rooms/foreign-presets.mjs";
import { parseEngineBlock, rewriteEngineName } from "../src/rooms/preset-format.mjs";
import { readForeignPresetsSpecInfo, saveConfig } from "../src/ui.mjs";

function tmpDir(prefix) {
  return nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), prefix));
}

export const tests = {};

tests["CR3-01 persist：按图隔离 delta 不可读状态，G2 成功加载不能解除 G1；恢复合并重分配冲突 ID 并强制全量"] = (t) => {
  const root = tmpDir("gokifu-cr3-isolate-");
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
    addAgentNode(g, { seq: 1, text: "base" });
    t.eq(store.flush({ id: sid }, g, { full: true }).ok, true, "写基线");
    // 磁盘 delta 增加 n2（基线 nextNode 仍为 2）
    addAgentNode(g, { seq: 2, text: "disk" });
    t.eq(store.flush({ id: sid }, g, {}).ok, true, "写 delta");

    failDelta = true;
    const g1Loaded = store.load({ id: sid }, { withIndex: false });
    t.eq(g1Loaded.deltaUnreadable, true, "G1 读 delta EIO 只装基线");
    const g1 = g1Loaded.graph;
    t.eq(store.isDeltaUnreadable(sid, g1), true, "G1 绑定不可读状态");

    failDelta = false;
    const g2Loaded = store.load({ id: sid }, { withIndex: false });
    t.eq(g2Loaded.deltaUnreadable, false, "G2 正常加载");
    const g2 = g2Loaded.graph;
    t.eq(g2.nodes.n2?.seq, 2, "G2 含磁盘 delta 节点");
    t.eq(store.isDeltaUnreadable(sid, g2), false, "G2 自身可读");
    t.eq(store.isDeltaUnreadable(sid, g1), true, "G2 成功不得解除 G1 的不可读标记");
    t.eq(store.isDeltaUnreadable(sid), false, "无 graph 查询不再依赖可能被丢弃图污染的会话计数");

    // G1 本地也新建了 n2（与磁盘 delta 冲突），标脏后恢复必须把本地新节点改配到 n3。
    const local = addAgentNode(g1, { seq: 3, text: "local" });
    const localId = local.id;
    t.eq(localId, "n2", "本地从基线 nextNode 分配到冲突 ID n2");
    const recovered = store.flush({ id: sid }, g1, {});
    t.eq(recovered.ok, true, `恢复 flush 成功：${JSON.stringify(recovered)}`);
    t.eq(recovered.wroteBaseline, true, "恢复成功必须替换基线");
    t.eq(recovered.wroteDelta, false, "恢复成功不得把新帧追加到旧 delta 后");
    t.eq(store.isDeltaUnreadable(sid, g1), false, "恢复后 G1 清除不可读");
    const finalGraph = JSON.parse(nodeFs.readFileSync(paths.graphFile, "utf8"));
    t.eq(finalGraph.nodes.n2?.seq, 2, "磁盘 delta 的 n2 不被本地冲突节点覆盖");
    t.eq(finalGraph.nodes.n3?.seq, 3, "本地新节点重分配为 n3");
    t.eq(finalGraph.nextNode >= 4, true, "nextNode 推进到重分配后的安全值");
    t.eq(nodeFs.readFileSync(paths.deltaFile, "utf8"), "", "全量提交后 delta 清空");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["CR3-02 persist：恢复过程中基线读取异常不逸出，原图/dirty/磁盘保持不变且可再次恢复"] = (t) => {
  const root = tmpDir("gokifu-cr3-throw-");
  try {
    const real = createFsPort();
    let failDelta = false;
    let failBase = false;
    const port = {
      ...real,
      readFileSync(p, enc) {
        if (failDelta && String(p).endsWith("delta.jsonl")) {
          const error = new Error("injected-EIO-delta");
          error.code = "EIO";
          throw error;
        }
        if (failBase && String(p).endsWith("graph.json")) {
          const error = new Error("injected-EIO-base");
          error.code = "EIO";
          throw error;
        }
        return real.readFileSync(p, enc);
      },
    };
    const store = createPersistStore({ port, root });
    const sid = "S2";
    const paths = sessionPaths(root, sid);
    const g = createGraph({ sessionId: sid, cwd: "/tmp" });
    addAgentNode(g, { seq: 1, text: "base" });
    t.eq(store.flush({ id: sid }, g, { full: true }).ok, true);
    addAgentNode(g, { seq: 2, text: "disk" });
    t.eq(store.flush({ id: sid }, g, {}).ok, true);
    const deltaBefore = nodeFs.readFileSync(paths.deltaFile, "utf8");
    const baseBefore = nodeFs.readFileSync(paths.graphFile, "utf8");

    failDelta = true;
    const loaded = store.load({ id: sid }, { withIndex: false });
    const g1 = loaded.graph;
    addAgentNode(g1, { seq: 3, text: "local" });
    const localBefore = JSON.stringify(g1, null, 1);
    const dirtyBefore = JSON.stringify(peekDirty(g1));
    t.eq(peekDirty(g1).empty, false, "注入基线 EIO 前应记录到非空 dirty 集合");
    failDelta = false;
    failBase = true;
    let result;
    try {
      result = store.flush({ id: sid }, g1, {});
    } catch (error) {
      t.ok(false, `flush 不得抛出恢复异常：${error?.message}`);
      return;
    }
    t.eq(result.ok, false, "基线读失败时 flush 返回失败而不是抛出");
    t.eq(result.deltaUnreadable, true, "失败保留 deltaUnreadable");
    t.eq(JSON.stringify(g1, null, 1), localBefore, "恢复失败不得改动内存图");
    t.eq(nodeFs.readFileSync(paths.graphFile, "utf8"), baseBefore, "基线磁盘不变");
    t.eq(nodeFs.readFileSync(paths.deltaFile, "utf8"), deltaBefore, "delta 磁盘不变");
    t.eq(store.isDeltaUnreadable(sid, g1), true, "失败后仍标记不可读");
    t.eq(JSON.stringify(peekDirty(g1)), dirtyBefore, "基线 EIO 失败后 dirty 集合保持原样，重试前不丢待写变更");

    failBase = false;
    const retry = store.flush({ id: sid }, g1, {});
    t.eq(retry.ok, true, "排除异常后再次 flush 可恢复");
    t.eq(retry.wroteBaseline, true, "重试恢复走全量提交");
    const finalGraph = JSON.parse(nodeFs.readFileSync(paths.graphFile, "utf8"));
    t.eq(finalGraph.nodes.n2?.seq, 2, "磁盘 delta 保留");
    t.eq(finalGraph.nodes.n3?.seq, 3, "本地变更在恢复后保留");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["CR3-03 persist：边 ID 冲突恢复重分配，并重写节点 via/foldMarks 引用；retryDeltaRecovery 后必走全量"] = (t) => {
  const root = tmpDir("gokifu-cr3-edge-");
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
    const sid = "S3";
    const paths = sessionPaths(root, sid);
    const g = createGraph({ sessionId: sid, cwd: "/tmp" });
    addUserNode(g, { seq: 1, text: "u1" });
    addUserNode(g, { seq: 2, text: "u2" });
    t.eq(store.flush({ id: sid }, g, { full: true }).ok, true);
    const diskEdge = addEdge(g, { from: "n1", intent: "disk" });
    g.edges[diskEdge].to = "n2";
    t.eq(store.flush({ id: sid }, g, {}).ok, true);
    t.eq(diskEdge, "e1", "磁盘 delta 占用 e1");

    failDelta = true;
    const loaded = store.load({ id: sid }, { withIndex: false });
    const g1 = loaded.graph;
    t.eq(loaded.deltaUnreadable, true, "G1 缺 delta");
    const localEdge = addEdge(g1, { from: "n2", intent: "local" });
    g1.edges[localEdge].to = "n1";
    t.eq(localEdge, "e1", "本地从基线 nextEdge 分配到冲突边 e1");
    g1.nodes.n1.via = localEdge;
    markNodeDirty(g1, "n1");
    g1.foldMarks.push({ at: 3, seqStart: 1, seqEnd: 2, nodeIds: ["n1"], edgeIds: [localEdge] });
    failDelta = false;
    const retried = store.retryDeltaRecovery({ id: sid }, g1);
    t.eq(retried.ok, true, "retryDeltaRecovery 成功");
    t.eq(retried.recovered, true, "确实执行了恢复");
    t.eq(g1.edges.e1?.intent, "disk", "磁盘 e1 保留");
    t.eq(g1.edges.e2?.intent, "local", "本地边重分配为 e2");
    t.eq(g1.edges.e2?.from, "n2", "本地边端点不变");
    t.eq(g1.nodes.n1.via, "e2", "节点 via 引用从冲突 e1 重映射到 e2");
    t.eq(g1.foldMarks.at(-1)?.edgeIds?.includes("e2"), true, "折痕 edgeIds 引用从冲突 e1 重映射到 e2");
    t.eq(g1.foldMarks.at(-1)?.edgeIds?.includes("e1"), false, "折痕不得残留指向磁盘边的旧 e1");
    t.eq(g1.nextEdge >= 3, true, "nextEdge 推进");
    t.eq(store.isDeltaUnreadable(sid, g1), false, "retry 后清除不可读");
    t.eq(store.isDeltaUnreadable(sid), false, "无 graph 查询不读取已废弃的会话计数");

    // retryDeltaRecovery 已标记 needsFullRewrite：健康小改也必须全量替换基线，不能 append。
    addUserNode(g1, { seq: 3, text: "after-retry" });
    const flushed = store.flush({ id: sid }, g1, {});
    t.eq(flushed.ok, true);
    t.eq(flushed.wroteBaseline, true, "恢复后首次 flush 必须全量替换基线");
    t.eq(flushed.wroteDelta, false, "不得追加到不可信旧 delta");
    t.eq(nodeFs.readFileSync(paths.deltaFile, "utf8"), "", "delta 已清空");
    const finalDisk = JSON.parse(nodeFs.readFileSync(paths.graphFile, "utf8"));
    t.eq(finalDisk.nodes.n1?.via, "e2", "全量写入后磁盘节点 via 仍指向 e2");
    t.eq(finalDisk.foldMarks.find((m) => m.at === 3)?.edgeIds?.includes("e2"), true, "全量写入后磁盘折痕 edgeIds 仍指向 e2");
    t.eq(finalDisk.foldMarks.find((m) => m.at === 3)?.edgeIds?.includes("e1"), false, "全量写入后磁盘折痕不得残留旧 e1");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};


tests["CR3-04 preset 文本：只抽顶层/insert 直接子项；锚点按出现顺序；块标量示例不算引擎块；迁移只改 name"] = (t) => {
  const nested = [
    "- id: preset-outer",
    "  config:",
    "    plugins:",
    "      - id: preset-example",
    "        config: {}",
    "- insert:",
    "    - id: preset-inner",
    "      config: {}",
    "",
  ].join("\n");
  const blocks = extractPresetBlocks(nested);
  t.eq(blocks.map((b) => b.id), ["preset-outer", "preset-inner"], "普通 config 嵌套 list 里的 preset 示例不得抽取；insert 直接子项要抽取");
  t.eq(blocks.find((b) => b.id === "preset-inner")?.inserted, true, "insert 子项标 inserted");
  t.eq(hasExternalAnchorReference("- id: preset-a\n  config: *later\n  x: &later {a: 1}\n"), true, "先引用后定义的锚点仍视为块外引用");
  t.eq(hasExternalAnchorReference("- id: preset-a\n  config: &here {a: 1}\n  x: *here\n"), false, "先定义后引用允许");

  const raw = [
    "- id: preset-other",
    "  config:",
    "    suffix: |-",
    "      - id: gokifu-compact",
    "      name: fake/engine",
    "- id: gokifu-compact # keep-id",
    "  name: dsh-gokifu-compact/engine # old",
    "  config:",
    "    maxTokens: 4096 # keep-config",
    "",
  ].join("\n");
  const parsed = parseEngineBlock(raw);
  t.ok(parsed !== null, "真实引擎块必须被找到");
  t.eq(parsed.config.maxTokens, 4096, "块标量里的伪引擎块不得遮蔽真实块");
  t.eq(parsed.configError ?? null, null, "真实块配置正常解析");
  const rewritten = rewriteEngineName(parsed.raw);
  t.includes(rewritten, "  name: 'dsh-gokifu-compact/engine' # old", "只重写直接 name 行并保留行尾注释");
  t.includes(rewritten, "maxTokens: 4096 # keep-config", "config 字段与注释原样保留");
  t.includes(rewritten, "id: gokifu-compact # keep-id", "id 行原样保留");
  t.eq(rewriteEngineName("- id: gokifu-compact\n  config:\n    maxTokens: 1\n"), null, "找不到直接 name 行时不擅自追加");
};

tests["CR3-05 foreignPresets 解析：带引号直接键、无引号值 # 只在空白后截断、块标量不可识别保留错误"] = (t) => {
  const mk = (configLines) => ({
    file: "/tmp/fake-cordis.patch.yml",
    text: ["- id: gokifu-compact", "  name: dsh-gokifu-compact/engine", "  config:", ...configLines, ""].join("\n"),
  });
  const quoted = readForeignPresetsSpecInfo("/nonexistent-home", "desktop", { presetFiles: [mk(["    'foreignPresets': ''"])] });
  t.eq(quoted.source, "preset", "带引号键必须识别为直接配置键");
  t.eq(quoted.value, "", "带引号键值识别为空");
  t.eq(quoted.error, null, "不报错");
  const noSpaceHash = readForeignPresetsSpecInfo("/nonexistent-home", "desktop", { presetFiles: [mk(["    foreignPresets: all#draft"])] });
  t.eq(noSpaceHash.value, "all#draft", "非空白后的 # 是值的一部分，不得截断成 all");
  t.eq(noSpaceHash.error, null);
  const spacedHash = readForeignPresetsSpecInfo("/nonexistent-home", "desktop", { presetFiles: [mk(["    foreignPresets: all # draft"])] });
  t.eq(spacedHash.value, "all", "空白后的 # 才是注释");
  const bad = readForeignPresetsSpecInfo("/nonexistent-home", "desktop", { presetFiles: [mk(["    foreignPresets: |-", "      preset-x"])] });
  t.eq(bad.source, "preset", "无法识别的 foreignPresets 仍标记来源");
  t.ok(typeof bad.error === "string" && bad.error.includes("无法识别"), "块标量写法必须保留解析错误，不能当关闭");
};

tests["CR3-06 foreignPresets 扫描：同一 ID 的 disabled:false 部分更新不遮蔽较早原生压缩候选，带 config 覆盖才遮蔽"] = (t) => {
  const profileDir = tmpDir("gokifu-cr3-scan-");
  try {
    const writePkg = (name, body) => {
      const dir = nodePath.join(profileDir, "node_modules", name);
      nodeFs.mkdirSync(nodePath.join(dir, "presets"), { recursive: true });
      nodeFs.writeFileSync(nodePath.join(dir, "package.json"), JSON.stringify({ name, dsh: { bundle: { patch: ["presets/a.yml"] } } }));
      nodeFs.writeFileSync(nodePath.join(dir, "presets", "a.yml"), body);
    };
    const native = [
      "- id: preset-x",
      "  config:",
      "    plugins:",
      "      - id: compaction-basic",
      "        name: '@deepseek-ai/dsh-compaction-basic'",
      "",
    ].join("\n");
    writePkg("pkg-a", native);
    writePkg("pkg-b", "- id: preset-x\n  disabled: false\n");
    let scan = scanForeignPresetSourcesDetailed(profileDir, { activeBundles: ["pkg-a", "pkg-b"] });
    t.eq(scan.sources.length, 1, "部分更新不遮蔽原生候选");
    t.eq(scan.sources[0]?.shadowedByLater, undefined, "不标 shadowedByLater");
    writePkg("pkg-c", "- id: preset-x\n  config: {}\n");
    scan = scanForeignPresetSourcesDetailed(profileDir, { activeBundles: ["pkg-a", "pkg-b", "pkg-c"] });
    t.eq(scan.sources[0]?.shadowedByLater, true, "带 config 的后续覆盖遮蔽较早候选");
  } finally {
    nodeFs.rmSync(profileDir, { recursive: true, force: true });
  }
};


tests["CR3-07 persist：坏尾截断加载后标记强制全量，不向坏尾/空 delta 继续追加"] = (t) => {
  const root = tmpDir("gokifu-cr3-badtail-");
  try {
    const store = createPersistStore({ root });
    const sid = "S4";
    const paths = sessionPaths(root, sid);
    const g = createGraph({ sessionId: sid, cwd: "/tmp" });
    addAgentNode(g, { seq: 1, text: "base" });
    t.eq(store.flush({ id: sid }, g, { full: true }).ok, true);
    addAgentNode(g, { seq: 2, text: "delta" });
    t.eq(store.flush({ id: sid }, g, {}).ok, true);
    nodeFs.appendFileSync(paths.deltaFile, "broken-half-frame\n", "utf8");
    const loaded = store.load({ id: sid }, { withIndex: false });
    t.eq(loaded.incomplete, true, "坏尾加载标 incomplete");
    t.eq(loaded.truncatedFrames, 1, "记录截断");
    const graph = loaded.graph;
    t.eq(graph.nodes.n2?.seq, 2, "坏尾前的有效帧仍回放");
    addAgentNode(graph, { seq: 3, text: "after" });
    const flushed = store.flush({ id: sid }, graph, {});
    t.eq(flushed.ok, true);
    t.eq(flushed.wroteBaseline, true, "坏尾恢复后必须全量替换基线");
    t.eq(flushed.wroteDelta, false, "不得 append 到被截断/空 delta");
    t.eq(nodeFs.readFileSync(paths.deltaFile, "utf8"), "", "delta 清空");
    const finalGraph = JSON.parse(nodeFs.readFileSync(paths.graphFile, "utf8"));
    t.eq(finalGraph.nodes.n3?.seq, 3, "新节点进入全量基线");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["CR3-08 UI 保存：前一个 preset 合法、后一个非法时两项都不写备份/pending"] = (t) => {
  const home = tmpDir("gokifu-cr3-ui-");
  try {
    const desktopDir = nodePath.join(home, "profiles", "desktop");
    nodeFs.mkdirSync(desktopDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(desktopDir, "package.json"), JSON.stringify({ dsh: { profile: { bundles: ["b1", "b2"] } } }));
    const mkPreset = (maxLine) => [
      "- insert:",
      "    - id: preset-shared",
      "      name: '@deepseek-ai/dsh-agent-preset'",
      "      config:",
      "        id: shared",
      "        plugins:",
      "          - id: gokifu-compact",
      "            name: 'dsh-gokifu-compact/engine'",
      "            config:",
      ...maxLine,
      "",
    ].join("\n");
    const b1 = nodePath.join(desktopDir, "node_modules", "b1");
    const b2 = nodePath.join(desktopDir, "node_modules", "b2");
    nodeFs.mkdirSync(b1, { recursive: true });
    nodeFs.mkdirSync(b2, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(b1, "package.json"), JSON.stringify({ name: "b1", dsh: { bundle: { patch: "./cordis.patch.yml" } } }));
    nodeFs.writeFileSync(nodePath.join(b2, "package.json"), JSON.stringify({ name: "b2", dsh: { bundle: { patch: "./cordis.patch.yml" } } }));
    const p1 = nodePath.join(b1, "cordis.patch.yml");
    const p2 = nodePath.join(b2, "cordis.patch.yml");
    nodeFs.writeFileSync(p1, mkPreset(["              maxTokens: 8192"]));
    nodeFs.writeFileSync(p2, mkPreset(["              maxTokens: 4096"]).replace("            config:\n              maxTokens: 4096", "            config: { maxTokens: 4096 }"));
    let error = null;
    try { saveConfig({ maxTokens: "2048" }, { home, profile: "desktop" }); } catch (e) { error = e; }
    t.ok(error !== null, "非法 preset 必须拒绝整个保存");
    t.includes(String(error?.message ?? ""), p2, "错误必须点名无法解析的第二个 preset p2");
    t.includes(String(error?.message ?? ""), "无法安全解析", "错误说明无法安全解析");
    t.eq(nodeFs.existsSync(`${p1}.pending`), false, "第一个合法 preset 也不得残留 pending");
    t.eq(nodeFs.existsSync(`${p2}.pending`), false, "非法 preset 不得写 pending");
    t.eq(nodeFs.readdirSync(b1).filter((n) => n.includes(".bak-")).length, 0, "校验失败前不得为 b1 写备份");
    t.eq(nodeFs.readdirSync(b2).filter((n) => n.includes(".bak-")).length, 0, "校验失败前不得为 p2 写备份");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};
