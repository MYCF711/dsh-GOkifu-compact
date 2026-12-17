/**
 * coderabbit-r14-fixes.test.mjs —— 第四轮 CodeRabbit 整体审查（review 6376367852）回归。
 * 纯函数 / 临时目录 / 假宿主端口，不启动 DSH、不访问网络。
 */
import nodeFs from "node:fs";
import nodeOs from "node:os";
import nodePath from "node:path";
import nodeZlib from "node:zlib";
import { spawnSync } from "node:child_process";
import nodeCrypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

import { addAgentNode, addEdge, addUserNode, createGraph } from "./graph-fixtures.mjs";
import { fromJSON, toJSON } from "../src/rooms/kifu-model.mjs";
import { createPersistStore, sessionPaths } from "../src/rooms/kifu-persist.mjs";
import { extractToolResultEvidence, settleToolResultFromEvidence } from "../src/rooms/keeper.mjs";
import { renderEngineBlock, parseEngineBlock, replaceCompactionBlock } from "../src/rooms/preset-format.mjs";
import { planForeignRows, readForeignPresetsSpecInfo, saveConfig, UI_API_SCHEMA_VERSION } from "../src/ui.mjs";
import { sanitizeSummaryIds } from "../src/rooms/fold-quality.mjs";
import { hasNativeCompaction, hasEngineCompaction, buildOverrideRow } from "../src/rooms/foreign-presets.mjs";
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
const HAS_ZSTD = typeof nodeZlib.zstdCompressSync === "function" && typeof nodeZlib.zstdDecompressSync === "function";

export const tests = {};

const presetWithForeign = (rawValueLines) => [
  "- insert:",
  "    - id: preset-demo",
  "      name: '@deepseek-ai/dsh-agent-preset'",
  "      config:",
  "        id: demo",
  "        plugins:",
  "          - id: gokifu-compact",
  "            name: 'dsh-gokifu-compact/engine'",
  "            config:",
  "              maxTokens: 8192",
  ...rawValueLines.map((line) => `              ${line}`),
  "",
].join("\n");

function writeActivePresetBundle(profileDir, name, patchText) {
  const pkgDir = nodePath.join(profileDir, "node_modules", name);
  nodeFs.mkdirSync(pkgDir, { recursive: true });
  nodeFs.writeFileSync(nodePath.join(pkgDir, "package.json"), JSON.stringify({ name, dsh: { bundle: { patch: "./cordis.patch.yml" } } }));
  nodeFs.writeFileSync(nodePath.join(pkgDir, "cordis.patch.yml"), patchText);
  return pkgDir;
}

tests["R14-01 UI：双引号 YAML 转义/十六进制/续行/换行折叠与未知转义拒绝，引号空白不误当全选"] = (t) => {
  const root = tmpDir("gokifu-r14-yaml-");
  try {
    const profileDir = nodePath.join(root, "profiles", "desktop");
    nodeFs.mkdirSync(profileDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(profileDir, "package.json"), JSON.stringify({ dsh: { profile: { bundles: ["b", "third"] } } }));
    const pkgDir = nodePath.join(profileDir, "node_modules", "b");
    nodeFs.mkdirSync(pkgDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(pkgDir, "package.json"), JSON.stringify({ name: "b", dsh: { bundle: { patch: "./cordis.patch.yml" } } }));
    writeActivePresetBundle(profileDir, "third", [
      "- insert:",
      "    - id: preset-third",
      "      name: '@deepseek-ai/dsh-agent-preset'",
      "      config:",
      "        id: third",
      "        plugins:",
      "          - id: compaction-basic",
      "            name: '@deepseek-ai/dsh-compaction-basic'",
      "",
    ].join("\n"));
    const patchFile = nodePath.join(pkgDir, "cordis.patch.yml");
    const read = (lines) => {
      nodeFs.writeFileSync(patchFile, presetWithForeign(lines));
      return readForeignPresetsSpecInfo(root, "desktop");
    };
    const unicode = read(['foreignPresets: "\\u0061ll"']);
    t.eq(unicode.error, null, `Unicode 转义应合法解析：${unicode.error}`);
    t.eq(unicode.value, "all", "\\u0061ll 解码为 all");
    const hex = read(['foreignPresets: "\\x61ll"']);
    t.eq(hex.value, "all", "\\x61ll 解码为 all");
    const cont = read(['foreignPresets: "all,\\', '  preset-x"']);
    t.eq(cont.error, null, `反斜杠续行应合法解析：${cont.error}`);
    t.eq(cont.value, "all,preset-x", "反斜杠换行 + 缩进被吞掉后拼接");
    const folded = read(['foreignPresets: "all,', '  preset-x"']);
    t.eq(folded.value, "all, preset-x", "未转义换行按 YAML 折叠为空格");
    const unknown = read(['foreignPresets: "\\q"']);
    t.ok(typeof unknown.error === "string" && unknown.error.includes("无法解析"), "未知转义必须拒绝而不是去掉反斜杠");
    t.eq(unknown.value, "", "拒绝时配置值为空保留旧覆盖");
    const leadingTab = read(['foreignPresets: "\\tall"']);
    t.eq(leadingTab.error, null, `\\t 转义合法：${leadingTab.error}`);
    t.eq(leadingTab.value, "\tall", "引号内前导 tab 必须保留，不能被 trim 成 all");
    t.eq(leadingTab.value === "all", false, "带空白引号值不得被误认为全选 all");
    nodeFs.writeFileSync(patchFile, presetWithForeign(['foreignPresets: "all"']));
    const allPlan = planForeignRows(root, "desktop");
    t.eq(allPlan.planningError ?? null, null, `all 应能正常规划：${allPlan.planningError}`);
    t.eq(allPlan.rows.some((row) => row.id === "preset-third"), true, "all 必须生成第三方 preset 覆盖行");
    nodeFs.writeFileSync(patchFile, presetWithForeign(['foreignPresets: "\\tall"']));
    const tabPlan = planForeignRows(root, "desktop");
    t.eq(tabPlan.planningError ?? null, null, `带前导 tab 的 all 按普通 id 规划：${tabPlan.planningError}`);
    t.eq(tabPlan.rows.length, 0, "\\tall 不得生成任何覆盖行（不得 trim 成全选）");
    t.eq(tabPlan.unknown.includes("all"), true, "被当作普通 id all 并报告未知");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["R14-02 UI：活动 bundle 清单损坏/缺失导致 preset 扫描不完整时 saveConfig 拒绝备份与 pending"] = (t) => {
  for (const mode of ["malformed", "missing"]) {
    const root = tmpDir(`gokifu-r14-save-${mode}-`);
    try {
      const profileDir = nodePath.join(root, "profiles", "desktop");
      nodeFs.mkdirSync(profileDir, { recursive: true });
      nodeFs.writeFileSync(nodePath.join(profileDir, "package.json"), JSON.stringify({ dsh: { profile: { bundles: ["bad"] } } }));
      const pkgDir = nodePath.join(profileDir, "node_modules", "bad");
      nodeFs.mkdirSync(pkgDir, { recursive: true });
      const preset = [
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
      nodeFs.writeFileSync(nodePath.join(pkgDir, "cordis.patch.yml"), preset);
      if (mode === "malformed") nodeFs.writeFileSync(nodePath.join(pkgDir, "package.json"), "{ bad json");
      let error = null;
      try { saveConfig({ maxTokens: "4096" }, { home: root, profile: "desktop" }); } catch (e) { error = e; }
      t.ok(error !== null, `${mode}: 扫描不完整必须拒绝保存`);
      t.includes(String(error?.message ?? ""), "无法", `${mode}: 错误应说明无法读取/扫描`);
      t.eq(nodeFs.existsSync(`${nodePath.join(pkgDir, "cordis.patch.yml")}.pending`), false, `${mode}: 不得写 pending`);
      t.eq(nodeFs.readdirSync(pkgDir).some((n) => n.includes(".bak-")), false, `${mode}: 不得写备份`);
    } finally {
      nodeFs.rmSync(root, { recursive: true, force: true });
    }
  }
};

tests["R14-03 preset-format：含控制字符/换行/反斜杠/引号的标量 renderEngineBlock↔parseEngineBlock 严格往返"] = (t) => {
  const bs = String.fromCharCode(92);
  const tricky = ["a", String.fromCharCode(10), "b", String.fromCharCode(9), "c", '"', "d", bs, "e", String.fromCharCode(1), "f", String.fromCharCode(0x85), "g", String.fromCharCode(0x2028), "h", String.fromCharCode(0x2029), "i"].join("");
  const config = { summaryMode: tricky, queryRecall: true, foreignPresets: "all, preset-x", maxTokens: 4096 };
  const block = renderEngineBlock(config);
  const parsed = parseEngineBlock(block);
  t.eq(parsed?.configError, undefined, `渲染块必须可被重新解析：${parsed?.configError}`);
  t.eq(parsed.config.summaryMode, tricky, "控制字符/换行/反斜杠/引号必须逐字往返");
  t.eq(parsed.config.queryRecall, true, "布尔值往返");
  t.eq(parsed.config.foreignPresets, "all, preset-x", "带逗号字面字符串往返");
  t.eq(parsed.config.maxTokens, 4096, "数字往返");
  t.eq(UI_API_SCHEMA_VERSION, 2, "新增 foreignPresetsSource 后 UI API 契约版本为 2");
};

tests["R14-04 foreign-presets：metadata.examples 与 persona.suffix 块标量示例不被当成真实压缩成员/引擎"] = (t) => {
  const lines = [
    "- id: preset-structured",
    "  name: '@deepseek-ai/dsh-agent-preset'",
    "  config:",
    "    id: structured",
    "    metadata:",
    "      examples:",
    "        - id: preset-example",
    "          config:",
    "            plugins:",
    "              - id: compaction-basic",
    "                name: '@deepseek-ai/dsh-compaction-basic'",
    "    plugins:",
    "      - id: persona",
    "        name: '@deepseek-ai/dsh-persona'",
    "        config:",
    "          suffix: |-",
    "            - id: compaction-basic",
    "              name: '@deepseek-ai/dsh-compaction-basic'",
    "            - id: gokifu-compact",
    "              name: 'dsh-gokifu-compact/engine'",
    "      - id: compaction",
    "        name: cordis:group",
    "        group: true",
    "        config:",
    "          - id: compaction-basic",
    "            name: '@deepseek-ai/dsh-compaction-basic'",
    "",
  ];
  const text = lines.join("\n");
  t.eq(hasNativeCompaction(text), true, "真实 group 子成员 compaction-basic 被识别；metadata/块标量示例不算");
  t.eq(hasEngineCompaction(text), false, "persona.suffix 块标量里的引擎示例不能被当成已接管");
  const row = buildOverrideRow({ id: "preset-structured", text, indent: 0 });
  t.ok(row !== null, "只替换真实 compaction-basic 成员");
  t.includes(row.text, "id: gokifu-compact\n            name: 'dsh-gokifu-compact/engine'", "真实成员两行被替换");
  t.includes(row.text, "            - id: compaction-basic\n              name: '@deepseek-ai/dsh-compaction-basic'", "块标量示例逐字保留");
  t.includes(row.text, "              - id: compaction-basic\n                name: '@deepseek-ai/dsh-compaction-basic'", "metadata 示例逐字保留");
  // replaceCompactionBlock 用独立夹具：仅含块标量示例与真实目标成员，传入相对缩进的替换行，
  // 断言示例正文逐字保留、只有真实成员按原缩进被替换。
  const replaceInput = [
    "- id: preset-replace",
    "  config:",
    "    plugins:",
    "      - id: persona",
    "        config:",
    "          suffix: |-",
    "            - id: compaction-basic",
    "              name: '@deepseek-ai/dsh-compaction-basic'",
    "      - id: compaction",
    "        group: true",
    "        config:",
    "          - id: compaction-basic",
    "            name: '@deepseek-ai/dsh-compaction-basic'",
    "",
  ].join("\n");
  const replaced = replaceCompactionBlock(replaceInput, ["- id: gokifu-compact", "  name: 'dsh-gokifu-compact/engine'"]);
  t.includes(replaced ?? "", "          - id: gokifu-compact\n            name: 'dsh-gokifu-compact/engine'", "真实 compaction 成员按原缩进替换为 gokifu-compact");
  t.includes(replaced ?? "", "          suffix: |-\n            - id: compaction-basic\n              name: '@deepseek-ai/dsh-compaction-basic'", "块标量头与示例正文原样保留");
  t.eq((replaced?.match(/id: gokifu-compact/g) ?? []).length, 1, "只替换一个真实目标成员，示例不得被改写");
};

tests["R14-05 historyOrphans：只落最小结算证据、fromJSON 清洗旧事件且可据此结算待补工具边"] = (t) => {
  const g = createGraph({ sessionId: "fixture-r14", cwd: "/tmp" });
  const u = addUserNode(g, { seq: 1, text: "开始" });
  const event = {
    type: "tool/result",
    seq: 9,
    data: {
      message: {
        id: "r1",
        role: "tool",
        toolCallId: "c1",
        source: { kind: "tool", callId: "c1" },
        content: [{ type: "text", text: "_HEAD_SECRET_SHOULD_NOT_BE_STORED\nFAILED\n" + "B".repeat(500) + "_TAIL_SECRET_SHOULD_NOT_BE_STORED\n[exit code: 1]" }],
        isError: true,
      },
    },
  };
  const evidence = extractToolResultEvidence(event);
  t.ok(evidence !== null, "工具结果可提取最小证据");
  t.eq(evidence.callId, "c1", "保留 callId");
  t.eq(evidence.seq, 9, "保留 seq");
  const evidenceJson = JSON.stringify(evidence);
  t.eq(evidence.event, undefined, "证据对象不得含原始 event");
  t.eq(evidence.message, undefined, "证据对象不得含原始 message");
  t.eq(evidenceJson.includes("_HEAD_SECRET_SHOULD_NOT_BE_STORED"), false, "证据只留长度受限摘要，不得在截断后保存工具输出开头正文");
  t.eq(evidenceJson.includes("_TAIL_SECRET_SHOULD_NOT_BE_STORED"), false, "证据只留长度受限摘要，不得保存完整工具输出正文");
  t.eq(evidenceJson.includes("content"), false, "证据不得包含消息 content 结构");
  for (const [kind, verdict] of Object.entries(evidence.verdicts ?? {})) {
    t.eq(verdict?.errorSnippet ?? "", "", `${kind} verdict 的 errorSnippet 必须为空（不能把截断正文当错误摘要保存）`);
  }
  t.ok((evidence.verdicts.shell?.errorSnippet ?? "").length <= 400, "错误摘要最多 400 字符");
  t.ok(evidence.verdicts.shell?.result === "failure", "按工具类别预计算 shell 失败结论");

  g.historyOrphans = [
    { callId: "old", seq: 3, event: { type: "tool/result", data: { content: "OLD_RAW_EVENT_BODY" } } },
    { callId: "c1", seq: 9, verdicts: evidence.verdicts },
  ];
  const clean = fromJSON(toJSON(g));
  t.eq(clean.historyOrphans.length, 1, "旧版含 event 的孤儿条目在加载边界被丢弃，仅保留有效证据");
  t.eq(clean.historyOrphans[0].callId, "c1", "有效证据 callId 保留");
  t.eq(JSON.stringify(clean).includes("OLD_RAW_EVENT_BODY"), false, "清洗后图中不再有旧事件正文");

  const edgeId = addEdge(clean, { from: u.id, intent: "跑命令", evidence: { start: 1 } });
  const state = {
    pendingEdges: new Map([["c1", edgeId]]),
    callInfo: new Map([["c1", { name: "bash" }]]),
    toolNameByCall: new Map([["c1", "bash"]]),
  };
  const settled = settleToolResultFromEvidence(clean, state, clean.historyOrphans[0]);
  t.eq(settled.changed, true, "重启后可用最小证据结算对应待补边");
  t.eq(state.pendingEdges.has("c1"), false, "结算后移出 pendingEdges");
  t.eq(clean.edges[edgeId].result, "failure", "按 shell 类别恢复 failure 结果");
  t.eq(clean.edges[edgeId].evidence?.end, 9, "恢复结果结束 seq");
};

tests["R14-06 fold-quality：WWW/内部 IPv6/配对括号 URL 全保护，全角标点切分多个 URL，未知独立 ID 仍清除"] = (t) => {
  const g = createGraph({ sessionId: "fixture-r14-url", cwd: "/tmp" });
  addAgentNode(g, { seq: 1, text: "x" });
  const input = "WWW.Example.COM/a/n9999 与 https://[::1]/n9999、https://example.com/a_(n9999)；https://x/y/n9999。结尾 n9999";
  const result = sanitizeSummaryIds(input, g, { start: 1, end: 5 });
  t.eq(result.text, "WWW.Example.COM/a/n9999 与 https://[::1]/n9999、https://example.com/a_(n9999)；https://x/y/n9999。结尾 n?", "所有 URL 形态（大小写 WWW、IPv6、配对括号、全角标点分隔）内 ID 都受保护");
  t.eq(JSON.stringify(result.removed), JSON.stringify(["n9999"]), "只清除独立未知 ID");
};

tests["R14-07 session-scan：JSON 与文本输出显式暴露 badFrames/complete，供脚本判断日志完整性"] = (t) => {
  if (!HAS_ZSTD) { t.skip("当前 Node 运行时不具备 zstd 压缩/解压能力"); return; }
  const root = tmpDir("gokifu-r14-scan-");
  try {
    const file = nodePath.join(root, "session.v4.jsonl.zstd");
    const good = nodeZlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ type: "user/message", seq: 1 })}\n`));
    const bad = Buffer.from(nodeZlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ type: "user/message", seq: 2 })}\n`)));
    bad[0] = 0x00;
    nodeFs.writeFileSync(file, Buffer.concat([good, bad]));
    const script = nodePath.join(ROOT, "scripts", "session-scan.mjs");
    const jsonRun = spawnSync(process.execPath, [script, "--file", file, "--json"], { encoding: "utf8" });
    t.eq(jsonRun.status, 1, `不完整日志（坏帧）必须非零退出，供脚本判断：${jsonRun.stderr}`);
    const payload = JSON.parse(jsonRun.stdout);
    t.ok(payload.badFrames >= 1, "JSON 显式包含 badFrames≥1");
    t.eq(payload.complete, false, "存在坏帧时 complete=false");
    const textRun = spawnSync(process.execPath, [script, "--file", file], { encoding: "utf8" });
    t.eq(textRun.status, 1, `文本模式遇到坏帧也应非零退出：${textRun.stderr}`);
    t.includes(textRun.stdout, "坏帧 1", "文本输出显示坏帧数");
    t.includes(textRun.stdout, "日志不完整", "文本输出显式提示日志不完整");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["R14-08 engine：历史 delta 暂不可读时不启动快照回放、保留 cutoff/historyPending；恢复后合并 delta 且不重复 seq2"] = async (t) => {
  if (!HAS_ZSTD) { t.skip("当前 Node 运行时不具备 zstd 压缩/解压能力"); return; }
  const root = tmpDir("gokifu-r14-delta-");
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  try {
    const { Engine } = await loadEngine();
    const sid = "r14-delta-unreadable";
    const ctx = makeCtx();
    const seedEngine = new Engine(ctx, { graphDir: nodePath.join(root, "chess-context"), auto: false });
    const deltas = sessionPaths(seedEngine.persist.root, sid);
    nodeFs.mkdirSync(deltas.dir, { recursive: true });
    const base = createGraph({ sessionId: sid, cwd: "/tmp" });
    t.eq(seedEngine.persist.flush({ id: sid }, base, { full: true }).ok, true, "先写空基线");
    addUserNode(base, { seq: 2, text: "delta 里的旧历史" });
    t.eq(seedEngine.persist.flush({ id: sid }, base, {}).ok, true, "再写一条含旧历史的 delta");
    // 写入配套的本地会话日志：若误走快照/日志回放，会补出两条消息并消耗快照次数
    const logFile = nodePath.join(root, "sessions", "--proj--", `session-${sid}`, "session.v4.jsonl.zstd");
    nodeFs.mkdirSync(nodePath.dirname(logFile), { recursive: true });
    const oldLine = (seq, text) => JSON.stringify({ type: "user/message", seq, data: { id: `u${seq}`, role: "user", content: [{ type: "text", text }], source: { kind: "prompt", rpcId: `r${seq}` } } });
    const header = JSON.stringify({ type: "session", version: 4, id: `session-${sid}`, cwd: "/tmp" });
    nodeFs.writeFileSync(logFile, Buffer.concat([header, oldLine(2, "日志旧历史"), oldLine(6, "第二条旧历史"), JSON.stringify({ type: "assistant/message", seq: 7, data: { message: { id: "a1", role: "assistant", content: [{ type: "text", text: "答" }], source: { kind: "model", provider: "p", model: "m" } } } }), JSON.stringify({ type: "system/message", seq: 8, data: {} }), JSON.stringify({ type: "turn/end", seq: 9, data: {} })].map((line) => nodeZlib.zstdCompressSync(Buffer.from(`${line}\n`)))));

    const originalRead = nodeFs.readFileSync;
    let failDelta = true;
    nodeFs.readFileSync = function injectedDeltaRead(file, ...args) {
      if (failDelta && String(file) === deltas.deltaFile) {
        const error = new Error("injected delta EIO");
        error.code = "EIO";
        throw error;
      }
      return originalRead.call(this, file, ...args);
    };
    let engine;
    try {
      const ctx2 = makeCtx();
      const infos = [];
      ctx2.logger.info = (m) => infos.push(String(m));
      engine = new Engine(ctx2, { graphDir: nodePath.join(root, "chess-context"), auto: false });
      let snapshotCalls = 0;
      const session = { id: sid, seq: 11, snapshotEvents: () => { snapshotCalls += 1; throw new Error("snapshot should not be called while delta unreadable"); } };
      await ctx2.emitRaw("session/event", session, {
        type: "user/message",
        seq: 10,
        data: { id: "u10", role: "user", content: [{ type: "text", text: "当前事件" }], source: { kind: "prompt", rpcId: "r10" } },
      });
      const g = engine.graphs.get(sid);
      const st = engine.runtime.get(sid);
      const userSeqs = () => Object.values(g.nodes).filter((n) => n.kind === "user").map((n) => n.seq).sort((a, b) => a - b);
      t.eq(JSON.stringify(userSeqs()), JSON.stringify([10]), "delta 不可读时不得快照回放旧历史，只落当前事件");
      t.eq(g.historyPending, 10, "保留 cutoff 到 historyPending");
      t.eq(st.rehydratePending, true, "运行态保持待补");
      t.eq(st.rehydrateCutoff, 10, "运行态保留 cutoff");
      t.eq(infos.some((m) => m.includes("snapshotEvents")), false, "不得记录快照来源回放");
      t.eq(snapshotCalls, 0, "delta 不可读时不得调用宿主 snapshotEvents");
      t.eq(JSON.stringify(userSeqs()), JSON.stringify([10]), "当前事件未重复");

      failDelta = false;
      const session2 = { id: sid, seq: 12, snapshotEvents: () => { snapshotCalls += 1; throw new Error("snapshot should not be called after delta recovery"); } };
      await ctx2.emitRaw("session/event", session2, {
        type: "user/message",
        seq: 11,
        data: { id: "u11", role: "user", content: [{ type: "text", text: "恢复后的新事件" }], source: { kind: "prompt", rpcId: "r11" } },
      });
      const g2 = engine.graphs.get(sid);
      const st2 = engine.runtime.get(sid);
      const seqs = Object.values(g2.nodes).filter((n) => n.kind === "user").map((n) => n.seq).sort((a, b) => a - b);
      t.eq(JSON.stringify(seqs), JSON.stringify([2, 6, 10, 11]), "恢复后用户 seq 完整且恰为 [2,6,10,11]");
      t.eq(new Set(seqs).size, seqs.length, `恢复后同一 seq 不得出现重复用户节点：${JSON.stringify(seqs)}`);
      t.eq(seqs.filter((s) => s === 2).length, 1, "delta 中 seq2 与回放/合并结果只保留一份");
      const seq2User = Object.values(g2.nodes).find((n) => n.kind === "user" && n.seq === 2);
      t.eq(seq2User?.text, "delta 里的旧历史", "唯一 seq2 用户节点的正文必须来自 delta 旧历史，而不是日志回放正文");
      t.eq(seq2User?.text === "日志旧历史", false, "不得被日志中的同 seq 正文覆盖");
      t.eq(seqs.includes(11), true, "恢复后的当前事件正常落账");
      t.eq(g2.historyPending ?? 0, 0, "恢复后 historyPending 已清除");
      t.eq(st2?.rehydratePending, false, "恢复后运行态不再待补");
      t.eq(snapshotCalls, 0, "恢复后也不应回头调用宿主快照（第二次事件带探针）");
    } finally {
      nodeFs.readFileSync = originalRead;
      if (engine) for (const timer of engine.flushTimers.values()) clearTimeout(timer);
    }
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["R14-09 CLI：apply-pending-preset 子命令经 npm bin 入口转发到真实脚本"] = (t) => {
  const root = tmpDir("gokifu-r14-cli-");
  try {
    const home = nodePath.join(root, "home");
    const profileDir = nodePath.join(home, "profiles", "web");
    nodeFs.mkdirSync(profileDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(profileDir, "package.json"), JSON.stringify({ dsh: { profile: { bundles: ["demo"] } } }));
    const desktopDir = nodePath.join(home, "profiles", "desktop");
    nodeFs.mkdirSync(desktopDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(desktopDir, "package.json"), JSON.stringify({ dsh: { profile: { bundles: ["demo"] } } }));
    const desktopPkg = writeActivePresetBundle(desktopDir, "demo", [
      "- insert:",
      "    - id: preset-demo",
      "      name: '@deepseek-ai/dsh-agent-preset'",
      "      config:",
      "        id: demo",
      "        plugins:",
      "          - id: gokifu-compact",
      "            name: 'dsh-gokifu-compact/engine'",
      "            config:",
      "              maxTokens: 8192",
      "",
    ].join("\n"));
    const desktopLive = nodePath.join(desktopPkg, "cordis.patch.yml");
    const desktopPendingText = nodeFs.readFileSync(desktopLive, "utf8").replace("maxTokens: 8192", "maxTokens: 2048");
    writePendingWithMeta(desktopLive, desktopPendingText);
    const desktopLiveBefore = nodeFs.readFileSync(desktopLive, "utf8");
    const pkgDir = writeActivePresetBundle(profileDir, "demo", [
      "- insert:",
      "    - id: preset-demo",
      "      name: '@deepseek-ai/dsh-agent-preset'",
      "      config:",
      "        id: demo",
      "        plugins:",
      "          - id: gokifu-compact",
      "            name: 'dsh-gokifu-compact/engine'",
      "            config:",
      "              maxTokens: 8192",
      "",
    ].join("\n"));
    const live = nodePath.join(pkgDir, "cordis.patch.yml");
    const pendingText = nodeFs.readFileSync(live, "utf8").replace("maxTokens: 8192", "maxTokens: 2048");
    writePendingWithMeta(live, pendingText);
    const cli = nodePath.join(ROOT, "scripts", "cli.mjs");
    const run = spawnSync(process.execPath, [cli, "apply-pending-preset", "--write", "--home", home, "--profile", "web"], { encoding: "utf8" });
    t.eq(run.status, 0, `CLI 子命令应转发并成功：${run.stdout}\n${run.stderr}`);
    t.eq(nodeFs.readFileSync(live, "utf8"), pendingText, "web 的 pending 已应用到 web 实时 preset");
    t.eq(nodeFs.existsSync(`${live}.pending`), false, "web 应用后清理 pending");
    t.eq(nodeFs.readFileSync(desktopLive, "utf8"), desktopLiveBefore, "desktop 实时 preset 不得被默认 profile 误改");
    t.eq(nodeFs.readFileSync(`${desktopLive}.pending`, "utf8"), desktopPendingText, "desktop 的 pending 保持原样");
    t.eq(nodeFs.existsSync(`${desktopLive}.pending.meta.json`), true, "desktop 的 pending 元数据保持原样");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};
