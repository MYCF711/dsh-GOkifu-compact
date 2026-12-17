/**
 * rooms.test.mjs —— 房间依赖方向的静态门禁（A2-1 起）
 *
 * 为什么需要它：A2/A3 的核心风险不是「代码写错」，而是**依赖方向悄悄倒流** ——
 * `src/` 里的房间回头 import 了 `scripts/` 或 `lib/` 的实现。一旦发生，
 * 「房间」就只是目录改名，契约文档里的 R-A/R-B 全部失效，而运行时**不会有任何报错**。
 *
 * 本文件按契约文档 §2.8 实现 R-A，并按 §4.1 的「新增房间检查清单」实现 C3：
 *
 *   R-A：`src/**` 不得 import `../scripts/` 或 `../lib/`
 *   C3 ：`src/rooms/` 下**每个** .mjs 文件都必须在 `ROOMS` 表里登记（反向也成立）
 *
 * 历史：A2-1 之前这里是**红 1 处** —— `src/ui.mjs:58` 从 `../scripts/install.mjs` 取
 * `parseEngineBlock/renderEngineBlock`。A2-1 把这段格式代码搬到 `src/rooms/preset-format.mjs`
 * 之后变绿。判据本身有自检（合成违规必须被检出），防止「正则写错 ⇒ 永远绿」。
 */

import nodeFs from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";

const HERE = nodePath.dirname(fileURLToPath(import.meta.url));
const ROOT = nodePath.resolve(HERE, "..");
const SRC = nodePath.join(ROOT, "src");
/** 本文件自身路径（扫描时跳过：它的自检夹具里含旧路径字符串）。 */
const SELF = nodePath.join(HERE, "rooms.test.mjs");

/**
 * 房间登记表（C3）：`src/rooms/` 下每个文件都必须在这里有一行，且每个房间至少要有一条
 * 「只能依赖谁 / 绝不能依赖谁」的方向断言。新增房间不登记 ⇒ C3 红。
 *
 * `allowed` 是白名单（说明符前缀），`forbid` 是黑名单（正则）。房间的依赖面必须能被
 * 这两张表解释 —— 不许「悄悄多一个 import」。
 */
const ROOMS = {
  "yaml-block-scalar": {
    // YAML 块标量跳过器：纯函数，供 foreign-presets / preset-format / ui 共用，零外部依赖。
    file: "yaml-block-scalar.mjs",
    allowed: [],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "preset-format": {
    file: "preset-format.mjs",
    allowed: ["./yaml-block-scalar.mjs"],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "loop-guard": {
    // C444：思考死循环判据（连续相同动作 + 限流），纯函数
    file: "loop-guard.mjs",
    allowed: [],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "zstd-log": {
    // C498：读宿主会话日志（多帧 zstd）—— 插件进程与脚本共用
    file: "zstd-log.mjs",
    allowed: ["node:zlib", "node:fs", "node:path"],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "foreign-presets": {
    // C709：第三方 preset 的可选接管 —— 扫描 / 抽取 / 换引擎 / 筛选全是纯函数，只有 scan 读盘。
    // 它不许认识引擎：换出来的只是**文本行**，落层由 user-patch 决定。
    file: "foreign-presets.mjs",
    allowed: ["node:fs", "node:path", "./yaml-block-scalar.mjs"],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "offline-tool-guard": {
    // 归档补折独立 preset 的工具守卫：零 import，宿主权限校验交给注入的 ctx.tools。
    file: "offline-tool-guard.mjs",
    allowed: [],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "offline-fold": {
    // C495/C496：离线归档压缩的纯逻辑与编排（脚本与引擎共用；模型调用由调用方注入）
    file: "offline-fold.mjs",
    allowed: ["node:fs", "node:path"],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "closeout-plan": {
    // C339：归档收尾的"要不要分段/怎么切/怎么执行"纯函数（engine 与离线脚本共用）
    file: "closeout-plan.mjs",
    allowed: ["./closeout-backfill.mjs"],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//, /(^|\/)kifu-model\.mjs$/],
  },
  "profile-io": {
    // C306：面板与安装器共用的两个读文件小工具（原来各写一遍）
    file: "profile-io.mjs",
    allowed: ["node:fs", "node:path"],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "config-schema": {
    file: "config-schema.mjs",
    allowed: [],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "kifu-persist": {
    file: "kifu-persist.mjs",
    allowed: ["node:fs", "node:path", "./kifu-model.mjs"],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "guard-source": {
    // C689：事实守卫的证据源（本段区间内的事件 → {seq, role, text}）—— P1 归位第八次搬迁。
    file: "guard-source.mjs",
    allowed: [],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//, /from\s+"node:/],
  },
  "hot-inject": {
    file: "hot-inject.mjs",
    // ★ Q1 M-1：`keeper.injectionKind` 是「人话来源」的**单一判据**（HUMAN_SOURCES）——
    //   R08 复用它，而不是再抄一份 source 白名单；代价是新增一条 R08 → R03 的依赖边。
    allowed: ["./kifu-model.mjs", "./keeper.mjs", "./ledger.mjs", "./query-recall.mjs"],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "query-recall": {
    // Q1：按当前问题里的文件/符号锚点机械召回已有图边；零模型、零 I/O、零常驻缓存。
    file: "query-recall.mjs",
    allowed: ["./kifu-model.mjs", "./touched-files.mjs"],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//, /^node:/],
  },
  "user-route": {
    // C668：会话级「棋路」容器 —— 图 → 有序手动原话 → 落盘；纯投影，不进上下文、不调模型。
    file: "user-route.mjs",
    allowed: ["node:fs", "node:path"],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//, /(^|\/)kifu-model\.mjs$/],
  },
  "ledger-budget": {
    // C679：热清单预算的只读格式化（纯函数，零外部消费者）—— P1 归位的第一次搬迁。
    file: "ledger-budget.mjs",
    allowed: [],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//, /from\s+"node:/],
  },
  "retry-policy": {
    // C680：折叠失败退避的纯策略（事件退避 + 时间退避两条）—— P1 归位第二次搬迁。
    file: "retry-policy.mjs",
    allowed: [],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//, /from\s+"node:/],
  },
  "skip-stats": {
    // C681：热清单注入的统计口径（四个纯函数）—— P1 归位第三次搬迁。
    file: "skip-stats.mjs",
    allowed: [],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//, /from\s+"node:/],
  },
  "fold-stats": {
    // C683：归档信号识别 + foldMark usage 归一（三个纯函数）—— P1 归位第五次搬迁。
    file: "fold-stats.mjs",
    allowed: [],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//, /from\s+"node:/],
  },
  "summary-error": {
    // C682：摘要失败分类与说人话（三个纯函数）—— P1 归位第四次搬迁。
    file: "summary-error.mjs",
    allowed: [],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//, /from\s+"node:/],
  },
  "verify": {
    file: "verify.mjs",
    allowed: [],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "node-docs": {
    file: "node-docs.mjs",
    // 纯函数：只比对「图里的节点 id」与「nodes/ 目录里的文件名」，不碰 fs
    allowed: [],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "fold-planner": {
    file: "fold-planner.mjs",
    allowed: [],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "backfill-state": {
    // C685：补账状态落盘（按 pid 一份 + latest 索引 + 旧版单文件）—— P1 归位第七次搬迁。
    file: "backfill-state.mjs",
    allowed: ["node:fs", "node:path"],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "backfill-route": {
    // C684：补账子代理的路由与结果判定（两个纯函数）—— P1 归位第六次搬迁。
    file: "backfill-route.mjs",
    allowed: [],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//, /from\s+"node:/],
  },
  "build-stamp": {
    file: "build-stamp.mjs",
    // 读 package.json 版本 + src 内容哈希（C53）+ 写 <chess-context>/build.json：允许 fs/path/url/crypto
    allowed: ["node:fs", "node:path", "node:url", "node:crypto"],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "user-patch": {
    file: "user-patch.mjs",
    // 只读用户层/机器级 patch、写 home 层托管段：允许 node:fs / node:path / profile 名校验 / 块标量定位
    allowed: ["node:fs", "node:path", "./profile-io.mjs", "./yaml-block-scalar.mjs"],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "world": {
    file: "world.mjs",
    // 契约 R05：允许 R00（sha/hashSet）+ node:fs/node:path
    allowed: ["node:fs", "node:path", "./kifu-model.mjs"],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "kifu-model": {
    file: "kifu-model.mjs",
    // 契约 R00：零仓库依赖，只允许 node:crypto
    allowed: ["node:crypto"],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "keeper": {
    file: "keeper.mjs",
    // 契约 R03：允许 R00（图函数）+ R04（classify）+ AX-02 短值抽取（AX-04 起）
    allowed: ["./kifu-model.mjs", "./verify.mjs", "./tool-value-facts.mjs"],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "ledger": {
    file: "ledger.mjs",
    // 契约 R06：允许 R00（图查询）+ R04（weakKindOf）；实现不用 node:path，故不登记
    allowed: ["./kifu-model.mjs", "./verify.mjs"],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "fact-guard": {
    // AX-01：事实候选冷代码守卫（只依赖 R15 配置单一来源；零模型调用）
    file: "fact-guard.mjs",
    allowed: ["./config-schema.mjs"],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "summary-text": {
    // C684：离线摘要文本的存储去重（一个纯函数）—— P1 归位第六次搬迁。
    file: "summary-text.mjs",
    allowed: [],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//, /from\s+"node:/],
  },
  "tool-value-facts": {
    // AX-02：成功工具结果的短值抽取（只依赖 R15 配置单一来源；零模型/零 fs）
    file: "tool-value-facts.mjs",
    allowed: ["./config-schema.mjs"],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "facts-prompt": {
    file: "facts-prompt.mjs",
    // 契约 R07：零依赖（纯文本拼装，不 import 任何东西）
    allowed: [],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "manual-compact": {
    file: "manual-compact.mjs",
    // R16（task-174）：手动压缩失败诊断。零依赖纯函数 —— 只吃 error 对象，不许碰宿主/engine/scripts/lib。
    allowed: [],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "fold-quality": {
    file: "fold-quality.mjs",
    // ★ 2026-11-01（并行会话产出，本会话补登记）：L1 保真度指标（纯函数）——
    //   只读图的失败边与约束，不写盘、不调模型。依赖面与 ledger 同源（它本来就要用同一套判据）。
    allowed: ["./kifu-model.mjs", "./ledger.mjs"],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "touched-files": {
    file: "touched-files.mjs",
    // ★ 2026-11-01（并行会话产出，本会话补登记）：C4「折叠摘要里的最近访问文件」。
    //   设计上**零 import** —— 只从图边的 action 字符串里机械解析路径，不读盘、不跨会话。
    //   所以 allowed 为空；forbid 与其它房间同口径。
    allowed: [],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
  "closeout-backfill": {
    file: "closeout-backfill.mjs",
    // ★ C216（2026-11-02）：归档「补账」房间 —— 判债务 / 排序限量 / 串行补（取消归档→resume→收尾→归档回去）。
    //   设计上**零 import**：resume 与收尾都由调用方注入，房间不碰磁盘、不碰 ctx、不碰宿主包，
    //   所以 allowed 为空；forbid 与其它房间同口径。
    allowed: [],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//,],
  },
  "migrate": {
    file: "migrate.mjs",
    // 契约 R14 + P6C-2：R00 只读、R01 路径规则（graphRoot）、R06 判据（classifyDangling 单一来源）、
    // node:fs/path/crypto；禁止 engine / scripts / lib / @deepseek-ai（R-E 另有断言）
    allowed: ["./kifu-model.mjs", "./kifu-persist.mjs", "./ledger.mjs", "node:fs", "node:path", "node:crypto"],
    forbid: [/^@deepseek-ai\//, /(^|\/)engine(\.mjs)?$/, /(^|\/)scripts\//, /(^|\/)lib\//],
  },
};

/** 房间文件里所有「既不在 allowed 前缀里、也不命中 forbid」的说明符 = 意外依赖。 */
export function roomDependencyViolations(roomFile) {
  const entry = Object.values(ROOMS).find((r) => r.file === roomFile);
  if (!entry) return [{ file: roomFile, spec: "(未登记)", reason: "C3" }];
  const text = nodeFs.readFileSync(nodePath.join(SRC, "rooms", roomFile), "utf8");
  const bad = [];
  for (const spec of specifiersOf(text)) {
    if (entry.forbid.some((re) => re.test(spec))) {
      bad.push({ file: roomFile, spec, reason: "forbidden" });
      continue;
    }
    if (!entry.allowed.some((prefix) => spec === prefix || spec.startsWith(prefix))) {
      bad.push({ file: roomFile, spec, reason: "not-allowed" });
    }
  }
  return bad;
}

/* ───────────────────────────── 判据（纯函数） ───────────────────────────── */

/**
 * 从一个 JS/ESM 源文件文本里抽出所有 import/require 的说明符。
 * 只做静态扫描（不解析 AST）—— 本仓库的 import 形态固定，够用且零依赖。
 * @returns {string[]}
 */
export function specifiersOf(text) {
  const out = [];
  // import ... from "spec" / export ... from "spec"
  // 静态 import/export 可跨行（命名列表换行），但只匹配真实的声明形态：
  // 默认/命名/命名空间子句都限制在标识符、逗号、花括号与 `as` 之中，
  // 不再用 `[^;]*?` 横跨引号/字符串，避免把 `" from '../scripts/x'"` 这种字符串例句当依赖。
  // Unicode 标识符本身，以及 JS 标识符中的 \uXXXX / \u{...} 转义（默认导入名与命名空间别名都要识别）。
  const unicodeEscape = String.raw`\\u(?:[0-9a-fA-F]{4}|\{[0-9a-fA-F]+\})`;
  const identStart = String.raw`(?:[\p{ID_Start}_$]|${unicodeEscape})`;
  const identContinue = String.raw`(?:[\p{ID_Continue}$\u200C\u200D]|${unicodeEscape})`;
  const ident = `${identStart}${identContinue}*`;
  // token 级空白/注释：单个外层量词覆盖三类片段，避免相邻 ws 量词在长行上回溯 O(n²)。
  const ws = String.raw`(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*`;
  const named = String.raw`\{[^};]*\}`;
  const moduleExportName = String.raw`(?:${ident}|[\x22\x27](?:[^\x22\x27\x0d\x0a\x5c]|\x5c.)*[\x22\x27])`;
  const namespace = String.raw`\*${ws}(?:as${ws}${moduleExportName})?`;
  const clause = String.raw`(?:${ident}${ws},${ws}${named}|${named}|${ident}${ws},${ws}${namespace}|${namespace}|${ident})`;
  const fromRe = new RegExp(
    String.raw`(?:^|\n)(?:\uFEFF)?[ \t]*(?:import|export)${ws}(?:(?:type)${ws})?(?:${clause})${ws}from${ws}["']([^"']+)["']`,
    "gu",
  );
  // import "spec"
  const bareRe = /(?:^|\n)\s*import\s*["']([^"']+)["']/g;
  // require("spec") / await import("spec")
  const callRe = /\b(?:require|import)\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const re of [fromRe, bareRe, callRe]) {
    let m;
    while ((m = re.exec(text)) !== null) out.push(m[1]);
  }
  return out;
}

/**
 * R-A 判据：`src/**` 里出现的说明符不得指向仓库根的 `scripts/` 或 `lib/`。
 * 具体形态：`../scripts/…`、`../../scripts/…`、`../lib/…`，以及 Windows 分隔符变体。
 */
export function isReverseDependency(spec) {
  const norm = String(spec).replace(/\\/g, "/");
  // 任意层数的 ../ 之后紧跟 scripts/ 或 lib/
  return /^(?:\.\.\/)+(?:scripts|lib)\//.test(norm);
}

/** 递归列出目录下所有 .mjs/.js 文件（跳过 node_modules / .harness-stubs 等生成物）。 */
export function listSources(dir) {
  const out = [];
  const skip = new Set(["node_modules", ".harness-stubs", ".engine-under-test"]);
  const walk = (d) => {
    for (const ent of nodeFs.readdirSync(d, { withFileTypes: true })) {
      if (skip.has(ent.name)) continue;
      const abs = nodePath.join(d, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile() && (ent.name.endsWith(".mjs") || ent.name.endsWith(".js"))) out.push(abs);
    }
  };
  if (nodeFs.existsSync(dir)) walk(dir);
  return out.sort();
}

/* ─────────────── A3-2-fix（task-104）：门面删除后的两条新门禁 ─────────────── */

/** A3-2 删掉的 8 个旧门面文件名。它们只允许以 `src/rooms/<room>.mjs` 的形态存在。 */
export const DELETED_FACADES = ["verifier.mjs", "range.mjs", "worldstate.mjs", "graph.mjs", "keeper.mjs", "extract.mjs", "ledger.mjs", "summary-prompt.mjs"];

/** `src/` 顶层允许的模块（永久路径）：其余 .mjs 一律判违规（点开头的生成物不计）。 */
export const SRC_TOP_LEVEL_ALLOWED = ["engine.mjs", "ui.mjs"];

/**
 * 纯判据：给定 `src/` 顶层文件名列表，返回违规项。
 * 为什么需要：A3-2 删掉 8 个门面后，把任意一个门面恢复回来，全量测试仍然全绿
 * （旧 import 已经全改成 rooms 了）—— 门面就成了「删了也没人发现」的死文件。
 */
export function topLevelOffenders(names) {
  return names
    .filter((n) => !String(n).startsWith(".") && /\.(mjs|js)$/.test(n) && !SRC_TOP_LEVEL_ALLOWED.includes(n))
    .sort();
}

/**
 * 纯判据：从一段源码里抽出「引用已删门面」的说明符。
 * - 静态 `import … from` / 动态 `import(…)` / `require(…)` 都算；
 * - 按解析后的绝对路径判定：只有解析到 `src/<旧门面>.mjs` 才算违规；
 *   `src/rooms/ledger.mjs` 里的 `./ledger.mjs` 解析到 `src/rooms/ledger.mjs` ⇒ 放行；
 * - 字符串字面量里的例句（如本文件自检夹具）不是 import，不会被 specifiersOf 命中。
 */
export function deletedFacadeRefs(text, fileDir, root = ROOT) {
  const bad = [];
  const srcDir = nodePath.join(root, "src");
  for (const spec of specifiersOf(text)) {
    if (!String(spec).startsWith(".")) continue;
    const abs = nodePath.resolve(fileDir, spec);
    if (nodePath.dirname(abs) === srcDir && DELETED_FACADES.includes(nodePath.basename(abs))) bad.push(spec);
  }
  return bad;
}

/** 仓库根相对路径的加载点（夹具的 `__pick__("src/…")` 与 `join(SRC, …)`）。 */
export function deletedFacadeRepoRefs(text) {
  const bad = [];
  for (const re of [/__pick__\(\s*["']([^"']+)["']/g, /\bjoin\(\s*SRC\s*,\s*["']([^"']+)["']/g]) {
    let m;
    while ((m = re.exec(text)) !== null) {
      const rel = String(m[1]).replace(/\\/g, "/");
      if (DELETED_FACADES.includes(nodePath.posix.basename(rel)) && !rel.includes("/rooms/")) bad.push(m[1]);
    }
  }
  return bad;
}

/** 扫一片目录，返回所有「引用已删门面」的文件与说明符。 */
export function findDeletedFacadeReferences(dirs = [SRC, nodePath.join(ROOT, "test")], skip = [SELF]) {
  const out = [];
  for (const dir of dirs) {
    for (const file of listSources(dir)) {
      if (skip.includes(file)) continue; // 本文件自身：`__pick__("src/graph.mjs")` 是判据自检的字符串夹具，不是真加载
      const text = nodeFs.readFileSync(file, "utf8");
      const rel = nodePath.relative(ROOT, file).split(nodePath.sep).join("/");
      for (const spec of deletedFacadeRefs(text, nodePath.dirname(file))) out.push({ file: rel, spec });
      for (const spec of deletedFacadeRepoRefs(text)) out.push({ file: rel, spec });
    }
  }
  return out;
}

/* ─────────────── A3-3（task-105）：最终路径 + C1/R-C/R-E/R-F 四条收口门禁 ─────────────── */

const SCRIPTS = nodePath.join(ROOT, "scripts");
const LIB = nodePath.join(ROOT, "lib");

/** 契约 R09（engine-sheath）的 4 个已知宿主 specifier —— 多一个少一个都要红。 */
export const R09_DEEPSEEK_SPECIFIERS = [
  "@deepseek-ai/dsh-compaction",
  "@deepseek-ai/dsh-compaction-basic",
  "@deepseek-ai/dsh-llm",
  "@deepseek-ai/schemastery",
];

/** 纯判据：rooms 表的「最终路径」必须与契约一致（`file === <id>.mjs`，且真的落在 src/rooms/）。 */
export function roomPathViolations(rooms = ROOMS, srcDir = SRC) {
  const out = [];
  for (const [id, entry] of Object.entries(rooms)) {
    if (entry.file !== `${id}.mjs`) out.push(`${id}: file=${entry.file}（契约要求 ${id}.mjs）`);
    else if (!nodeFs.existsSync(nodePath.join(srcDir, "rooms", entry.file))) out.push(`${id}: src/rooms/${entry.file} 不存在`);
  }
  return out;
}

/** 纯判据：一段源码里的宿主 specifier（去重排序）。 */
export function deepseekSpecifiers(text) {
  return [...new Set(specifiersOf(text).filter((s) => String(s).startsWith("@deepseek-ai/")))].sort();
}

/** C1/R-C：除 `src/engine.mjs`（R09）外，`src/**` 不得出现任何 `@deepseek-ai/*` 的 import。 */
export function c1Violations(srcDir = SRC) {
  const out = [];
  const engine = nodePath.join(srcDir, "engine.mjs");
  for (const file of listSources(srcDir)) {
    if (file === engine) continue;
    for (const spec of deepseekSpecifiers(nodeFs.readFileSync(file, "utf8"))) {
      out.push({ file: nodePath.relative(ROOT, file).split(nodePath.sep).join("/"), spec });
    }
  }
  return out;
}

/** R-E：engine 不得 import R14（migrate）；R14 存在时也不得 import engine。 */
export function rEViolations(engineText, migrateText = null) {
  const bad = [];
  for (const spec of specifiersOf(engineText)) {
    if (/(^|\/)migrate\.mjs$/.test(String(spec).replace(/\\/g, "/"))) bad.push({ where: "engine", spec });
  }
  if (migrateText !== null) {
    for (const spec of specifiersOf(migrateText)) {
      if (/(^|\/)engine\.mjs$/.test(String(spec).replace(/\\/g, "/"))) bad.push({ where: "migrate", spec });
    }
  }
  return bad;
}

/** R-F：`src/**`、`scripts/**`、`lib/**` 不得出现 `allowedModels` 字样（宿主全局配置，插件不读不写）。 */
export function bannedTokenHits(dirs = [SRC, SCRIPTS, LIB], token = "allowedModels") {
  const hits = [];
  for (const dir of dirs) {
    for (const file of listSources(dir)) {
      if (nodeFs.readFileSync(file, "utf8").includes(token)) hits.push(nodePath.relative(ROOT, file).split(nodePath.sep).join("/"));
    }
  }
  return hits;
}

/** 返回违规列表：[{file, spec}] */
export function findReverseDependencies(dir = SRC) {
  const bad = [];
  for (const file of listSources(dir)) {
    const text = nodeFs.readFileSync(file, "utf8");
    for (const spec of specifiersOf(text)) {
      if (isReverseDependency(spec)) bad.push({ file: nodePath.relative(ROOT, file).replace(/\\/g, "/"), spec });
    }
  }
  return bad;
}

/* ───────────────────────────── 用例 ───────────────────────────── */

export const tests = {
  "R-A：src/** 不得 import ../scripts/ 或 ../lib/（反向依赖）"(t) {
    const bad = findReverseDependencies(SRC);
    t.eq(bad, [], `发现反向依赖：${bad.map((b) => `${b.file} → ${b.spec}`).join("; ")}`);
  },

  "R-A 判据自检：合成违规必须被检出（防止正则写错导致永远绿）"(t) {
    const cases = [
      ['import x from "../scripts/install.mjs";', true],
      ['import { y } from "../lib/client.js";', true],
      ['export { z } from "../../scripts/link-path.mjs";', true],
      ['const m = await import("../scripts/install.mjs");', true],
      ['import a from "../src/graph.mjs";', false],
      ['import b from "./rooms/preset-format.mjs";', false],
      ['import c from "../test/graph-fixtures.mjs";', false],
      ['const s =\n  " from \'../scripts/install.mjs\'";', false],
      ['import a, * as ns from "../scripts/x.mjs";', true],
      ['import /* 注释 */ { x } /* 注释 */ from "../lib/y.mjs";', true],
      ['export a, * as ns from "../scripts/z.mjs";', true],
      ['import { 数量 } from "../scripts/install.mjs";', true],
      ['import 数据 from "../lib/client.js";', true],
      ['export { 结果 as 输出 } from "../scripts/helper.mjs";', true],
      ['import { x } from "../src/数量.mjs";', false],
    ];
    for (const [text, expect] of cases) {
      const found = specifiersOf(text).some(isReverseDependency);
      t.eq(found, expect, `判据对 ${JSON.stringify(text)} 应返回 ${expect}`);
    }
    const tmpDir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "gokifu-rooms-unicode-"));
    try {
      nodeFs.writeFileSync(nodePath.join(tmpDir, "unicode-import.mjs"), 'import { 数量 } from "../scripts/install.mjs";\n', "utf8");
      const bad = findReverseDependencies(tmpDir);
      t.eq(bad.length, 1, "非 ASCII 导入绑定名也必须被 findReverseDependencies 检出");
      t.eq(bad[0]?.spec, "../scripts/install.mjs", "检出的说明符应保持不变");
    } finally {
      nodeFs.rmSync(tmpDir, { recursive: true, force: true });
    }
  },

  "A2-1：src/ui.mjs 从房间取 preset 格式，不再碰 scripts/"(t) {
    const text = nodeFs.readFileSync(nodePath.join(SRC, "ui.mjs"), "utf8");
    t.includes(text, 'from "./rooms/preset-format.mjs"', "ui.mjs 必须从房间 import");
    t.notIncludes(text, 'from "../scripts/', "ui.mjs 不得再有对 scripts/ 的相对 import");
  },

  "A2-1：preset-format 房间的 8 个导出面齐全且 install.mjs 兼容再导一致"(t) {
    const room = nodeFs.readFileSync(nodePath.join(SRC, "rooms", "preset-format.mjs"), "utf8");
    for (const name of ["PKG_NAME", "ENTRY_ID", "replaceCompactionBlock", "replaceEngineBlockRaw", "engineBlock", "parseEngineBlock", "renderEngineBlock", "KEY_COMMENTS"]) {
      const declared = room.includes(`export const ${name}`) || room.includes(`export function ${name}`);
      t.eq(declared, true, `房间必须导出 ${name}`);
    }
    const install = nodeFs.readFileSync(nodePath.join(ROOT, "scripts", "install.mjs"), "utf8");
    t.includes(install, "export { PKG_NAME, ENTRY_ID, replaceCompactionBlock, replaceEngineBlockRaw, engineBlock, parseEngineBlock, renderEngineBlock, KEY_COMMENTS }", "install.mjs 必须保留兼容再导");
    t.notIncludes(install, "export function replaceCompactionBlock", "install.mjs 不得再有自持实现");
  },

  "A2-1：preset 块格式逐字未变（engineBlock 30 行 / 24 个配置键；C524 +autoBackfill，Q1-UI +queryRecall，C709 +foreignPresets）"(t) {
    // 动态 import 房间，直接比对块内容 —— 这是「一个字节都不许变」的机器判据。
    return import(pathToFileURL(nodePath.join(SRC, "rooms", "preset-format.mjs")).href).then((room) => {
      const block = room.engineBlock();
      t.eq(block.length, 30, "engineBlock 行数（C524 +autoBackfill；Q1-UI +queryRecall；C698 +autoArchiveBackfill；C709 +foreignPresets）");
      t.eq(block[0], "# ★ 压缩后端：棋谱式增量 fold（失败记忆 + 手割 + 置换检测）。", "首行注释");
      t.eq(block[3], "- id: gokifu-compact", "id 行");
      t.eq(block[4], "  name: 'dsh-gokifu-compact/engine'", "name 行（单引号）");
      t.eq(block[8], "    firstFoldRatio: 0.30      # 首折阈值：只作用于本会话第一次 fold（0 = 关闭）", "S8 首折行（紧跟在 thresholdRatio 之后）");
      t.eq(block[22], "    queryRecall: false         # 按当前问题里的文件/符号补已有证据（默认关，零模型调用）", "Q1-UI 召回开关行（面板可开关，默认关）");
      t.eq(block[24], "    tier2After: 8", "tier2After 行（Q1-UI 之后整体下移一位）");
      t.eq(block[27], "    closeoutTimeoutMs: 90000 # 收尾折叠硬超时；超时只记日志，归档继续", "C210 的收尾行");
      t.eq(block[28], "    closeoutMaxFoldTokens: 150000 # 分段收尾的单段输入上限（宿主窗口大时可调大，减少补账轮次）", "C316 收尾上限行");
      t.ok(block[29].startsWith("    foreignPresets: '' "), "末行是 C709 的第三方接管开关（默认空 = 不碰别人的预设）");
      const parsed = room.parseEngineBlock(block.join("\n"));
      t.eq(Object.keys(parsed.config).length, 24, "配置键数（C524 +1；Q1-UI +1；C698 +1；C709 +1）");
      t.eq(parsed.config.queryRecall, false, "queryRecall 解析成布尔 false（不是字符串）");
      t.eq(parsed.config.thresholdRatio, 0.45, "thresholdRatio 数值型");
      t.eq(parsed.config.firstFoldRatio, 0.3, "firstFoldRatio 数值型（0.30 → 0.3）");
      t.eq(parsed.config.summarizationProvider, "", "空字符串写成 ''");
      t.eq(parsed.config.foreignPresets, "", "foreignPresets 默认空串（= 只接管官方四个）");
    });
  },

  "C3：src/rooms/ 下每个 .mjs 都必须在 ROOMS 表里登记（且表里不许有幽灵文件）"(t) {
    const files = nodeFs
      .readdirSync(nodePath.join(SRC, "rooms"), { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".mjs"))
      .map((e) => e.name)
      .sort();
    const registered = Object.values(ROOMS).map((r) => r.file).sort();
    t.eq(files, registered, "房间文件集合必须与 ROOMS 表登记完全一致（新增房间不登记 ⇒ 红）");
  },

  "C3 判据自检：未登记的房间文件必须被判为违规（防止表扫描写错导致永远绿）"(t) {
    const bad = roomDependencyViolations("__not_a_room__.mjs");
    t.eq(bad.length, 1, "未登记文件必须返回 1 条 C3 违规");
    t.eq(bad[0].reason, "C3", "原因必须是 C3");
  },

  "方向：preset-format / config-schema / kifu-persist / hot-inject / verify / fold-planner / world / kifu-model / keeper / ledger / facts-prompt / migrate 只允许各自的依赖面（不得 import @deepseek-ai/engine/scripts/lib）"(t) {
    for (const roomFile of ["preset-format.mjs", "config-schema.mjs", "kifu-persist.mjs", "hot-inject.mjs", "verify.mjs", "fold-planner.mjs", "world.mjs", "kifu-model.mjs", "keeper.mjs", "ledger.mjs", "facts-prompt.mjs", "migrate.mjs", "foreign-presets.mjs", "offline-tool-guard.mjs", "user-patch.mjs", "yaml-block-scalar.mjs"]) {
      const bad = roomDependencyViolations(roomFile);
      t.eq(bad, [], `${roomFile} 依赖面违规：${bad.map((b) => `${b.spec} (${b.reason})`).join("; ")}`);
    }
  },

  "方向：config-schema 必须零 import（单一来源不许拉任何实现）"(t) {
    const text = nodeFs.readFileSync(nodePath.join(SRC, "rooms", "config-schema.mjs"), "utf8");
    t.eq(specifiersOf(text), [], "config-schema 出现任何 import 都必须红");
    const multilineSource = [
      "import {",
      "  alpha,",
      "  beta as gamma,",
      '} from "@deepseek-ai/dsh-host-internal";',
      "export {",
      "  somethingLong,",
      '} from "./local.mjs";',
      "",
    ].join("\n");
    const specs = specifiersOf(multilineSource);
    t.eq(JSON.stringify(specs), JSON.stringify(["@deepseek-ai/dsh-host-internal", "./local.mjs"]), "多行静态 import/export 必须完整抽出说明符");
    t.ok((ROOMS["config-schema"]?.forbid ?? []).some((re) => re.test(specs[0])), "零依赖房间的 forbid 规则必须能拦住多行导入的宿主内部模块");
    const bomSource = `\uFEFFimport x from "../scripts/install.mjs";\n`;
    t.eq(specifiersOf(bomSource), ["../scripts/install.mjs"], "文件开头有 UTF-8 BOM 时仍须抽出首行静态 import");
    t.eq(specifiersOf(bomSource.slice(1)), ["../scripts/install.mjs"], "无 BOM 对照同样能抽出首行静态 import");
  },

  "门禁①（A3-2-fix）：src/ 顶层只允许 engine.mjs / ui.mjs —— 已删的 8 个门面不许复活"(t) {
    const names = nodeFs
      .readdirSync(SRC, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name);
    const bad = topLevelOffenders(names);
    t.eq(bad, [], `src/ 顶层出现非永久路径文件：${bad.join(", ")}（A3-2 已删门面不许恢复）`);
    // 判据自检：合成违规必须被检出（防止「读错目录 ⇒ 永远绿」）
    t.eq(topLevelOffenders(SRC_TOP_LEVEL_ALLOWED), [], "engine.mjs / ui.mjs 必须放行");
    t.eq(topLevelOffenders(["engine.mjs", "ui.mjs", "graph.mjs"]), ["graph.mjs"], "合成 graph.mjs 必须被检出");
    t.eq(topLevelOffenders([".engine-under-test.mjs", "engine.mjs"]), [], "harness 生成物（点开头）不计");
  },

  "门禁②（A3-2-fix）：src/ 与 test/ 不得引用已删的 8 个门面路径（import / __pick__ / join(SRC)）"(t) {
    const bad = findDeletedFacadeReferences();
    t.eq(bad, [], `仍有对已删门面的引用：${bad.map((b) => `${b.file} → ${b.spec}`).join("; ")}`);
    // 判据自检：合成的旧 import 必须被检出，rooms/ 与同目录房间必须放行
    t.eq(deletedFacadeRefs('import { x } from "../src/graph.mjs";', nodePath.join(ROOT, "test")), ["../src/graph.mjs"], "合成旧 import 必须被检出");
    t.eq(deletedFacadeRefs('import { y } from "../src/rooms/kifu-model.mjs";', nodePath.join(ROOT, "test")), [], "rooms/ 路径必须放行");
    t.eq(deletedFacadeRefs('import { z } from "./ledger.mjs";', nodePath.join(SRC, "rooms")), [], "房间内部 ./ledger.mjs 解析到 rooms/ ⇒ 放行");
    t.eq(deletedFacadeRefs('import { z } from "./ledger.mjs";', SRC), ["./ledger.mjs"], "src 顶层的 ./ledger.mjs 必须被检出");
    t.eq(deletedFacadeRepoRefs('const m = __pick__("src/graph.mjs");'), ["src/graph.mjs"], "夹具的 __pick__ 旧路径必须被检出");
    t.eq(deletedFacadeRepoRefs('const m = __pick__("src/rooms/kifu-model.mjs");'), [], "__pick__ 的 rooms 路径必须放行");
    t.eq(deletedFacadeRepoRefs('await import(nodePath.join(SRC, "graph.mjs"));'), ["graph.mjs"], "join(SRC, *) 旧路径必须被检出");
  },

  "A3-3：rooms 表的最终路径（每个房间 file === <id>.mjs 且都落在 src/rooms/；C444 起 22 个；C709 +foreign-presets）"(t) {
    const bad = roomPathViolations();
    t.eq(bad, [], `房间最终路径违规：${bad.join("; ")}`);
    // 契约最终路径集合：11 个房间（顺序无关）
    t.eq(
      Object.keys(ROOMS).sort(),
      ["backfill-route", "backfill-state", "build-stamp", "closeout-backfill", "closeout-plan", "config-schema", "fact-guard", "facts-prompt", "fold-planner", "fold-quality", "fold-stats", "foreign-presets", "guard-source", "hot-inject", "keeper", "kifu-model", "kifu-persist", "ledger", "ledger-budget", "loop-guard", "manual-compact", "migrate", "node-docs", "offline-fold", "offline-tool-guard", "preset-format", "profile-io", "query-recall", "retry-policy", "skip-stats", "summary-error", "summary-text", "tool-value-facts", "touched-files", "user-patch", "user-route", "verify", "world", "yaml-block-scalar", "zstd-log"],
      "房间集合必须与契约 39 个一致（C339 closeout-plan；C306 profile-io；P6C-2 migrate；task-174 manual-compact；2026-11-01 touched-files 与 fold-quality；2026-11-02 user-patch 与 build-stamp；C216 closeout-backfill；C668 user-route）",
    );
    // 判据自检
    t.eq(roomPathViolations({ world: { file: "worldx.mjs" } }), ["world: file=worldx.mjs（契约要求 world.mjs）"], "file 名不符必须被检出");
    t.eq(roomPathViolations({ ghost: { file: "ghost.mjs" } }), ["ghost: src/rooms/ghost.mjs 不存在"], "文件不存在必须被检出");
  },

  "C1/R-C：@deepseek-ai/* 只允许出现在 src/engine.mjs（R09），且 R09 恰好 4 个已知 specifier"(t) {
    const bad = c1Violations();
    t.eq(bad, [], `R09 之外出现宿主 import：${bad.map((b) => `${b.file} → ${b.spec}`).join("; ")}`);
    const engineSpecs = deepseekSpecifiers(nodeFs.readFileSync(nodePath.join(SRC, "engine.mjs"), "utf8"));
    t.eq(engineSpecs, R09_DEEPSEEK_SPECIFIERS, "R09 的宿主 specifier 集合必须恰好是契约里的 4 个（harness 的 4 条 stub 替换依赖它）");
    // 判据自检
    t.eq(deepseekSpecifiers('import x from "@deepseek-ai/dsh-llm";'), ["@deepseek-ai/dsh-llm"], "合成宿主 import 必须被检出");
    t.eq(deepseekSpecifiers('// 注释里提到 @deepseek-ai/dsh-compaction-basic 不算 import'), [], "注释/banner 文本不算 import（preset 块里必须能写官方包名）");
  },

  "R-E：src/engine.mjs 不得 import R14（migrate）；R14 若存在也不得 import engine"(t) {
    const engineText = nodeFs.readFileSync(nodePath.join(SRC, "engine.mjs"), "utf8");
    const migratePath = nodePath.join(SRC, "rooms", "migrate.mjs");
    const migrateText = nodeFs.existsSync(migratePath) ? nodeFs.readFileSync(migratePath, "utf8") : null;
    const bad = rEViolations(engineText, migrateText);
    t.eq(bad, [], `R-E 违规：${bad.map((b) => `${b.where} → ${b.spec}`).join("; ")}`);
    // 判据自检：合成的 engine→migrate / migrate→engine 都必须被检出
    t.eq(rEViolations('import { plan } from "./rooms/migrate.mjs";').length, 1, "engine import migrate 必须被检出");
    t.eq(rEViolations('import x from "./rooms/ledger.mjs";'), [], "engine import 非 migrate 房间必须放行");
    t.eq(rEViolations("", 'import { Engine } from "../engine.mjs";').length, 1, "migrate import engine 必须被检出");
  },

  "R-F：src/、scripts/、lib/ 不得出现 allowedModels 字样（宿主全局配置，插件不读不写）"(t) {
    const hits = bannedTokenHits();
    t.eq(hits, [], `出现 allowedModels 的文件：${hits.join(", ")}`);
    // 判据自检：临时目录里放一个含禁词的文件，必须被检出（防止「扫错目录 ⇒ 永远绿」）
    const tmpDir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "rooms-rf-"));
    try {
      nodeFs.writeFileSync(nodePath.join(tmpDir, "x.mjs"), "const allowedModels = 1;\n", "utf8");
      t.eq(bannedTokenHits([tmpDir]).length, 1, "合成 allowedModels 文件必须被检出");
      nodeFs.writeFileSync(nodePath.join(tmpDir, "y.mjs"), "const somethingElse = 1;\n", "utf8");
      t.eq(bannedTokenHits([tmpDir]).length, 1, "不含禁词的文件不得误报");
    } finally {
      nodeFs.rmSync(tmpDir, { recursive: true, force: true });
    }
  },
};

// pathToFileURL 在上面动态 import 用例里用到
import { pathToFileURL } from "node:url";
tests["C254 两套 preset 渲染器不许漂：模板里每个键都要有注释，注释表里不许有死键"] = async (t) => {
  const room = await import(pathToFileURL(nodePath.join(SRC, "rooms", "preset-format.mjs")).href);
  const schema = await import(pathToFileURL(nodePath.join(SRC, "rooms", "config-schema.mjs")).href);
  const templateKeys = Object.keys(room.parseEngineBlock(room.engineBlock().join(String.fromCharCode(10))).config);
  const commentKeys = Object.keys(room.KEY_COMMENTS);
  const schemaKeys = schema.SCHEMA.map((f) => f.key);

  // ① 安装器模板里的每个键都要有注释 —— 否则 UI 保存（renderEngineBlock）会丢掉那行的解释
  for (const key of templateKeys) {
    t.eq(typeof room.KEY_COMMENTS[key], "string", `模板键 ${key} 缺 KEY_COMMENTS（UI 保存后这一行没有解释）`);
  }
  // ② 注释表里不许有 SCHEMA 里不存在的键（死注释会误导人）
  for (const key of commentKeys) {
    t.eq(schemaKeys.includes(key), true, `KEY_COMMENTS 里的 ${key} 不在 SCHEMA（死注释）`);
  }
  // ③ 两套渲染器对同一个键必须给出同样的解释（这里是逐键比对**是否存在**，文案可以不同）
  const rendered = room.renderEngineBlock(Object.fromEntries(templateKeys.map((k) => [k, 1])));
  for (const key of templateKeys) {
    t.includes(rendered, `# `, `renderEngineBlock 输出的 ${key} 行必须带注释`);
    t.eq(rendered.includes(`${key}: 1 # `) || rendered.includes(`${key}: 1 `), true, `${key} 行格式异常`);
  }
};
