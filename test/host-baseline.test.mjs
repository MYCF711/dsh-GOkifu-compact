/**
 * host-baseline.test.mjs —— 宿主基线（DSH 0.3.0-rc.1）的机器判据
 *
 * 为什么要有这个文件：
 *   预发布宿主的兼容闸有三道，它们**都不报错、只静默失效**：
 *     ① `engines.dsh` 不收当前宿主 ⇒ `dsh plugin add` 直接拒绝安装（看似「装不上」，实为声明过期）；
 *     ② 宿主要求的服务没写进 `static inject` ⇒ 插件在预设层构造即抛
 *        `cannot get property "…" without inject`，整层 compaction 被跳过；
 *     ③ `cordis.patch.yml` 是**按宿主版本生成的快照** —— 用旧宿主生成，就会把已删除的
 *        工具行（`dsh-tool-office` / `dsh-tool-executor-ptc`）和已删除的配置键（`applyPatch`）
 *        重新写回 0.3 的 preset，覆盖宿主自己的新形状。
 *   AGENTS.md §18 记过 0.2.2-rc.1 的同形事故：`^0.2.0-rc.2` 的 caret 上界是 `<0.3.0-0`，
 *   预发布宿主不会「顺手兼容」。所以基线必须显式钉住，不能靠人记。
 *
 * 本文件锁四件事：
 *   ① `engines.dsh` 与 4 条 `@deepseek-ai/dsh-*` peer 同一条基线，`schemastery` 跟上 0.3 的 3.20；
 *   ② 引擎的 `static inject` 含 `sessionProjections`（0.3 `BasicCompactionEngine` 构造期注册投影用）；
 *   ③ `cordis.patch.yml` 是 0.3.0-rc.1 的快照：只有 0.3 的工具行，0.2 的行与键一个不剩；
 *   ④ preset 顺序按 0.3 顺延（chat 占 2）——顺序错了 preset 选择器的位置就会漂。
 */

import nodeFs from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => nodeFs.readFileSync(nodePath.join(ROOT, rel), "utf8");

const PKG = JSON.parse(read("package.json"));
const ENGINE = read("src/engine.mjs");
const PATCH = read("cordis.patch.yml");

/** 本仓库只服务这一条宿主线（AGENTS.md：一个构建只服务一条宿主线，不写运行时兼容层）。 */
const HOST_BASELINE = "^0.3.0-rc.1";
const DSH_PEERS = [
  "@deepseek-ai/dsh-compaction",
  "@deepseek-ai/dsh-compaction-basic",
  "@deepseek-ai/dsh-llm",
  "@deepseek-ai/dsh-session",
];

export const tests = {};

tests["H1 宿主基线：engines.dsh 与 4 条 dsh peer 同一条 0.3.0-rc.1 线，schemastery 跟 3.20"] = (t) => {
  t.eq(PKG.engines?.dsh, HOST_BASELINE, "engines.dsh 必须是 0.3.0-rc.1 线（旧线 caret 上界 <0.3.0-0，宿主装不上）");
  for (const name of DSH_PEERS) {
    t.eq(PKG.peerDependencies?.[name], HOST_BASELINE, `${name} 必须与 engines.dsh 同批抬`);
  }
  t.eq(PKG.peerDependencies?.["@deepseek-ai/schemastery"], "^3.20.0", "0.3 宿主带 schemastery ~3.20.0");
};

tests["H2 注入面：static inject 必须含 sessionProjections（0.3 构造 BasicCompactionEngine 的前置）"] = (t) => {
  const match = /static\s+inject\s*=\s*\[([^\]]*)\]/.exec(ENGINE);
  t.ok(match !== null, "src/engine.mjs 里找得到 static inject = [...]");
  const injected = (match?.[1] ?? "")
    .split(",")
    .map((part) => part.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
  for (const name of ["llm", "tokenMeter", "sessions", "sessionProjections"]) {
    t.includes(injected, name, `static inject 少 ${name} 会在真宿主上整层跳过`);
  }
};

tests["H3 补丁快照：cordis.patch.yml 必须是 0.3.0-rc.1 生成的（0.2 工具行 / 已删配置键一个不剩）"] = (t) => {
  t.includes(PATCH, "- id: tool-document", "0.3 把 tool-office 改名为 tool-document");
  t.includes(PATCH, "- id: tool-registry-ptc", "0.3 把 tool-executor-ptc 改名为 tool-registry-ptc");
  t.notIncludes(PATCH, "dsh-tool-office", "0.2 的 tool-office 行不许留在 0.3 的 preset 覆盖里");
  t.notIncludes(PATCH, "dsh-tool-executor-ptc", "0.2 的 tool-executor-ptc 行不许留在 0.3 的 preset 覆盖里");
  t.ok(!/^\s*applyPatch:/m.test(PATCH), "0.3 已删除 tool-fs 的 applyPatch 配置键，写回会覆盖宿主新形状");
};

tests["H4 preset 顺序：0.3 新增 chat（order 2），standard/ptc/minimal/cordis 顺延为 1/3/4/5"] = (t) => {
  /** 取某个顶层 preset 覆盖块里 `order:` 的值。 */
  const orderOf = (id) => {
    const start = PATCH.search(new RegExp(`^- id: preset-${id}\\s*$`, "m"));
    if (start < 0) return null;
    const rest = PATCH.slice(start);
    const end = rest.slice(1).search(/^- id: /m);
    const block = end < 0 ? rest : rest.slice(0, end + 1);
    return Number(/^\s+order:\s*(\d+)\s*$/m.exec(block)?.[1] ?? NaN);
  };
  t.eq(orderOf("standard"), 1, "standard");
  t.eq(orderOf("ptc"), 3, "ptc（chat 占 2）");
  t.eq(orderOf("minimal"), 4, "minimal");
  t.eq(orderOf("cordis"), 5, "cordis");
};

tests["H5 chat 明确不接管：patch 里不许生成 preset-chat 覆盖块"] = (t) => {
  // 「不接管」的实现方式 = 不写覆盖块，宿主自己的 compaction-basic 原样生效。
  // 加块就等于替 0.3 的聊天模式换引擎 —— 那是产品裁决，不是适配，所以这条必须红在它之前。
  t.ok(
    !/^- id: preset-chat\s*$/m.test(PATCH),
    "0.3 的 chat（导入的 DeepSeek 对话）保持官方压缩；出现 preset-chat 块说明有人顺手接管了",
  );
  // 反向守卫：不许为了「不接管 chat」把该接管的四个也删掉（H3/H4 只看单个块，这里看总数）。
  const blocks = [...PATCH.matchAll(/^- id: preset-(\w+)\s*$/gm)].map((m) => m[1]);
  t.eq(blocks, ["standard", "ptc", "minimal", "cordis"], "覆盖块恰好四个、且顺序固定");
};
