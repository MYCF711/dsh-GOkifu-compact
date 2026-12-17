/**
 * preset-format —— preset 引擎块的**唯一**文本事实（A2-1，2026-10-30）
 *
 * 为什么独立成房间：这段代码决定 preset YAML 里的「压缩后端那一块」长什么样 ——
 * 注释文本、键顺序、缩进、引号规则都是**给人看的契约**（契约文档 §2.9「preset 块」）。
 * 它同时被两个房间使用：
 *   · R13 install（scripts/install.mjs）—— 安装器写块；
 *   · R11 ui-host（src/ui.mjs）—— 设置页保存时按实际值渲染。
 *
 * 在此之前 ui-host 反向 import 了 scripts/install.mjs（R-A 唯一红点：src → scripts）。
 * 搬家只搬位置，**一个字节的块格式都不许变** —— 本文件的每个字符都是逐行搬来的。
 *
 * 兼容：scripts/install.mjs 保留同名 re-export（test/ui.test.mjs、test/ui-config.test.mjs、
 * test/install-link.test.mjs 都从那里取）。删掉那行 re-export **不会**让文件加载失败，
 * 而是让 `ui`(38/16)、`ui-config`(8/5)、`ui-security`(19/6) 的用例在**运行期**红
 * （导入得到 `undefined`，不是 SyntaxError）；`install-link` 仍 29/0。
 */

export const PKG_NAME = "dsh-gokifu-compact";
import { createBlockScalarTracker, isBlockScalarHeader, findCompactionPluginMembers } from "./yaml-block-scalar.mjs";

export const ENTRY_ID = "gokifu-compact";

/**
 * 找到 `- id: compaction-basic` 那一块并整块替换（按缩进判断块边界）。
 * @returns 新文本；找不到返回 null
 */
function memberRangeEnd(lines, start, foundIndent, inBlockScalar) {
  for (let i = start + 1; i < lines.length; i += 1) {
    if (inBlockScalar[i]) continue;
    const line = lines[i];
    if (line.trim().length === 0) continue;
    if (/^\s*#/.test(line)) continue;
    const lead = (/^\s*/.exec(line)[0] ?? "").length;
    if (lead <= foundIndent) return i;
  }
  return lines.length;
}

function memberFieldIndentOf(lines, start, end, foundIndent, inBlockScalar) {
  for (let i = start + 1; i < end; i += 1) {
    if (inBlockScalar[i]) continue;
    const line = lines[i];
    if (line.trim() === "" || /^\s*#/.test(line)) continue;
    const lead = (/^\s*/.exec(line)[0] ?? "").length;
    if (lead > foundIndent) return lead;
    break;
  }
  return foundIndent + 2;
}

/** 读取成员直接字段的 disabled 语义："true" / "false" / "unknown" / null。 */
function directDisabledState(lines, start, end, fieldIndent, inBlockScalar) {
  let state = null;
  const readKey = (content) => {
    // 键节点可带 YAML tag/属性（如 `!!str disabled`）：剥离前置节点属性后再解码键。
    content = content.replace(/^(?:![^\s]+[ \t]+)+/, "");
    // 完整解码 YAML 键（单引号/双引号转义/裸键）后再判断 disabled；
    // 例如 "disa\u0062led" 必须与裸键 disabled 同义，不能只识别少数预置转义。
    if (content.startsWith('"')) {
      let value = "";
      let i = 1;
      let closed = false;
      while (i < content.length) {
        const ch = content[i];
        if (ch === '"') { closed = true; i += 1; break; }
        if (ch !== "\\") { value += ch; i += 1; continue; }
        const esc = content[i + 1];
        const simple = { '"': '"', "\\": "\\", "/": "/", n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", "0": "\0", a: "\x07", v: "\x0b", e: "\x1b", " ": " ", N: "\u0085", _: "\u00a0", L: "\u2028", P: "\u2029" };
        if (Object.prototype.hasOwnProperty.call(simple, esc)) { value += simple[esc]; i += 2; continue; }
        const widths = { x: 2, u: 4, U: 8 };
        const width = widths[esc];
        if (width !== undefined) {
          const hex = content.slice(i + 2, i + 2 + width);
          if (!new RegExp(`^[0-9a-fA-F]{${width}}$`).test(hex)) return null;
          const cp = Number.parseInt(hex, 16);
          if (cp > 0x10ffff) return null;
          value += String.fromCodePoint(cp);
          i += 2 + width;
          continue;
        }
        return null;
      }
      if (!closed) return null;
      const m = /^\s*:(.*)$/.exec(content.slice(i));
      return value === "disabled" && m !== null ? m[1] : null;
    }
    if (content.startsWith("'")) {
      let value = "";
      let i = 1;
      let closed = false;
      while (i < content.length) {
        if (content[i] === "'") {
          if (content[i + 1] === "'") { value += "'"; i += 2; continue; }
          closed = true; i += 1; break;
        }
        value += content[i]; i += 1;
      }
      if (!closed) return null;
      const m = /^\s*:(.*)$/.exec(content.slice(i));
      return value === "disabled" && m !== null ? m[1] : null;
    }
    const m = /^disabled\s*:(.*)$/.exec(content);
    return m === null ? null : m[1];
  };
  for (let i = start; i < end; i += 1) {
    if (inBlockScalar[i]) continue;
    const line = lines[i];
    if (line.trim() === "" || /^\s*#/.test(line)) continue;
    let content = null;
    if (i === start) {
      // 成员首行：`- disabled: true`（键列在短横后的空白之后）
      const dash = /^\s*-[ \t]*(.*)$/.exec(line);
      if (dash === null) continue;
      content = dash[1];
    } else {
      const lead = (/^\s*/.exec(line)[0] ?? "").length;
      if (lead !== fieldIndent) continue;
      content = line.slice(lead);
    }
    const value = readKey(content);
    if (value === null) continue;
    const m = [null, value];
    let raw = m[1].trim();
    if (raw === "" || raw.startsWith("#")) {
      const nextIndex = (() => {
        for (let j = i + 1; j < end; j += 1) {
          if (inBlockScalar[j]) continue;
          const next = lines[j];
          if (next.trim() === "" || /^\s*#/.test(next)) continue;
          return j;
        }
        return -1;
      })();
      if (nextIndex < 0) return "unknown";
      const nextLead = (/^\s*/.exec(lines[nextIndex]) ?? [""])[0].length;
      const nextText = lines[nextIndex].trim();
      if (nextLead <= fieldIndent) return "unknown";
      raw = nextText.replace(/\s+#.*$/, "");
      if (!/^(true|false)$/.test(raw)) return "unknown";
    } else {
      const hash = raw.search(/[ \t]#/);
      raw = (hash >= 0 ? raw.slice(0, hash) : raw).trim();
      if (!/^(true|false)$/.test(raw)) return "unknown";
    }
    const current = raw === "true" ? "true" : "false";
    if (state !== null && state !== current) return "unknown";
    state = current;
  }
  return state;
}

function buildMemberReplacement(foundIndent, fieldIndent, disabledState, blockLines) {
  const replacement = blockLines.map((line) => foundIndent + line);
  if (disabledState === "true") {
    const idAt = replacement.findIndex((line) => /^\s*-\s+id\s*:/.test(line));
    // 按新模板首行里短横后的真实键列写入 disabled，不能沿用旧成员的键列（旧成员可能 `-  id`）。
    const templateLine = blockLines.find((line) => /^\s*-\s+(?:id|'id'|"id")\s*:/.test(line)) ?? "- id:";
    const templateKeyColumn = (/^\s*-[ \t]*/.exec(templateLine) ?? ["- "])[0].length;
    const newFieldIndent = foundIndent.length + templateKeyColumn;
    replacement.splice(idAt >= 0 ? idAt + 1 : 0, 0, `${" ".repeat(newFieldIndent)}disabled: true`);
  }
  return replacement;
}

/**
 * 找到 `- id: compaction-basic` 那一块并整块替换（按缩进判断块边界）。
 * 若文本是结构化 preset，只替换真实 config.plugins 成员，绝不碰 metadata/块标量里的同名示例；
 * 直接 disabled 字段无法确认时拒绝替换（返回 null）。
 * @returns 新文本；找不到或无法安全确认返回 null
 */
export function replaceCompactionBlock(text, blockLines) {
  const eol = /\r\n/.test(text) ? "\r\n" : "\n";
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const scalarTracker = createBlockScalarTracker();
  const kinds = lines.map((line) => scalarTracker.skipLineKind(line));
  const inBlockScalar = kinds.map((kind, i) => kind.blockScalar && !isBlockScalarHeader(lines[i].trimStart()));
  const structured = findCompactionPluginMembers(lines);
  let start = -1;
  let foundIndent = "";
  let fieldIndent = -1;
  if (structured.structured) {
    if (structured.uncertain === true) return null;
    const target = structured.members.find((member) => member.id === "compaction-basic");
    if (target === undefined) return null;
    start = target.startIndex;
    foundIndent = (/^\s*/.exec(lines[start]) ?? [""])[0];
    const end = memberRangeEnd(lines, start, foundIndent.length, inBlockScalar);
    fieldIndent = target.fieldIndent ?? memberFieldIndentOf(lines, start, end, foundIndent.length, inBlockScalar);
  } else {
    const startPattern = /^(\s*)- id: compaction-basic\s*(?:#.*)?$/;
    const dashOnlyPattern = /^(\s*)-\s*(?:#.*)?$/;
    const idFieldPattern = /^(\s*)id\s*:\s*compaction-basic\s*(?:#.*)?$/;
    for (let i = 0; i < lines.length; i += 1) {
      if (inBlockScalar[i]) continue;
      const m = startPattern.exec(lines[i]);
      if (m) { start = i; foundIndent = m[1]; break; }
      const dash = dashOnlyPattern.exec(lines[i]);
      if (!dash) continue;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (inBlockScalar[j]) continue;
        if (lines[j].trim() === "" || /^\s*#/.test(lines[j])) continue;
        const nextLead = (/^\s*/.exec(lines[j]) ?? [""])[0].length;
        if (nextLead <= dash[1].length) break;
        if (nextLead === dash[1].length + 2 && idFieldPattern.test(lines[j])) {
          start = i;
          foundIndent = dash[1];
        }
        break;
      }
      if (start >= 0) break;
    }
    if (start < 0) return null;
    const end = memberRangeEnd(lines, start, foundIndent.length, inBlockScalar);
    fieldIndent = memberFieldIndentOf(lines, start, end, foundIndent.length, inBlockScalar);
  }
  const end = memberRangeEnd(lines, start, foundIndent.length, inBlockScalar);
  const disabledState = directDisabledState(lines, start, end, fieldIndent, inBlockScalar);
  if (disabledState === "unknown") return null;
  const replacement = buildMemberReplacement(foundIndent, fieldIndent, disabledState, blockLines);
  return [...lines.slice(0, start), ...replacement, ...lines.slice(end)].join(eol);
}

/** 逐成员替换文件中全部 `compaction-basic` 块；返回 { text, count }。 */
export function replaceAllCompactionBlocks(text, blockLines) {
  const eol = /\r\n/.test(text) ? "\r\n" : "\n";
  const source = String(text ?? "");
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const found = findCompactionPluginMembers(lines);
  if (found.structured) {
    if (found.uncertain === true) return { text: source, count: 0 };
    const tracker = createBlockScalarTracker();
    const inBlockScalar = lines.map((line) => {
      const kind = tracker.skipLineKind(line);
      return kind.blockScalar && !isBlockScalarHeader(line.trimStart());
    });
    const targets = found.members
      .filter((member) => member.id === "compaction-basic")
      .map((member) => {
        const foundIndentText = (/^\s*/.exec(lines[member.startIndex]) ?? [""])[0];
        const end = memberRangeEnd(lines, member.startIndex, foundIndentText.length, inBlockScalar);
        const fieldIndent = member.fieldIndent ?? memberFieldIndentOf(lines, member.startIndex, end, foundIndentText.length, inBlockScalar);
        const disabledState = directDisabledState(lines, member.startIndex, end, fieldIndent, inBlockScalar);
        return { start: member.startIndex, end, foundIndent: foundIndentText, fieldIndent, disabledState };
      });
    if (targets.some((target) => target.disabledState === "unknown")) return { text: source, count: 0 };
    const nextLines = lines.slice();
    let count = 0;
    for (const target of targets.sort((a, b) => b.start - a.start)) {
      const replacement = buildMemberReplacement(target.foundIndent, target.fieldIndent, target.disabledState, blockLines);
      nextLines.splice(target.start, target.end - target.start, ...replacement);
      count += 1;
    }
    return { text: count > 0 ? nextLines.join(eol) : source, count };
  }
  let current = source;
  let count = 0;
  for (let guard = 0; guard < 1000; guard += 1) {
    const next = replaceCompactionBlock(current, blockLines);
    if (next === null) break;
    current = next;
    count += 1;
  }
  return { text: current, count };
}

/** 在保留原始换行符（含 CRLF）的文本里，按 parseEngineBlock 的行范围替换 raw。 */
export function replaceEngineBlockRaw(text, parsed, rewrittenRaw) {
  if (!parsed || typeof parsed.raw !== "string" || !Number.isInteger(parsed.rawStartLine) || !Number.isInteger(parsed.rawEndLine)) return null;
  const source = String(text);
  const matches = [...source.matchAll(/\r?\n/g)];
  const offsetOf = (line) => {
    if (line <= 0) return 0;
    if (line === matches.length + 1) return source.length; // 末项独占结束行的 EOF 哨兵
    if (line > matches.length + 1) return null;
    return matches[line - 1].index + matches[line - 1][0].length;
  };
  const start = offsetOf(parsed.rawStartLine);
  const end = offsetOf(parsed.rawEndLine);
  if (start === null || end === null || !(start <= end) || end > source.length) return null;
  const eol = parsed.rawStartLine < matches.length ? matches[parsed.rawStartLine][0] : (/\r\n/.test(source) ? "\r\n" : "\n");
  const rewritten = rewrittenRaw.replace(/\n/g, eol);
  const original = source.slice(start, end);
  // parsed.raw 自带的空白行/末尾换行属于块本体；原始区间比它多出的换行才是与下一项之间的分隔。
  // 无论 rewritten 自己是否已以换行结尾，都要把这个分隔原样补回，不能因末尾已有 \n 就吞掉。
  const countLineBreaks = (value) => (String(value).match(/\r?\n/g) ?? []).length;
  const trailingLineBreaks = (value) => {
    const match = /(?:\r?\n)+$/.exec(String(value));
    return match === null ? { count: 0, text: "" } : { count: countLineBreaks(match[0]), text: match[0] };
  };
  const rawTail = trailingLineBreaks(parsed.raw);
  const originalTail = trailingLineBreaks(original);
  // original = raw（规范化）覆盖的物理行 + 行尾换行 + 分隔下一项的空白/换行；
  // raw 尾部的空行数与 original 完整尾部换行数之差只是「raw 没有、但 physical 行需要」的额外分隔。
  const separatorCount = Math.max(0, originalTail.count - rawTail.count);
  let tail = "";
  if (trailingLineBreaks(rewrittenRaw).count === 0) {
    // 新渲染块不带尾换行：完整继承原块尾部的换行/空行（否则会少一个行尾并粘住下一项）。
    tail = originalTail.text;
  } else if (separatorCount > 0) {
    // rewritten 自带内容尾换行（如 |+ 块标量）：仍要额外补回末尾分隔，不能因已有换行就吞掉。
    const tokens = [...originalTail.text.matchAll(/\r?\n/g)];
    tail = tokens.slice(-separatorCount).map((m) => m[0]).join("");
  }
  return source.slice(0, start) + rewritten + tail + source.slice(end);
}

/** 我们的引擎块（不含缩进，缩进由 replaceCompactionBlock 加）。 */
/**
 * 检测「用户层 patch 是否把压缩引擎又盖回官方实现」。
 *
 * 为什么（2026-11-02 实机事故）：profile 的 `cordis.patch.yml`（用户层）是**最后**应用的一层。
 * GUI 的预设编辑器/快照会把它整份复制出来（含 `- id: preset-*` 与内层的 compaction 成员）；
 * 一旦里面写的是 `@deepseek-ai/dsh-compaction-basic`，插件 bundle 层里"换成 engine"的覆盖就被遮蔽 ——
 * 表现是：插件 UI 正常、工具齐全、doctor 的「压缩后端已接管」还是 ✓，但会话里跑的其实是官方压缩，
 * keeper 根本没跑（`chess-context/` 不再落盘）。这是静默失效，必须单独检查。
 *
 * @param {string} patchText 用户层 patch 文本
 * @returns {string[]} 被遮蔽的 preset id 列表（空数组 = 没被遮蔽）
 */
export function findShadowedUserPresets(patchText) {
  const LF = String.fromCharCode(10);
  const CR = String.fromCharCode(13);
  const lines = String(patchText ?? "")
    .split(LF)
    .map((line) => (line.endsWith(CR) ? line.slice(0, -1) : line));
  const found = [];
  let current = null;
  for (const line of lines) {
    // 只看**顶层** `- id: preset-*`（行首无缩进），缩进的是内层成员
    const preset = /^-\s*id:\s*(preset-[A-Za-z0-9._-]+)\s*$/.exec(line);
    if (preset) {
      current = { id: preset[1], bad: false };
      found.push(current);
      continue;
    }
    if (current === null) continue;
    if (/dsh-compaction-basic/.test(line) || /^-\s*id:\s*compaction-basic\s*$/.test(line)) current.bad = true;
  }
  return found.filter((item) => item.bad).map((item) => item.id);
}

export function engineBlock() {
  return [
    `# ★ 压缩后端：棋谱式增量 fold（失败记忆 + 手割 + 置换检测）。`,
    `#   替换掉原来的 @deepseek-ai/dsh-compaction-basic —— 两者会抢同一个 ctx.compaction。`,
    `#   回滚：dsh-gokifu-compact revert   （恢复 .bak-before-gokifu-* 备份）`,
    `- id: ${ENTRY_ID}`,
    `  name: '${PKG_NAME}/engine'`,
    `  config:`,
    `    auto: true                # 自动压缩：继承基类的 between-step 压力触发`,
    `    thresholdRatio: 0.45      # 压力闸：min(窗口×0.45, 窗口−输出预留−64K)`,
    `    firstFoldRatio: 0.30      # 首折阈值：只作用于本会话第一次 fold（0 = 关闭）`,
    `    headroomTokens: 65536`,
    `    retainRatio: 0.16         # 逐字保留的近期尾部`,
    `    growthFloorTokens: 40000  # 增长闸：距上次 fold 至少新增这么多 token`,
    `    minFoldTokens: 8000`,
    `    autoBackfill: true        # 【已停用】引擎不读这一行（真正的开关是下一行）；留着只为老 preset 兼容`,
    `    autoArchiveBackfill: false # 后台自动补折归档会话尾巴；打开会**产生模型摘要费用**（实测历史上花过 $11.05、真实使用 0 次，故默认关）`,
    `    summaryMode: hybrid       # hybrid | rules（零模型调用）| llm`,
    `    summarizationProvider: '' # 留空 = 跟随当前路由`,
    `    summarizationModel: ''    # 想用免费模型，先确认 provider 模型表里有那个 id`,
    `    hotLedger: true`,
    `    hotLedgerMaxTokens: 500`,
    `    hotLedgerMarkers: semantic`,
    `    hotLedgerReplace: true`,
    `    queryRecall: false         # 按当前问题里的文件/符号补已有证据（默认关，零模型调用）`,
    `    transposition: true`,
    `    tier2After: 8`,
    `    closeoutFold: true       # 归档（session/disposed）时补一次折叠，别留未压缩的尾巴`,
    `    closeoutMinEvents: 40    # 尾巴至少这么多事件才补（太少不值得一次模型调用）`,
    `    closeoutTimeoutMs: 90000 # 收尾折叠硬超时；超时只记日志，归档继续`,
    `    closeoutMaxFoldTokens: 150000 # 分段收尾的单段输入上限（宿主窗口大时可调大，减少补账轮次）`,
    `    foreignPresets: ''        # 留空 = 只接管官方四个预设；'all' 或 id 列表（preset-ops-ptc,preset-hub）= 连别的插件的 preset 一起接管（写机器级 patch；首次启动尚未读取新覆盖，正常退出时才写入，之后再次启动才应用）`,
  ];
}

/**
 * 解析 preset 文本里我们那一块（`- id: gokifu-compact`）。
 * raw 覆盖「紧贴 id 行的注释 + 整块」，这样替换时注释不会重复。
 */
/** 解析映射行开头的直接键（支持裸键与单/双引号键）。 */
function parseMappingKeyContent(content) {
  const source = String(content ?? "");
  const propMatch = /^(?:(?:[!&]\S+)[ \t]+)*/.exec(source);
  const propPrefix = propMatch === null ? "" : propMatch[0];
  const body = source.slice(propPrefix.length);
  const m = /^(?:([A-Za-z0-9_.-]+)|'((?:[^']|'')*)'|"(?:[^"\\]|\\.)*")\s*:/.exec(body);
  if (m === null) return null;
  let key;
  if (m[1] !== undefined) key = m[1];
  else if (m[2] !== undefined) key = m[2].replace(/''/g, "'");
  else {
    const token = /^"(?:[^"\\]|\\.)*"/.exec(body)[0];
    // 双引号键必须按完整 YAML 转义解码（`\u0063onfig` → `config`）；解码失败明确报错，不能静默跳过。
    const decoded = parseScalar(token);
    if (typeof decoded !== "string" || decoded === "") {
      return { key: null, invalidKey: true, rawKey: token, propPrefix, rest: body.slice(m[0].length) };
    }
    key = decoded;
  }
  // 原始键 token（含引号，不含冒号后的空白）：未编辑字段写回时保留引号形状。
  const rawKeyMatch = /^(?:[A-Za-z0-9_.-]+|'(?:[^']|'')*'|"(?:[^"\\]|\\.)*")/.exec(body);
  const rawKey = rawKeyMatch === null ? null : rawKeyMatch[0];
  return { key, rawKey, propPrefix, rest: body.slice(m[0].length) };
}

const KEY_STYLES = Symbol("gokifu.presetKeyStyles");

/**
 * 区分「文本确认没有引擎块」与「结构/键无法确认」：批量保存时前者可跳过，后者必须中止整批。
 */
export function engineBlockPresence(text) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  const members = findCompactionPluginMembers(lines);
  if (members.uncertain === true) {
    return { status: "uncertain", reason: "插件成员结构键无法安全解码" };
  }
  const parsed = parseEngineBlock(text);
  if (parsed !== null) return { status: "present", parsed };
  return { status: "absent" };
}

export function parseEngineBlock(text) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  // 块标量正文（persona suffix 里的示例）不参与 id / config 匹配；头行保留给 config 检查
  // 以便 `config: |` 仍按不支持的写法报错。
  const tracker = createBlockScalarTracker();
  const kinds = lines.map((line) => tracker.skipLineKind(line));
  const skip = kinds.map((kind, i) => {
    if (!kind.skip) return false;
    const lead = (/^[ \t]*/.exec(lines[i]) ?? [""])[0].length;
    return !isBlockScalarHeader(lines[i].slice(lead));
  });
  const idRe = /^([ \t]*)(-[ \t]+)(?:id|'id'|"id")[ \t]*:[ \t]*(?:'gokifu-compact'|"gokifu-compact"|gokifu-compact)\s*(?:#.*)?$/;
  let start = -1;
  let indent = "";
  let directFieldIndent = -1;
  const structuredMembers = findCompactionPluginMembers(lines);
  if (structuredMembers.structured) {
    if (structuredMembers.uncertain === true) return null;
    const member = structuredMembers.members.find((item) => item.id === ENTRY_ID);
    if (member !== undefined) {
      start = member.startIndex;
      indent = (/^([ \t]*)/.exec(lines[start]) ?? ["", ""])[1];
      directFieldIndent = member.fieldIndent ?? indent.length + 2;
    } else {
      // 混合文件里可能同时有 preset-* 条目和顶层引擎条目：只认真实顶层序列项，
      // 不拿 preset 的 metadata.examples / 块标量正文里的普通列表项冒充。
      let rootIndent = -1;
      for (let i = 0; i < lines.length; i += 1) {
        if (skip[i]) continue;
        const t = lines[i].trim();
        if (t === "" || t.startsWith("#")) continue;
        rootIndent = (/^[ \t]*/.exec(lines[i]) ?? [""])[0].length;
        break;
      }
      if (rootIndent >= 0) {
        for (let i = 0; i < lines.length; i += 1) {
          if (skip[i]) continue;
          const lead = (/^[ \t]*/.exec(lines[i]) ?? [""])[0].length;
          if (lead !== rootIndent) continue;
          const m = idRe.exec(lines[i]);
          if (m === null) continue;
          start = i;
          indent = m[1];
          directFieldIndent = m[1].length + m[2].length;
          break;
        }
      }
      if (start < 0) return null;
    }
  } else {
    for (let i = 0; i < lines.length; i += 1) {
      if (skip[i]) continue;
      const m = idRe.exec(lines[i]);
      if (m) {
        start = i;
        indent = m[1];
        directFieldIndent = m[1].length + m[2].length;
        break;
      }
    }
  }
  if (start < 0) return null;
  // 往上吞掉同缩进的注释行（它们属于这一块）
  let first = start;
  while (first > 0 && /^\s*#/.test(lines[first - 1]) && /^(\s*)/.exec(lines[first - 1])[1].length === indent.length) first -= 1;
  // 往下找块尾：同缩进的下一个条目，或更浅的层级
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim().length === 0) continue;
    if (/^\s*#/.test(line)) continue;
    const lead = /^(\s*)/.exec(line)[1].length;
    if (lead <= indent.length && /^-\s/.test(line.trim())) {
      end = i;
      break;
    }
    if (lead < indent.length) {
      end = i;
      break;
    }
  }
  const raw = lines.slice(first, end).join("\n");
  // 原始行号：调用方需在带 CRLF 的原文中按同一行范围定位，不能拿归一化后的 raw 做子串替换。
  const rawStartLine = first;
  const rawEndLine = end;
  const config = {};
  const keyStyles = {};
  const configFieldOffsets = {};
  let configHeaderLine = -1;
  let configFieldIndent = -1;
  let configIndent = -1;
  let fieldIndent = -1;
  let configError = null;
  for (let i = start; i < end; i += 1) {
    const firstDash = i === start ? /^([ \t]*)-[ \t]+(.*)$/.exec(lines[i]) : null;
    const line = firstDash === null ? lines[i] : firstDash[2];
    const lead = firstDash === null ? /^(\s*)/.exec(line)[1].length : lines[i].length - firstDash[2].length;
    const content = firstDash === null ? line.slice(lead) : firstDash[2];
    const propCandidate = firstDash === null && kinds[i]?.propertyLine === true && !isBlockScalarHeader(content);
    if (firstDash === null && skip[i] && !propCandidate) continue;
    if (lines[i].trim().length === 0) continue;
    if (content.startsWith("#")) continue;
    if (configIndent < 0) {
      // 只把引擎条目自己的直接字段当成引擎 config；metadata.config 等嵌套键必须跳过。
      if (lead !== directFieldIndent) continue;
      const entry = parseMappingKeyContent(content);
      if (entry?.invalidKey === true) {
        configError = `无法解码引擎成员键：${content.slice(0, 60)}`;
        break;
      }
      if (entry === null || entry.key !== "config") continue;
      if (propCandidate) {
        // `config: &cfg` 这类节点属性行不能被跳过器静默当成普通行，否则会返回空配置。
        configError = `config 带节点属性（${content.slice(0, 60)}），无法安全保留其它字段`;
        break;
      }
      const rest = entry.rest.trim();
      if (rest !== "" && !rest.startsWith("#")) {
        // 内联 flow mapping 无法在不重写其它字段的情况下安全保留，拒绝暂存。
        configError = "config 不是块映射（内联写法无法安全保留其它字段）";
        break;
      }
      configIndent = lead;
      configHeaderLine = i;
      continue;
    }
    if (lead <= configIndent) break;
    if (fieldIndent < 0) fieldIndent = lead;
    if (lead > fieldIndent) {
      // 嵌套内容/块标量正文：无法安全 round-trip 时拒绝保存，避免丢字段。
      configError = "config 含嵌套结构或块标量，无法安全保留其它字段";
      break;
    }
    if (lead < fieldIndent) continue;
    const field = parseMappingKeyContent(content);
    if (field === null || field.invalidKey === true) {
      configError = `无法解析 config 行：${content.slice(0, 60)}`;
      break;
    }
    const fieldName = field.key;
    if (field.rawKey !== null && field.rawKey !== fieldName) keyStyles[fieldName] = field.rawKey;
    const rawValue = field.rest.trim();
    if (rawValue === "" || rawValue.startsWith("#") || isBlockScalarHeader(rawValue) || /^[!&]/.test(rawValue)) {
      configError = `config 字段 ${fieldName} 是嵌套/块标量或节点属性，无法安全保留`;
      break;
    }
    // 只有 foreignPresets 保留历史空集合兼容规则（`[]`/`{}` → 空串）；其它字段的 YAML
    // 集合值若强行转成字符串会改掉类型（如 modelPolicies: [] 被写成 ''），暂存前明确拒绝。
    if (/^[\[{]/.test(rawValue) && fieldName !== "foreignPresets") {
      configError = `config 字段 ${fieldName} 是 YAML 集合/嵌套结构（${rawValue.slice(0, 24)}），无法安全保留类型`;
      break;
    }
    let value;
    const quotedValue = rawValue.startsWith("'") || rawValue.startsWith('"');
    if (fieldName === "foreignPresets" && !quotedValue && rawValue.startsWith("[")) {
      const close = rawValue.indexOf("]");
      if (close < 0 || rawValue.slice(close + 1).replace(/#.*$/, "").trim() !== "") {
        configError = "无法解析 config 字段 foreignPresets 的 YAML 列表";
        break;
      }
      const inner = rawValue.slice(1, close).trim();
      if (inner === "") value = "";
      else {
        const items = inner.split(",").map((item) => {
          const parsedItem = parseScalar(item);
          if (typeof parsedItem !== "string") return null;
          return parsedItem.trim();
        });
        if (items.some((item) => item === null || item === "" || /[\[\]{}]/.test(item))) {
          configError = "无法解析 config 字段 foreignPresets 的 YAML 列表";
          break;
        }
        value = items.join(",");
      }
    } else {
      value = parseScalar(field.rest);
    }
    if (value === undefined) {
      configError = `无法解析 config 字段 ${fieldName}`;
      break;
    }
    config[fieldName] = value;
    if (configFieldIndent < 0) configFieldIndent = fieldIndent;
    configFieldOffsets[fieldName] = i - first;
  }
  if (Object.keys(keyStyles).length > 0) {
    Object.defineProperty(config, KEY_STYLES, { value: keyStyles, enumerable: true });
  }
  const result = configError === null
    ? { indent, raw, rawStartLine, rawEndLine, config, commentLines: [] }
    : { indent, raw, rawStartLine, rawEndLine, config, commentLines: [], configError };
  Object.defineProperty(result, "rawMeta", {
    value: {
      configHeaderLine: configHeaderLine < 0 ? -1 : configHeaderLine - first,
      configFieldIndent,
      configFieldOffsets,
      directFieldIndent,
      memberMissingConfig: configError === null && configHeaderLine < 0,
      configEmptyHeader: configError === null && configHeaderLine >= 0 && configFieldIndent < 0,
    },
    enumerable: false,
  });
  return result;
}

/**
 * 只更新引擎块 config 里被编辑的字段，其余原文（成员外层字段如锚点 name、未编辑配置、
 * 注释与缩进）逐字保留。无法确认值边界时返回 { ok:false, error }，调用方应拒绝暂存。
 */
export function patchEngineBlockConfigRaw(parsed, patch) {
  if (!parsed || typeof parsed.raw !== "string" || !parsed.rawMeta) {
    return { ok: false, error: "缺少引擎块原文元数据，无法只替换编辑字段" };
  }
  const meta = parsed.rawMeta;
  if (meta.memberMissingConfig === true && Number.isInteger(meta.directFieldIndent) && meta.directFieldIndent >= 0) {
    // 引擎成员确实没有直接 config 键：在成员字段列追加 config 块及本次编辑字段。
    // 若原解析存在结构错误（如无法解码的已有 config 键），memberMissingConfig 为 false，仍走下方拒绝分支。
    const entryLines = String(parsed.raw ?? "").replace(/\r\n/g, "\n").split("\n");
    while (entryLines.length > 0 && entryLines.at(-1).trim() === "") entryLines.pop();
    const keyIndent = " ".repeat(meta.directFieldIndent);
    const fieldIndent = " ".repeat(meta.directFieldIndent + 2);
    const addedFields = [];
    for (const [key, value] of Object.entries(patch ?? {})) {
      const keyText = /^[A-Za-z0-9_.-]+$/.test(key) ? key : JSON.stringify(key);
      const note = KEY_COMMENTS[key];
      const pad = " ".repeat(Math.max(1, 20 - key.length));
      addedFields.push(`${fieldIndent}${keyText}: ${formatScalar(value)}${note ? `${pad}# ${note}` : ""}`);
    }
    entryLines.push(`${keyIndent}config:`, ...addedFields);
    const addedRaw = entryLines.join("\n");
    const reparsedAdded = parseEngineBlock(addedRaw);
    if (reparsedAdded === null || reparsedAdded.configError) {
      return { ok: false, error: `新增引擎 config 块后无法重新解析：${reparsedAdded?.configError ?? "块丢失"}` };
    }
    for (const [key, value] of Object.entries(patch ?? {})) {
      if (JSON.stringify(reparsedAdded.config[key]) !== JSON.stringify(value)) {
        return { ok: false, error: `新增配置字段 ${key} 校验不一致` };
      }
    }
    return { ok: true, raw: addedRaw };
  }
  if (meta.configEmptyHeader === true && Number.isInteger(meta.directFieldIndent) && meta.directFieldIndent >= 0 && Number.isInteger(meta.configHeaderLine) && meta.configHeaderLine >= 0) {
    // 旧式引擎块已经写着裸 `config:` 头、下面只有注释/空行：按成员键列插入首个设置，
    // 保留原有 config 头与注释；已有但无法解析的 config 仍走下方拒绝分支。
    const entryLines = String(parsed.raw ?? "").replace(/\r\n/g, "\n").split("\n");
    while (entryLines.length > 0 && entryLines.at(-1).trim() === "") entryLines.pop();
    const headerIndex = Math.min(meta.configHeaderLine, entryLines.length - 1);
    const fieldIndent = " ".repeat(meta.directFieldIndent + 2);
    const addedFields = [];
    for (const [key, value] of Object.entries(patch ?? {})) {
      const keyText = /^[A-Za-z0-9_.-]+$/.test(key) ? key : JSON.stringify(key);
      const note = KEY_COMMENTS[key];
      const pad = " ".repeat(Math.max(1, 20 - key.length));
      addedFields.push(`${fieldIndent}${keyText}: ${formatScalar(value)}${note ? `${pad}# ${note}` : ""}`);
    }
    entryLines.splice(headerIndex + 1, 0, ...addedFields);
    const addedRaw = entryLines.join("\n");
    const reparsedAdded = parseEngineBlock(addedRaw);
    if (reparsedAdded === null || reparsedAdded.configError) {
      return { ok: false, error: `补写空 config 后无法重新解析：${reparsedAdded?.configError ?? "块丢失"}` };
    }
    for (const [key, value] of Object.entries(patch ?? {})) {
      if (JSON.stringify(reparsedAdded.config[key]) !== JSON.stringify(value)) {
        return { ok: false, error: `补写配置字段 ${key} 校验不一致` };
      }
    }
    return { ok: true, raw: addedRaw };
  }
  if (meta.configHeaderLine < 0 || meta.configFieldIndent < 0) {
    return { ok: false, error: "引擎块没有可安全更新的 config 映射" };
  }
  const lines = parsed.raw.replace(/\r\n/g, "\n").split("\n");
  const replaceLine = (lineIndex, key, value) => {
    const line = lines[lineIndex];
    if (typeof line !== "string") return { ok: false, error: `找不到配置字段 ${key} 的原文行` };
    const lead = (/^[ \t]*/.exec(line) ?? [""])[0];
    const content = line.slice(lead.length);
    const entry = parseMappingKeyContent(content);
    if (entry === null || entry.invalidKey === true || entry.key !== key) {
      return { ok: false, error: `配置字段 ${key} 的原文行无法安全解析` };
    }
    const rest = entry.rest;
    const gap = (/^[ \t]*/.exec(rest) ?? [""])[0];
    const afterGap = rest.slice(gap.length);
    let comment = "";
    if (/^['"]/.test(afterGap)) {
      const quote = afterGap[0];
      let i = 1;
      let closed = false;
      for (; i < afterGap.length; i += 1) {
        const ch = afterGap[i];
        if (quote === "'" && ch === "'" && afterGap[i + 1] === "'") { i += 1; continue; }
        if (quote === '"' && ch === "\\") { i += 1; continue; }
        if (ch === quote) { closed = true; break; }
      }
      if (!closed) return { ok: false, error: `配置字段 ${key} 的引号值未闭合` };
      const tail = afterGap.slice(i + 1);
      const cm = /^[ \t]*(?:#.*)?$/.exec(tail);
      if (cm === null) return { ok: false, error: `配置字段 ${key} 的值后存在无法保留的内容` };
      const hash = tail.indexOf("#");
      if (hash >= 0) comment = tail.slice(hash).trimEnd();
    } else {
      const hash = afterGap.search(/[ \t]#/);
      if (hash >= 0) comment = afterGap.slice(hash).trim();
    }
    const prefix = content.slice(0, content.length - rest.length);
    lines[lineIndex] = `${lead}${prefix}${gap}${formatScalar(value)}${comment ? `  ${comment}` : ""}`;
    return { ok: true };
  };
  const replacements = [];
  const additions = [];
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (Object.prototype.hasOwnProperty.call(meta.configFieldOffsets, key)) {
      const result = replaceLine(meta.configFieldOffsets[key], key, value);
      if (!result.ok) return result;
    } else {
      const keyText = /^[A-Za-z0-9_.-]+$/.test(key) ? key : JSON.stringify(key);
      const note = KEY_COMMENTS[key];
      const pad = " ".repeat(Math.max(1, 20 - key.length));
      additions.push(`${" ".repeat(meta.configFieldIndent)}${keyText}: ${formatScalar(value)}${note ? `${pad}# ${note}` : ""}`);
    }
  }
  if (additions.length > 0) {
    const fieldLines = Object.values(meta.configFieldOffsets);
    const anchor = fieldLines.length > 0 ? Math.max(...fieldLines) : meta.configHeaderLine;
    replacements.push({ index: anchor + 1, insert: additions });
  }
  // 从后往前应用，避免插入行改写尚待替换的行号。
  const ordered = replacements.sort((a, b) => b.index - a.index);
  if (ordered.length > 0) {
    const seen = new Set();
    for (const change of ordered) {
      if (change.insert !== undefined) {
        if (seen.has(change.index)) { lines.splice(change.index, 0, ...change.insert); }
        else { seen.add(change.index); lines.splice(change.index, 0, ...change.insert); }
      }
    }
  }
  // 上面的 replacements 仅记录插入；字段替换已直接写入 lines。最后按解析结果核对每个被编辑字段。
  const newRaw = lines.join("\n");
  const reparsed = parseEngineBlock(newRaw);
  if (reparsed === null || reparsed.configError) {
    return { ok: false, error: `更新后的引擎块无法重新解析：${reparsed?.configError ?? "块丢失"}` };
  }
  for (const [key, value] of Object.entries(patch ?? {})) {
    const got = reparsed.config[key];
    if (JSON.stringify(got) !== JSON.stringify(value)) {
      return { ok: false, error: `更新后的配置字段 ${key} 校验不一致` };
    }
  }
  return { ok: true, raw: newRaw };
}

/** 解码单/双引号 YAML 标量；无法完整解码时返回 null（保守不改写）。 */
function decodeYamlQuotedValue(quote, raw) {
  const body = raw.slice(1, -1);
  if (quote === "'") return body.replace(/''/g, "'");
  let out = "";
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch !== "\\") { out += ch; continue; }
    const esc = body[i + 1];
    const simple = { '"': '"', "\\": "\\", "/": "/", n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", "0": "\0", a: "\x07", v: "\x0b", e: "\x1b", " ": " ", N: "\u0085", _: "\u00a0", L: "\u2028", P: "\u2029" };
    if (Object.prototype.hasOwnProperty.call(simple, esc)) { out += simple[esc]; i += 1; continue; }
    const widths = { x: 2, u: 4, U: 8 };
    const width = widths[esc];
    if (width !== undefined) {
      const hex = body.slice(i + 2, i + 2 + width);
      if (!new RegExp(`^[0-9a-fA-F]{${width}}$`).test(hex)) return null;
      const cp = Number.parseInt(hex, 16);
      if (cp > 0x10ffff) return null;
      out += String.fromCodePoint(cp);
      i += 1 + width;
      continue;
    }
    return null;
  }
  return out;
}

/** 定位并只替换引擎块中 `name:` 的值；节点属性（锚点/tag）与键前缀原样保留。 */
function rewriteNameValueInBlock(lines, start, idIndent, blockEnd, skipLine = () => false) {
  let fieldIndent = null;
  for (let i = start + 1; i < blockEnd; i += 1) {
    if (skipLine(i)) continue;
    const line = lines[i];
    if (line.trim() === "" || /^\s*#/.test(line)) continue;
    const lead = (/^\s*/.exec(line) ?? [""])[0].length;
    if (lead <= idIndent) break;
    if (fieldIndent === null) fieldIndent = lead;
    if (lead !== fieldIndent) continue;
    const content = line.slice(lead);
    const entry = parseMappingKeyContent(content);
    if (entry?.invalidKey === true) return { status: "error" };
    if (entry === null || entry.key !== "name") continue;
    // 精确切开 name 键与冒号后的空白/节点属性，只替换标量值本体。
    const propMatch = /^(?:(?:[!&]\S+)[ \t]+)*/.exec(content);
    const propPrefix = propMatch === null ? "" : propMatch[0];
    const body = content.slice(propPrefix.length);
    const keyMatch = /^(?:name|'name'|"name")[ \t]*:/.exec(body);
    if (keyMatch === null) return { status: "error" };
    const rest = body.slice(keyMatch[0].length);
    const gap = (/^[ \t]*/.exec(rest) ?? [""])[0];
    const afterGap = rest.slice(gap.length);
    const valuePropMatch = /^(?:(?:[!&]\S+)[ \t]+)*/.exec(afterGap);
    const valueProps = valuePropMatch === null ? "" : valuePropMatch[0];
    const valueTail = afterGap.slice(valueProps.length);
    const prefix = `${" ".repeat(lead)}${propPrefix}${keyMatch[0]}${gap}${valueProps}`;
    const currentNew = `'${PKG_NAME}/engine'`;
    const stripOuterComment = (text) => {
      let quote = null;
      for (let k = 0; k < text.length; k += 1) {
        const ch = text[k];
        if (quote !== null) {
          if (quote === "'" && ch === "'" && text[k + 1] === "'") k += 1;
          else if (quote === '"' && ch === "\\") k += 1;
          else if (ch === quote) quote = null;
          continue;
        }
        if (ch === "'" || ch === '"') { quote = ch; continue; }
        if (ch === "#" && k > 0 && /[ \t]/.test(text[k - 1])) return { value: text.slice(0, k).trimEnd(), comment: ` ${text.slice(k).trim()}` };
      }
      return { value: text.trimEnd(), comment: "" };
    };
    // 多行带引号标量：整段替换（保留值节点属性，如 &anchor）。
    if (/^['"]/.test(valueTail.trimStart())) {
      const trimmedLead = (/^[ \t]*/.exec(valueTail) ?? [""])[0];
      const quoted = valueTail.slice(trimmedLead.length);
      const quote = quoted[0];
      let scanLine = i;
      let text = quoted;
      let k = 1;
      let closed = false;
      let closeLine = -1;
      while (scanLine < blockEnd) {
        for (; k < text.length; k += 1) {
          const ch = text[k];
          if (quote === "'" && ch === "'" && text[k + 1] === "'") { k += 1; continue; }
          if (quote === '"' && ch === "\\") { k += 1; continue; }
          if (ch === quote) { closed = true; closeLine = scanLine; break; }
        }
        if (closed) break;
        scanLine += 1;
        if (scanLine >= blockEnd) break;
        const next = lines[scanLine];
        if (next.trim() !== "" && (/^\s*/.exec(next) ?? [""])[0].length <= idIndent) break;
        const nextTrimmed = next.replace(/^\s+/, "").replace(/\r$/, "");
        const oldLen = text.length;
        if (/\\$/.test(text) && !/\\\\$/.test(text)) {
          text = text.slice(0, -1) + nextTrimmed;
          k = oldLen - 1;
        } else {
          text = text.replace(/[ \t]+$/, "") + " " + nextTrimmed;
          k = oldLen;
        }
      }
      if (!closed) return { status: "error" };
      const tail = text.slice(k + 1);
      if (!/^[ \t]*(?:#.*)?$/.test(tail)) return { status: "error" };
      const comment = /^[ \t]*#/.test(tail) ? ` ${tail.trim()}` : "";
      const scalarText = text.slice(0, k + 1);
      const decoded = decodeYamlQuotedValue(quote, scalarText);
      // 只迁移值严格等于旧入口 dsh-gokifu-compact 的 name；其它模块名与已迁移项原样保留。
      if (decoded !== PKG_NAME) return { status: "none" };
      lines.splice(i, closeLine - i + 1, `${prefix}'${PKG_NAME}/engine'${comment}`);
      return { status: "changed" };
    }
    const { value, comment } = stripOuterComment(valueTail);
    const plain = value.trim();
    if (/^[\[{]/.test(plain)) return { status: "error" };
    if (/^[|>]/.test(plain)) {
      let end = i + 1;
      while (end < blockEnd) {
        const next = lines[end];
        if (next.trim() === "") { end += 1; continue; }
        if ((/^\s*/.exec(next) ?? [""])[0].length <= lead) break;
        end += 1;
      }
      let endTrim = end;
      while (endTrim > i + 1 && lines[endTrim - 1].trim() === "") endTrim -= 1;
      const contentLines = lines.slice(i + 1, endTrim).map((line) => line.replace(/^[ \t]+/, ""));
      const blockValue = contentLines.join(plain.startsWith(">") ? " " : "\n").trimEnd();
      if (blockValue !== PKG_NAME) return { status: "none" };
      lines.splice(i, end - i, `${prefix}'${PKG_NAME}/engine'${comment}`);
      return { status: "changed" };
    }
    if (plain === "") {
      // 只有值节点属性（&anchor/!tag）单独留在键行、值在下一缩进行时才可按属性行替换；
      // 裸 `name:` 后接更深缩进映射/序列无法确认标量值边界，返回错误让调用方保留实时文件。
      if (valueProps.trim() === "") return { status: "error" };
      let end = i + 1;
      while (end < blockEnd) {
        const next = lines[end];
        if (next.trim() === "") { end += 1; continue; }
        if ((/^\s*/.exec(next) ?? [""])[0].length <= lead) break;
        end += 1;
      }
      if (end === i + 1) return { status: "error" };
      while (end > i + 1 && lines[end - 1].trim() === "") end -= 1;
      lines.splice(i, end - i, `${prefix.trimEnd()} '${PKG_NAME}/engine'${comment}`);
      return { status: "changed" };
    }
    // 普通标量后若还有更深缩进行，无法确认值边界：让安装器保留实时文件。
    for (let j = i + 1; j < blockEnd; j += 1) {
      const next = lines[j];
      if (next.trim() === "" || /^\s*#/.test(next)) continue;
      if ((/^\s*/.exec(next) ?? [""])[0].length > lead) return { status: "error" };
      break;
    }
    if (plain !== PKG_NAME) return { status: "none" };
    lines[i] = `${prefix}'${PKG_NAME}/engine'${comment}`;
    return { status: "changed" };
  }
  return { status: "none" };
}

/**
 * 旧版预设迁移：处理文件中每个 `id: gokifu-compact` 成员的直接 `name:` 值。
 * 返回 { ok, text, changed }；任一块无法确认值边界时 ok=false（调用方保留实时文件）。
 */
export function rewriteEngineNamesDetailed(raw) {
  const lines = String(raw ?? "").replace(/\r\n/g, "\n").split("\n");
  const idRe = /^([ \t]*)(-[ \t]+)(?:id|'id'|"id")[ \t]*:[ \t]*(?:'gokifu-compact'|"gokifu-compact"|gokifu-compact)\s*(?:#.*)?$/;
  const scalarTracker = createBlockScalarTracker();
  const blockKinds = lines.map((line) => scalarTracker.skipLineKind(line));
  const inBlockScalar = blockKinds.map((kind) => kind.blockScalar === true);
  const found = findCompactionPluginMembers(lines);
  if (found.uncertain === true) return { ok: false, text: String(raw ?? ""), changed: false, error: "结构化 preset 成员定位不确定，拒绝重写" };
  const allowedStructuredIds = found.structured ? new Set(found.members.map((member) => member.idIndex)) : null;
  const blocks = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (inBlockScalar[i]) continue;
    const m = idRe.exec(lines[i]);
    if (m === null) continue;
    if (allowedStructuredIds !== null && !allowedStructuredIds.has(i)) continue;
    const idIndent = m[1].length;
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (inBlockScalar[j]) continue;
      const line = lines[j];
      if (line.trim() === "" || /^\s*#/.test(line)) continue;
      const lead = (/^\s*/.exec(line) ?? [""])[0].length;
      if (lead <= idIndent) { end = j; break; }
    }
    blocks.push({ start: i, end, idIndent });
    i = end - 1;
  }
  if (blocks.length === 0) return { ok: true, text: null, changed: false };
  let changed = false;
  // 从后往前改，避免前面的增删行改变尚未处理块的行号。
  for (let bi = blocks.length - 1; bi >= 0; bi -= 1) {
    const block = blocks[bi];
    const result = rewriteNameValueInBlock(lines, block.start, block.idIndent, block.end, (index) => inBlockScalar[index] === true && blockKinds[index]?.propertyLine !== true);
    if (result.status === "error") return { ok: false, text: null, changed: false };
    if (result.status === "changed") changed = true;
  }
  return { ok: true, text: changed ? lines.join("\n") : null, changed };
}

/** 向后兼容的单块入口：只返回改写后的文本（无需/无法迁移时 null）。 */
export function rewriteEngineName(raw) {
  const result = rewriteEngineNamesDetailed(raw);
  return result.ok && result.changed ? result.text : null;
}

/** 解析单行 YAML 标量（引号、转义、行尾注释；不把注释当值）。 */
export function parseScalar(raw) {
  const text = String(raw ?? "").replace(/^[ \t]+/, "");
  if (text === "" || text.startsWith("#")) return undefined;
  const quote = text[0];
  if (quote === "'" || quote === '"') {
    let value = "";
    let i = 1;
    let closed = false;
    for (; i < text.length; i += 1) {
      const ch = text[i];
      if (quote === "'" && ch === "'" && text[i + 1] === "'") {
        value += "'";
        i += 1;
        continue;
      }
      if (quote === '"' && ch === "\\" && i + 1 < text.length) {
        const esc = text[i + 1];
        const map = { "0": "\0", a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r", e: "\x1b", " ": " ", '"': '"', "\\": "\\", "/": "/", N: "\u0085", _: "\u00a0", L: "\u2028", P: "\u2029" };
        if (esc === "x" && /^[0-9a-fA-F]{2}$/.test(text.slice(i + 2, i + 4))) {
          value += String.fromCharCode(parseInt(text.slice(i + 2, i + 4), 16));
          i += 3;
          continue;
        }
        if (esc === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
          value += String.fromCharCode(parseInt(text.slice(i + 2, i + 6), 16));
          i += 5;
          continue;
        }
        if (esc === "U" && /^[0-9a-fA-F]{8}$/.test(text.slice(i + 2, i + 10))) {
          const cp = Number.parseInt(text.slice(i + 2, i + 10), 16);
          if (cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
            value += String.fromCodePoint(cp);
            i += 9;
            continue;
          }
          return undefined;
        }
        if (!Object.prototype.hasOwnProperty.call(map, esc)) return undefined;
        value += map[esc];
        i += 1;
        continue;
      }
      if (ch === quote) {
        closed = true;
        break;
      }
      value += ch;
    }
    if (!closed) return undefined;
    const tail = text.slice(i + 1);
    if (!/^[ \t]*(?:#.*)?$/.test(tail)) return undefined;
    return value;
  }
  const hash = text.search(/[ \t]#/);
  const plain = (hash >= 0 ? text.slice(0, hash) : text).trim();
  if (plain === "") return undefined;
  if (plain === "[]" || plain === "{}") return "";
  if (plain === "true") return true;
  if (plain === "false") return false;
  if (plain === "null" || plain === "~") return null;
  if (/^-?\d+(\.\d+)?$/.test(plain)) return Number(plain);
  return plain;
}

function formatScalar(value) {
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number") return String(value);
  if (value === null || value === undefined) return "''";
  if (typeof value === "object") throw new Error("配置值包含集合/嵌套类型，无法安全写回");
  const text = String(value);
  if (text.length === 0) return "''";
  // 含换行/控制/行分隔符的字符串若继续用单引号写回，会变成真实换行破坏 YAML 语义；
  // 改用 YAML 双引号转义，保证“只改阈值”的保存对未编辑字段严格往返。
  if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(text)) {
    let out = "";
    for (const ch of text) {
      const cp = ch.codePointAt(0);
      if (ch === '"') out += '\\"';
      else if (ch === "\\") out += "\\\\";
      else if (ch === "\n") out += "\\n";
      else if (ch === "\r") out += "\\r";
      else if (ch === "\t") out += "\\t";
      else if (ch === "\b") out += "\\b";
      else if (ch === "\f") out += "\\f";
      else if (ch === "\0") out += "\\0";
      else if (cp === 0x07) out += "\\a";
      else if (cp === 0x0b) out += "\\v";
      else if (cp === 0x1b) out += "\\e";
      else if (cp === 0x85) out += "\\N";
      else if (cp === 0x2028) out += "\\L";
      else if (cp === 0x2029) out += "\\P";
      else if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) out += `\\x${cp.toString(16).toUpperCase().padStart(2, "0")}`;
      else out += ch;
    }
    return `"${out}"`;
  }
  if (/^[A-Za-z0-9._/-]+$/.test(text)) return "'" + text + "'";
  return "'" + text.replace(/'/g, "''") + "'";
}

/** 每个键后面带的短注释（写回 preset 时保留可读性）。 */
export const KEY_COMMENTS = {
  auto: "自动压缩（between-step 压力触发）",
  thresholdRatio: "压力闸：min(窗口×该值, 窗口−输出预留−余量)",
  // ★ C254：模板里有 `firstFoldRatio` 却漏了这条注释 ⇒ UI 保存后那一行会**丢掉解释**。
  //   这里补齐，并加守卫测试：模板里每个键都必须有注释。
  firstFoldRatio: "首折阈值：只作用于本会话第一次 fold（0 = 关闭）",
  headroomTokens: "路由输出预留之外的额外余量",
  retainRatio: "逐字保留的近期尾部",
  growthFloorTokens: "增长闸：距上次 fold 增至该值才再次 fold",
  minFoldTokens: "被遮蔽内容少于该值不 fold",
  autoBackfill: "【已停用】引擎不读这个键（真正开关是 autoArchiveBackfill）",
  autoArchiveBackfill: "后台自动补折归档会话尾巴（默认关；打开会产生摘要模型费用）",
  summaryMode: "hybrid | rules（零模型调用）| llm",
  summarizationProvider: "留空 = 跟随当前路由",
  summarizationModel: "留空 = 跟随当前路由",
  maxTokens: "摘要输出上限",
  hotLedger: "每步注入失败清单",
  hotLedgerMaxTokens: "清单 token 上限",
  hotLedgerMarkers: "semantic | terse | off",
  hotLedgerReplace: "就地替换旧清单（surface 永远一条）",
  queryRecall: "按当前问题里的文件/符号从棋谱补已有证据（默认关，零模型调用）",
  transposition: "置换检测",
  tier2After: "checkpoint 超过该值合并最老的两段",
  closeoutFold: "归档时补一次收尾折叠（避免 kifu 留尾巴）",
  closeoutMinEvents: "收尾折叠的最小事件数",
  closeoutTimeoutMs: "收尾折叠硬超时（ms）",
  closeoutMaxFoldTokens: "分段收尾的单段输入上限（tokens）",
  foreignPresets: "留空 = 只接管官方四个预设；all 或 id 列表 = 连第三方插件的 preset 一起接管（首次启动尚未读取新覆盖，正常退出时才写入，之后再次启动才应用）",
  graphDir: "棋谱目录；留空 = <DSH_HOME>/chess-context",
  worldHashMaxFiles: "世界状态哈希最多 stat 多少文件",
};

/**
 * 用一份配置对象渲染我们那一块（含注释）。缩进由调用方给。
 * 与 engineBlock() 的区别：后者是固定模板（安装器用），这个按实际值渲染（UI 保存用）。
 */
export function renderEngineBlock(config, indent = "") {
  const lines = [
    "# ★ 压缩后端：棋谱式增量 fold（失败记忆 + 手割 + 置换检测）。",
    "#   替换掉原来的 @deepseek-ai/dsh-compaction-basic —— 两者会抢同一个 ctx.compaction。",
    "#   回滚：dsh-gokifu-compact revert   （恢复 .bak-before-gokifu-* 备份）",
    "- id: " + ENTRY_ID,
    "  name: '" + PKG_NAME + "/engine'",
    "  config:",
  ];
  const keyStyles = config?.[KEY_STYLES] ?? {};
  for (const [key, value] of Object.entries(config ?? {})) {
    const note = KEY_COMMENTS[key];
    const pad = " ".repeat(Math.max(1, 20 - key.length));
    let keyText = key === "" ? "''" : key;
    if (Object.prototype.hasOwnProperty.call(keyStyles, key)) keyText = keyStyles[key];
    else if (!/^[A-Za-z0-9_.-]+$/.test(key)) keyText = JSON.stringify(key);
    lines.push("    " + keyText + ": " + formatScalar(value) + (note ? pad + "# " + note : ""));
  }
  return lines.map((line) => indent + line).join("\n");
}
