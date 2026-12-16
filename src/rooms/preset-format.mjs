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
import { createBlockScalarTracker, isBlockScalarHeader } from "./yaml-block-scalar.mjs";

export const ENTRY_ID = "gokifu-compact";

/**
 * 找到 `- id: compaction-basic` 那一块并整块替换（按缩进判断块边界）。
 * @returns 新文本；找不到返回 null
 */
export function replaceCompactionBlock(text, blockLines) {
  const eol = /\r\n/.test(text) ? "\r\n" : "\n";
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const scalarTracker = createBlockScalarTracker();
  // 只排除块标量正文里的伪成员；块标量头本身仍参与缩进边界判断（浅缩进的 suffix: | 必须结束组）。
  const inBlockScalar = lines.map((line, i) => scalarTracker.skipLineKind(line).blockScalar && !isBlockScalarHeader(line.trimStart()));
  const startPattern = /^(\s*)- id: compaction-basic\s*$/;
  let start = -1;
  let foundIndent = "";
  for (let i = 0; i < lines.length; i += 1) {
    if (inBlockScalar[i]) continue;
    const m = startPattern.exec(lines[i]);
    if (m) {
      start = i;
      foundIndent = m[1];
      break;
    }
  }
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (inBlockScalar[i]) continue;
    const line = lines[i];
    if (line.trim().length === 0) continue;
    if (/^\s*#/.test(line)) continue;
    const lead = (/^\s*/.exec(line)[0] ?? "").length;
    if (lead === foundIndent.length && /^-\s/.test(line.trim())) {
      end = i;
      break;
    }
    if (lead < foundIndent.length) {
      end = i;
      break;
    }
  }
  const replacement = blockLines.map((line) => foundIndent + line);
  return [...lines.slice(0, start), ...replacement, ...lines.slice(end)].join(eol);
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
  // raw 只含块本体、不含块尾换行；原文到下一项起点之间的分隔换行必须保留，避免粘连下一条 `- id:`。
  const trailingEol = /(?:\r?\n)$/.exec(original)?.[0] ?? "";
  const separator = trailingEol !== "" && !/(?:\r?\n)$/.test(rewritten) ? trailingEol : "";
  return source.slice(0, start) + rewritten + separator + source.slice(end);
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
    `    foreignPresets: ''        # 留空 = 只接管官方四个预设；\'all\' 或 id 列表（preset-ops-ptc,preset-hub）= 连别的插件的 preset 一起接管（写机器级 patch，重启生效）`,
  ];
}

/**
 * 解析 preset 文本里我们那一块（`- id: gokifu-compact`）。
 * raw 覆盖「紧贴 id 行的注释 + 整块」，这样替换时注释不会重复。
 */
export function parseEngineBlock(text) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  // 块标量正文（persona suffix 里的示例）不参与 id / config 匹配；头行保留给 config 检查
  // 以便 `config: |` 仍按不支持的写法报错。
  const tracker = createBlockScalarTracker();
  const rawSkip = lines.map((line) => tracker.skipLine(line));
  const skip = rawSkip.map((skipped, i) => {
    if (!skipped) return false;
    const lead = (/^[ \t]*/.exec(lines[i]) ?? [""])[0].length;
    return !isBlockScalarHeader(lines[i].slice(lead));
  });
  const idRe = /^(\s*)-\s*id\s*:\s*(?:'gokifu-compact'|"gokifu-compact"|gokifu-compact)\s*(?:#.*)?$/;
  let start = -1;
  let indent = "";
  for (let i = 0; i < lines.length; i += 1) {
    if (skip[i]) continue;
    const m = idRe.exec(lines[i]);
    if (m) {
      start = i;
      indent = m[1];
      break;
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
  let configIndent = -1;
  let fieldIndent = -1;
  let directFieldIndent = -1;
  let configError = null;
  for (let i = start + 1; i < end; i += 1) {
    if (skip[i]) continue;
    const line = lines[i];
    if (line.trim().length === 0) continue;
    const lead = /^(\s*)/.exec(line)[1].length;
    const content = line.slice(lead);
    if (content.startsWith("#")) continue;
    if (configIndent < 0) {
      // 只把引擎条目自己的直接字段当成引擎 config；metadata.config 等嵌套键必须跳过。
      if (lead > indent.length && directFieldIndent < 0) directFieldIndent = lead;
      if (directFieldIndent >= 0 && lead !== directFieldIndent) continue;
      const m = /^config\s*:(.*)$/.exec(content);
      if (m === null) continue;
      const rest = m[1].trim();
      if (rest !== "" && !rest.startsWith("#")) {
        // 内联 flow mapping 无法在不重写其它字段的情况下安全保留，拒绝暂存。
        configError = "config 不是块映射（内联写法无法安全保留其它字段）";
        break;
      }
      configIndent = lead;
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
    const m = /^([A-Za-z_][A-Za-z0-9_]*):[ \t]*(.*)$/.exec(content);
    if (m === null) {
      configError = `无法解析 config 行：${content.slice(0, 60)}`;
      break;
    }
    const rawValue = m[2].trim();
    if (rawValue === "" || rawValue.startsWith("#") || isBlockScalarHeader(rawValue) || /^[!&]/.test(rawValue)) {
      configError = `config 字段 ${m[1]} 是嵌套/块标量或节点属性，无法安全保留`;
      break;
    }
    // 只有 foreignPresets 保留历史空集合兼容规则（`[]`/`{}` → 空串）；其它字段的 YAML
    // 集合值若强行转成字符串会改掉类型（如 modelPolicies: [] 被写成 ''），暂存前明确拒绝。
    if (/^[\[{]/.test(rawValue) && m[1] !== "foreignPresets") {
      configError = `config 字段 ${m[1]} 是 YAML 集合/嵌套结构（${rawValue.slice(0, 24)}），无法安全保留类型`;
      break;
    }
    let value;
    const quotedValue = rawValue.startsWith("'") || rawValue.startsWith('"');
    if (m[1] === "foreignPresets" && !quotedValue && rawValue.startsWith("[")) {
      const close = rawValue.indexOf("]");
      if (close < 0 || rawValue.slice(close + 1).replace(/#.*$/, "").trim() !== "") {
        configError = "无法解析 config 字段 foreignPresets 的 YAML 列表";
        break;
      }
      const inner = rawValue.slice(1, close).trim();
      if (inner === "") value = "";
      else {
        const items = inner.split(",").map((item) => {
          let t = item.trim();
          if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) t = t.slice(1, -1).trim();
          return t;
        });
        if (items.some((item) => item === "" || /[\[\]{}]/.test(item))) {
          configError = "无法解析 config 字段 foreignPresets 的 YAML 列表";
          break;
        }
        value = items.join(",");
      }
    } else {
      value = parseScalar(m[2]);
    }
    if (value === undefined) {
      configError = `无法解析 config 字段 ${m[1]}`;
      break;
    }
    config[m[1]] = value;
  }
  return configError === null
    ? { indent, raw, rawStartLine, rawEndLine, config, commentLines: [] }
    : { indent, raw, rawStartLine, rawEndLine, config, commentLines: [], configError };
}

/** 旧版预设迁移：只把引擎块的直接 `name:` 行改为新入口，保留配置与注释原样。 */
export function rewriteEngineName(raw) {
  const lines = String(raw ?? "").replace(/\r\n/g, "\n").split("\n");
  const idRe = /^(\s*)-\s*id\s*:\s*(?:'gokifu-compact'|"gokifu-compact"|gokifu-compact)\s*(?:#.*)?$/;
  let start = -1;
  let idIndent = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const m = idRe.exec(lines[i]);
    if (m) { start = i; idIndent = m[1].length; break; }
  }
  if (start < 0) return null;
  const directIndent = idIndent + 2;
  let fieldIndent = null;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === "" || /^\s*#/.test(line)) continue;
    const lead = (/^\s*/.exec(line) ?? [""])[0].length;
    if (lead <= idIndent && /^-\s+/.test(line.trim())) break;
    if (lead <= idIndent) break;
    if (fieldIndent === null) fieldIndent = lead;
    if (lead !== fieldIndent) continue;
    const content = line.slice(lead);
    const colon = content.indexOf(":");
    if (colon <= 0) continue;
    const key = content.slice(0, colon).trim().replace(/^['"]|['"]$/g, "");
    if (key !== "name") continue;
    const rest = content.slice(colon + 1);
    // 保留行尾注释（引号外的空白 + #）。
    let comment = "";
    let quote = null;
    for (let k = 0; k < rest.length; k += 1) {
      const ch = rest[k];
      if (quote !== null) {
        if (quote === "'" && ch === "'" && rest[k + 1] === "'") k += 1;
        else if (quote === '"' && ch === "\\") k += 1;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"') { quote = ch; continue; }
      if (ch === "#" && k > 0 && /[ \t]/.test(rest[k - 1])) { comment = ` ${rest.slice(k).trim()}`; break; }
    }
    const indent = " ".repeat(lead);
    const replacement = `${indent}name: '${PKG_NAME}/engine'${comment}`;
    const bareRest = rest.replace(/\s+#.*$/, "").trim();
    const isBlock = isBlockScalarHeader(rest) || /^(?:[!&]\S*\s*)+$/.test(bareRest);
    if (isBlock && isBlockScalarHeader(rest)) {
      // 块标量/多行节点：连正文一起替换，不能把旧正文留在新单行 name 下面。
      let end = i + 1;
      while (end < lines.length) {
        const next = lines[end];
        if (next.trim() === "") { end += 1; continue; }
        if ((/^\s*/.exec(next) ?? [""])[0].length <= lead) break;
        end += 1;
      }
      while (end > i + 1 && lines[end - 1].trim() === "") end -= 1;
      lines.splice(i, end - i, replacement);
    } else if (/^(?:[!&]\S*\s*)+$/.test(bareRest) || /^[|>]/.test(bareRest)) {
      // 属性行/普通块标量头后面可能另起一行写正文，同样整段替换。
      let end = i + 1;
      while (end < lines.length) {
        const next = lines[end];
        if (next.trim() === "") { end += 1; continue; }
        if ((/^\s*/.exec(next) ?? [""])[0].length <= lead) break;
        end += 1;
      }
      while (end > i + 1 && lines[end - 1].trim() === "") end -= 1;
      lines.splice(i, end - i, replacement);
    } else {
      lines[i] = replacement;
    }
    return lines.join("\n");
  }
  return null;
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
        value += Object.prototype.hasOwnProperty.call(map, esc) ? map[esc] : esc;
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
  if (/[\x00-\x1f\x7f\u0085\u2028\u2029]/.test(text)) {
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
      else if (cp < 0x20 || cp === 0x7f) out += `\\x${cp.toString(16).toUpperCase().padStart(2, "0")}`;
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
  foreignPresets: "留空 = 只接管官方四个预设；all 或 id 列表 = 连第三方插件的 preset 一起接管（重启生效）",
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
  for (const [key, value] of Object.entries(config ?? {})) {
    const note = KEY_COMMENTS[key];
    const pad = " ".repeat(Math.max(1, 20 - key.length));
    lines.push("    " + key + ": " + formatScalar(value) + (note ? pad + "# " + note : ""));
  }
  return lines.map((line) => indent + line).join("\n");
}
