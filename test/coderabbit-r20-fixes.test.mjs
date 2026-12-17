/**
 * coderabbit-r20-fixes.test.mjs —— Round20（review 6382875970）修复回归。
 * 离线单元测试：只动 os.tmpdir() 下的临时目录。
 */
import nodeFs from "node:fs";
import nodeOs from "node:os";
import nodePath from "node:path";
import { createHash } from "node:crypto";
import { createGraph, addUserNodeId, toJSON } from "./graph-fixtures.mjs";
import { createPersistStore, sessionPaths } from "../src/rooms/kifu-persist.mjs";
import {
  parseEngineBlock,
  renderEngineBlock,
  replaceAllCompactionBlocks,
  rewriteEngineName,
  rewriteEngineNamesDetailed,
} from "../src/rooms/preset-format.mjs";
import { hasDirectConfigField, hasExternalAnchorReference } from "../src/rooms/foreign-presets.mjs";
import { findCompactionPluginMembers } from "../src/rooms/yaml-block-scalar.mjs";
import { acquireHomePatchLock, stripManagedSection, MANAGED_MARKER } from "../src/rooms/user-patch.mjs";
import { extractPatchEntryIds } from "../scripts/doctor.mjs";
import { collectMessages } from "../src/rooms/offline-fold.mjs";

const tmpDir = (prefix) => nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), prefix));
const sha256 = (value) => createHash("sha256").update(value, "utf8").digest("hex");
export const tests = {};

tests["R20-01 preset-format：多引擎成员只改 name 值并保留锚点/注释；无法确认边界时拒绝"] = (t) => {
  const source = [
    "- insert:",
    "    - id: gokifu-compact",
    "      name: &eng 'dsh-gokifu-compact/engine' # 保留这段注释",
    "      config:",
    "        alias: *eng",
    "    - id: gokifu-compact",
    "      name: 'dsh-gokifu-compact'",
    "      config:",
    "        maxTokens: 10",
  ].join("\n");
  const result = rewriteEngineNamesDetailed(source);
  t.eq(result.ok, true, "所有成员的值边界都可确认");
  t.eq(result.changed, true, "旧入口名会被迁移");
  t.includes(result.text, "name: &eng 'dsh-gokifu-compact/engine' # 保留这段注释", "锚点、新值与行尾注释原样保留");
  t.includes(result.text, "alias: *eng", "config 中的别名引用未被破坏");
  t.eq((result.text.match(/dsh-gokifu-compact\/engine/g) ?? []).length, 2, "两个引擎成员都换成新入口");
  t.eq(rewriteEngineName(source), result.text, "兼容入口复用同一实现");

  const already = "- id: gokifu-compact\n  name: 'dsh-gokifu-compact/engine'\n";
  const noChange = rewriteEngineNamesDetailed(already);
  t.eq(noChange.ok, true, "已经是新入口仍成功");
  t.eq(noChange.changed, false, "无需改写时 changed=false");
  t.eq(rewriteEngineName(already), null, "兼容入口无变化返回 null");

  const unsafe = "- id: gokifu-compact\n  name:\n    nested: value\n";
  const bad = rewriteEngineNamesDetailed(unsafe);
  t.eq(bad.ok, false, "普通标量后还有更深缩进行时无法确认边界");
  t.eq(rewriteEngineName(unsafe), null, "不能安全迁移时返回 null 让安装器保留实时文件");
};

tests["R20-02 preset-format：replaceAllCompactionBlocks 替换全部块；U+0080 标量走双引号转义并可往返"] = (t) => {
  const block = [
    "- id: compaction-basic",
    "  name: '@deepseek-ai/dsh-compaction-basic'",
  ].join("\n");
  const source = `${block}\n- id: other\n\n${block}\n`;
  const replaced = replaceAllCompactionBlocks(source, ["- id: gokifu-compact", "  name: 'dsh-gokifu-compact/engine'"]);
  t.eq(replaced.count, 2, "两个 compaction-basic 块都被替换");
  t.eq(replaced.text.includes("compaction-basic"), false, "原文中没有残留旧块");
  t.includes(replaced.text, "- id: other", "其它成员原样保留");

  const rendered = renderEngineBlock({ auto: true, maxTokens: 8, note: "a\u0080b" });
  t.includes(rendered, '"a\\x80b"', "U+0080 必须转义成双引号标量，不能裸写");
  const parsed = parseEngineBlock(rendered);
  t.eq(parsed.config?.note, "a\u0080b", "解析后严格往返回原字符");
};

tests["R20-03 foreign-presets/yaml-block-scalar：config 带锚点仍识别为直接字段并参与成员扫描；flow 别名可检出"] = (t) => {
  const anchored = ["- id: preset-demo", "  config: &a", "    plugins:", "      - id: compaction-basic", "        name: x"].join("\n");
  t.eq(hasDirectConfigField(anchored, 0, 2), true, "config: &a 是直接字段");
  const blockScalar = ["- id: demo", "  config: |", "    config: fake", "    disabled: true"].join("\n");
  t.eq(hasDirectConfigField(blockScalar, 0, 2), true, "块标量头行的 config 仍是直接字段");
  t.eq(hasDirectConfigField(["- id: demo", "  config: |", "    nested: value"].join("\n"), 0, 2), true, "块标量头本身是 config 字段");

  const members = findCompactionPluginMembers(anchored.split("\n"));
  t.eq(members.structured, true, "带锚点的 config 仍被识别为结构化预设");
  t.eq(members.members.length, 1, "锚点行后的 plugins 成员仍能定位");
  t.eq(members.members[0].idIndex, 3, "成员索引指向 compaction-basic 行");

  t.eq(hasExternalAnchorReference('- id: x\n  config: {"k":*alias}'), true, "引号键紧贴冒号的 flow 别名可检出");
  t.eq(hasExternalAnchorReference("- id: x\n  note: plain &not-an-anchor"), false, "普通标量文本里的 & 不是锚点");
};

tests["R20-04 user-patch：keep 块标量尾部空白不被 stripManagedSection 吞掉；损坏 verified 锁不回收"] = (t) => {
  const keepText = "user:\n  note: |+\n    keep line\n\n";
  const withManaged = `${keepText}${MANAGED_MARKER}\n- id: preset-standard\n  config:\n    id: standard\n`;
  t.eq(stripManagedSection(withManaged), keepText, "缺少托管段后原文（含 keep 块标量尾部空行）逐字保留");
  const crlfBase = "a: 1\r\nb: 2";
  t.eq(stripManagedSection(`${crlfBase}\r\n${MANAGED_MARKER}\r\n- id: preset-standard\r\n`), crlfBase, "CRLF 只去掉标记占用的最后一根换行，原有行尾保留");

  const root = tmpDir("gokifu-r20-lock-");
  try {
    const homePatch = nodePath.join(root, "cordis.patch.yml");
    nodeFs.writeFileSync(homePatch, "- id: base\n", "utf8");
    const verifiedPath = `${homePatch}.lock-gokifu.verified`;
    nodeFs.writeFileSync(verifiedPath, "", "utf8");
    const lock1 = acquireHomePatchLock(homePatch);
    t.eq(lock1.ok, true, "主锁可获取");
    const verify1 = lock1.verify();
    t.eq(verify1.ok, false, "空 verified 标记必须判为 lock-lost");
    t.eq(verify1.reason, "lock-lost", "不得把空/损坏标记当成死亡进程回收");
    t.eq(nodeFs.existsSync(verifiedPath), true, "损坏标记保持原样，等待真正持有者/人工处理");
    lock1.release();

    nodeFs.writeFileSync(verifiedPath, "999999:1:dead-token", "utf8");
    const lock2 = acquireHomePatchLock(homePatch);
    t.eq(lock2.ok, true, "主锁可获取");
    const verify2 = lock2.verify();
    t.eq(verify2.ok, true, "格式合法且 pid 已死的旧 verified 标记可回收并重试成功");
    t.eq(nodeFs.readFileSync(verifiedPath, "utf8").startsWith("999999:"), false, "旧 token 已被本持有者替换");
    lock2.release();
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["R20-05 doctor/offline：独占一行 `-` 的 insert 子项可提取；collectMessages toSeq 限制区间"] = (t) => {
  const ids = extractPatchEntryIds("-\n  insert:\n    - id: preset-demo\n      name: x\n");
  t.eq(ids.includes("preset-demo"), true, "独占一行短横的顶层 insert 操作下的条目可提取");
  const events = [
    { type: "user/message", seq: 1, data: { message: { content: [{ type: "text", text: "一" }] } } },
    { type: "user/message", seq: 4, data: { message: { content: [{ type: "text", text: "四" }] } } },
    { type: "user/message", seq: 9, data: { message: { content: [{ type: "text", text: "九" }] } } },
  ];
  const inRange = collectMessages(events, { maxChars: 1000, fromSeq: 1, toSeq: 5 });
  t.eq(inRange.messages.map((m) => m.seq), [1, 4], "toSeq 严格排除区间外消息，不让它挤占预算");
  const prefixBudget = collectMessages(events, { maxChars: 1000, fromSeq: 1, toSeq: 2 });
  t.eq(prefixBudget.messages.map((m) => m.seq), [1], "预算选取只来自区间内消息");
};

tests["R20-06 kifu-persist：修复基线前先写 pendingCleanup 标记，rename 时标记已匹配新基线哈希；标记写失败不替换基线"] = (t) => {
  const root = tmpDir("gokifu-r20-archb-");
  try {
    const id = "fixture-r20-archb";
    const p = sessionPaths(root, id);
    const seed = createPersistStore({ root });
    const g = createGraph({ sessionId: id, cwd: "/tmp/fixture" });
    addUserNodeId(g, { seq: 1, text: "基线节点" });
    t.eq(seed.flush({ id, cwd: "/tmp/fixture" }, g).ok, true, "写种子基线");
    addUserNodeId(g, { seq: 2, text: "增量节点" });
    t.eq(seed.flush({ id, cwd: "/tmp/fixture" }, g).ok, true, "写种子 delta");
    nodeFs.appendFileSync(p.deltaFile, "BROKEN-TAIL", "utf8");

    const store = createPersistStore({ root });
    const loaded = store.load({ id, cwd: "/tmp/fixture" });
    t.eq(loaded.incomplete, true, "坏尾加载进入不完整保护态");
    store.clearHistoryTruncated(id, loaded.graph);
    const oldGraphText = nodeFs.readFileSync(p.graphFile, "utf8");
    const originalRename = nodeFs.renameSync;
    let markerAtRename = null;
    nodeFs.renameSync = function captureMarker(from, to) {
      if (String(to) === p.graphFile) {
        markerAtRename = nodeFs.existsSync(p.historyIncompleteFile) ? nodeFs.readFileSync(p.historyIncompleteFile, "utf8") : null;
      }
      return originalRename.call(this, from, to);
    };
    let flushed;
    try {
      flushed = store.flush({ id, cwd: "/tmp/fixture" }, loaded.graph, { full: true });
    } finally {
      nodeFs.renameSync = originalRename;
    }
    t.eq(flushed.ok, true, `修复基线提交成功：${JSON.stringify(flushed)}`);
    t.ok(markerAtRename !== null, "rename 提交点之前标记已经存在（先标记后 rename 的可恢复状态转换）");
    const marker = JSON.parse(markerAtRename);
    t.eq(marker.pendingCleanup, true, "标记是 pendingCleanup 形态");
    t.eq(marker.baseHash, sha256(toJSON(loaded.graph)).slice(0, 16), "标记中的 baseHash 与新基线逐字哈希一致");
    t.eq(nodeFs.existsSync(p.historyIncompleteFile), false, "基线提交后清理标记成功删除");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }

  const root2 = tmpDir("gokifu-r20-archb-fail-");
  try {
    const id = "fixture-r20-archb-fail";
    const p = sessionPaths(root2, id);
    const seed = createPersistStore({ root: root2 });
    const g = createGraph({ sessionId: id, cwd: "/tmp/fixture" });
    addUserNodeId(g, { seq: 1, text: "基线节点" });
    t.eq(seed.flush({ id, cwd: "/tmp/fixture" }, g).ok, true, "写种子基线");
    addUserNodeId(g, { seq: 2, text: "增量节点" });
    t.eq(seed.flush({ id, cwd: "/tmp/fixture" }, g).ok, true, "写种子 delta");
    nodeFs.appendFileSync(p.deltaFile, "BROKEN-TAIL", "utf8");
    const store = createPersistStore({ root: root2 });
    const loaded = store.load({ id, cwd: "/tmp/fixture" });
    store.clearHistoryTruncated(id, loaded.graph);
    const graphBefore = nodeFs.readFileSync(p.graphFile, "utf8");
    const originalWrite = nodeFs.writeFileSync;
    nodeFs.writeFileSync = function failPendingMarker(file, ...args) {
      if (String(file) === p.historyIncompleteFile) {
        const error = new Error("injected pending marker EIO");
        error.code = "EIO";
        throw error;
      }
      return originalWrite.call(this, file, ...args);
    };
    let failed;
    try {
      failed = store.flush({ id, cwd: "/tmp/fixture" }, loaded.graph, { full: true });
    } finally {
      nodeFs.writeFileSync = originalWrite;
    }
    t.eq(failed.ok, false, "pendingCleanup 标记写失败必须中止修复提交");
    t.eq(nodeFs.readFileSync(p.graphFile, "utf8"), graphBefore, "标记写失败时不得 rename 替换基线");
  } finally {
    nodeFs.rmSync(root2, { recursive: true, force: true });
  }
};
