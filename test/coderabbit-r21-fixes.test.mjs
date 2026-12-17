/**
 * coderabbit-r21-fixes.test.mjs —— 第二十一轮 CodeRabbit 全量审查修复回归。
 * 离线单元 / 临时目录夹具：不启动 DSH、不访问网络。
 */
import nodeFs from "node:fs";
import nodeOs from "node:os";
import nodePath from "node:path";

import { normalizeHistoryHandoffs } from "../src/rooms/kifu-model.mjs";
import { resultKindForValueFacts } from "../src/rooms/tool-value-facts.mjs";
import { findCompactionPluginMembers, hasExternalAnchorReference } from "../src/rooms/yaml-block-scalar.mjs";
import { parseEngineBlock, replaceAllCompactionBlocks, replaceCompactionBlock, rewriteEngineNamesDetailed } from "../src/rooms/preset-format.mjs";
import { isKnownStopped, STOPPED_REASONS } from "../src/rooms/offline-fold.mjs";
import { readForeignPresetsSpecInfo } from "../src/ui.mjs";

const tmpDir = (prefix) => nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), prefix));
export const tests = {};

tests["R21-01 历史交接只持久化白名单字段，去掉 args 且不再截断 100 条"] = (t) => {
  const raw = Array.from({ length: 130 }, (_, i) => ({
    edgeId: `e${i}`,
    callId: `c${i}`,
    name: "write_file",
    args: { path: "/private/secret.txt", content: `PRIVATE-CONTENT-${i}` },
    readShaped: i % 2 === 0,
  }));
  const clean = normalizeHistoryHandoffs(raw);
  t.eq(clean.length, 130, "超过 100 条的交接项必须全部保留");
  const serialized = JSON.stringify(clean);
  t.eq(serialized.includes("PRIVATE-CONTENT"), false, "完整工具实参不得写入棋谱交接记录");
  t.eq(serialized.includes("/private/secret.txt"), false, "私有路径也不得写入交接记录");
  const allowedKeys = ["edgeId", "callId", "name", "readShaped"];
  for (const [index, item] of clean.slice(0, 4).entries()) {
    t.eq(item.edgeId, `e${index}`, `第 ${index} 条 edgeId`);
    t.eq(item.callId, `c${index}`, `第 ${index} 条 callId`);
    t.eq(item.name, "write_file", `第 ${index} 条name`);
    t.eq(item.readShaped, index % 2 === 0, `第 ${index} 条 readShaped`);
    t.eq(Object.keys(item).every((key) => allowedKeys.includes(key)), true, `第 ${index} 条只含白名单字段：${Object.keys(item).join(",")}`);
    t.eq(Object.keys(item).length, 4, `第 ${index} 条包含全部四个白名单字段`);
  }
  const edgeOnly = normalizeHistoryHandoffs([{ edgeId: "e9", args: { token: "x" } }]);
  t.eq(JSON.stringify(edgeOnly), JSON.stringify([{ edgeId: "e9" }]), "无 callId 的边只留 edgeId");
};

tests["R21-02 恢复项缺 args 且无 readShaped 时禁用 GitHub 默认 GET 弱读回退"] = (t) => {
  const verdict = { result: "unverified", weak: null };
  t.eq(resultKindForValueFacts(verdict, "github", undefined, true), "weak", "已持久化 readShaped=true 时恢复弱读");
  t.eq(resultKindForValueFacts(verdict, "github", undefined, false), "unverified", "readShaped=false 时禁止弱读回退");
  t.eq(resultKindForValueFacts(verdict, "github", { method: "GET" }), "weak", "现有显式 GET 支持保留");
  t.eq(resultKindForValueFacts(verdict, "github", { method: "POST" }), "unverified", "POST 不弱读");
  t.eq(resultKindForValueFacts({ result: "unverified", weak: "read" }, "github", undefined, false), "read", "classify 自身 weak 仍优先");
  t.eq(isKnownStopped("history-pending"), true, "history-pending 是登记的离线停止原因");
  t.eq(Object.keys(STOPPED_REASONS).includes("history-pending"), true, "协议表包含 history-pending");
};

tests["R21-03 多行引号内锚点文本不参与真实锚点判定，块内先定义后引用仍放行"] = (t) => {
  const quotedFake = [
    "- id: preset-anchor-demo",
    "  config:",
    '    suffix: "第一行',
    "      &shared 只是字面文本",
    '      *shared 也只是字面文本"',
    "",
  ].join("\n");
  t.eq(hasExternalAnchorReference(quotedFake), false, "多行双引号正文中的 & / * 不得当成真实锚点");
  const quotedPlusRealExternal = quotedFake.replace('      *shared 也只是字面文本"', '      *shared 也只是字面文本"\n    use: *shared');
  t.eq(hasExternalAnchorReference(quotedPlusRealExternal), true, "引号正文里的 &shared 不得为真实字段 *shared 背书");
  const internal = [
    "- id: preset-anchor-demo",
    "  config:",
    "    defaults: &local",
    "      a: 1",
    "    use: *local",
    "",
  ].join("\n");
  t.eq(hasExternalAnchorReference(internal), false, "块内先定义后引用继续放行");
  const quotedInternalThenExternal = quotedPlusRealExternal.replace("    use: *shared", "    use: *other");
  t.eq(hasExternalAnchorReference(quotedInternalThenExternal), true, "即使引号内写成 *shared，真实字段引用 *other 仍判外部锚点");
};

tests["R21-04 单独短横 + 下一行 id 的原生压缩成员可完整定位、替换并保留 metadata/disabled"] = (t) => {
  const preset = [
    "- id: preset-demo",
    "  name: '@deepseek-ai/dsh-agent-preset'",
    "  config:",
    "    plugins:",
    "      - id: compaction-basic",
    "        name: '@deepseek-ai/dsh-compaction-basic'",
    "      -",
    "        id: compaction-basic",
    "        name: '@deepseek-ai/dsh-compaction-basic'",
    "    metadata:",
    "      keep: true",
    "",
  ].join("\n");
  const located = findCompactionPluginMembers(preset.split("\n"));
  t.eq(located.structured, true, "结构化 preset 被识别");
  t.eq(located.members.length, 2, "两种短横写法都定位到压缩成员");
  const replaced = replaceAllCompactionBlocks(preset, ["- id: gokifu-compact", "  name: dsh-gokifu-compact/engine"]);
  t.eq(replaced.count, 2, "两条原生压缩成员都替换");
  t.eq(replaced.text.includes("compaction-basic"), false, "不残留未替换的原生压缩");
  t.includes(replaced.text, "    metadata:\n      keep: true", "同列后续字段 metadata 原样保留");
  const single = preset.split("\n").slice(0, 6).join("\n") + "\n";
  t.eq(replaceCompactionBlock(single, ["- id: gokifu-compact"]) !== null, true, "仅一条成员且使用单行写法可替换");
  const dashOnlySingle = [
    "- id: preset-demo",
    "  config:",
    "    plugins:",
    "      -",
    "        id: compaction-basic",
    "        name: '@deepseek-ai/dsh-compaction-basic'",
    "    metadata:",
    "      keep: true",
    "",
  ].join("\n");
  const narrowed = replaceCompactionBlock(dashOnlySingle, ["- id: gokifu-compact", "  name: dsh-gokifu-compact/engine"]);
  t.ok(typeof narrowed === "string", "仅一条单独短横成员也可替换");
  t.includes(narrowed, "    metadata:\n      keep: true", "单条替换也保留 metadata");
  const disabledText = preset.replace(
    "      - id: compaction-basic\n        name: '@deepseek-ai/dsh-compaction-basic'",
    "      - id: compaction-basic\n        name: '@deepseek-ai/dsh-compaction-basic'\n        disabled: true",
  );
  const preserved = replaceCompactionBlock(disabledText, ["- id: gokifu-compact", "  name: dsh-gokifu-compact/engine"]);
  t.includes(preserved, "      - id: gokifu-compact\n        disabled: true", "原生 disabled: true 在替换后保留并紧跟新 id");
};

tests["R21-05 引擎块按解码后的引号键读取 config，非法键报 configError"] = (t) => {
  const quoted = [
    "- id: gokifu-compact",
    '  name: "dsh-gokifu-compact/engine"',
    '  "\\u0063onfig":',
    "    retainRatio: 0.23",
    "",
  ].join("\n");
  const parsed = parseEngineBlock(quoted);
  t.eq(parsed?.configError, undefined, "Unicode 转义的 config 键可解码");
  t.eq(parsed?.config?.retainRatio, 0.23, "解码键后的配置值被读取");
  const broken = [
    "- id: gokifu-compact",
    "  name: dsh-gokifu-compact/engine",
    '  "\\xZZ":',
    "    retainRatio: 0.23",
    "",
  ].join("\n");
  const bad = parseEngineBlock(broken);
  t.ok(typeof bad?.configError === "string" && bad.configError.includes("无法解码"), "无法解码的键必须拒绝暂存而不是返回成功空配置");
  const blockWithExample = [
    "- id: gokifu-compact",
    "  name: dsh-gokifu-compact/engine",
    "  config:",
    "    persona:",
    "      suffix: |",
    "        - id: gokifu-compact",
    "          name: 'dsh-gokifu-compact'",
    "",
  ].join("\n");
  const rewritten = rewriteEngineNamesDetailed(blockWithExample);
  t.eq(rewritten.ok, true, "块标量示例不影响结构化定位");
  t.eq(rewritten.changed, false, "真实引擎已是新入口，块标量中的旧入口示例不迁移");
  t.eq(rewritten.text, null, "无需改动时返回 null 原文不变");
};

tests["R21-06 foreignPresets 拒绝映射值，普通标量续行拼成完整选择"] = (t) => {
  const root = tmpDir("gokifu-r21-foreign-");
  try {
    const profileDir = nodePath.join(root, "profiles", "desktop");
    nodeFs.mkdirSync(profileDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(profileDir, "package.json"), JSON.stringify({ dsh: { profile: { bundles: ["b"] } } }));
    const pkgDir = nodePath.join(profileDir, "node_modules", "b");
    nodeFs.mkdirSync(pkgDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(pkgDir, "package.json"), JSON.stringify({ name: "b", dsh: { bundle: { patch: "./cordis.patch.yml" } } }));
    const patchFile = nodePath.join(pkgDir, "cordis.patch.yml");
    const write = (...valueLines) => {
      const text = [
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
        ...valueLines.map((line) => `              ${line}`),
        "",
      ].join("\n");
      nodeFs.writeFileSync(patchFile, text, "utf8");
      return readForeignPresetsSpecInfo(root, "desktop");
    };
    const mapping = write("foreignPresets: {preset-hub: true}");
    t.ok(typeof mapping.error === "string" && mapping.error.length > 0, "映射值必须报解析错误，走保留旧覆盖路径");
    t.eq(mapping.value, "", "映射值不得被当成可用字符串");
    const flowMapping = write("foreignPresets: { preset-hub: true }");
    t.ok(typeof flowMapping.error === "string" && flowMapping.error.length > 0, "flow 映射同样拒绝");
    const continued = write("foreignPresets: preset-hub,", "  preset-ops");
    t.eq(continued.error, null, `普通标量续行应合法：${continued.error}`);
    t.eq(continued.value, "preset-hub, preset-ops", "两行普通标量按 YAML 折行规则合并为完整选择");
    const singleLine = write("foreignPresets: 'preset-hub, preset-ops'");
    t.eq(singleLine.value, "preset-hub, preset-ops", "单行写法与续行写法结果一致");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};
