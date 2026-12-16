/**
 * foreign-presets.mjs —— 可选：把**第三方** agent preset 的压缩后端也换成棋谱（1.21.0）
 *
 * ── 为什么需要它 ────────────────────────────────────────────────────────────────────────
 * 随包的 `cordis.patch.yml` 只覆盖四个**官方** preset（standard / PTC / 极简 / 创造），
 * 因为第三方 preset 是别人的东西：强行覆盖属于越权，且对方升级后必然漂移。
 *
 * 但「不覆盖」不等于「没问题」。真机事故（2026-12-15）：`dsh-ops` 自带的 `ops-ptc` 在
 * `presets/ops-ptc.patch.yml:85-86` 里声明了 `@deepseek-ai/dsh-compaction-basic`，
 * 用户在那个模式下跑到 131 轮 / 3103 步 / 27 万 token，原生压缩没兜住 ⇒ 撞
 * `CONTEXT_WINDOW_EXCEEDED`。而 doctor 的 C94 只扫包根的 `cordis.patch.yml`，连这条都没点名。
 *
 * 所以这里给一个**显式开关**：默认不碰，用户自己要求才接管。
 *
 * ── 为什么写到机器级层，而不是随包 patch ────────────────────────────────────────────────
 * bundle patch 按 `package.json` 的 `dsh.profile.bundles` **数组顺序**应用，后面的赢。
 * 本插件在 `dsh-ops` 之前，所以把 `preset-ops-ptc` 的覆盖写进我们自己的包里，会被
 * `dsh-ops` 后应用的 `insert` 盖掉 —— 看起来写了，实际不生效。
 * `$DSH_HOME/cordis.patch.yml`（机器级层）是宿主**最后**应用的一层，是唯一稳定的落点。
 *
 * ── 为什么全文照抄、只换两行 ───────────────────────────────────────────────────────────
 * 同 `user-patch.mjs`：第三方 preset 里同样有 `!!js process.platform === 'win32'` 这类表达式，
 * 一旦 YAML round-trip 就会退化成普通值，工具集跟着变。所以全程按行文本处理，
 * 只把 `- id: compaction-basic` 与其紧邻的 `name:` 换成棋谱引擎，其它行一个字节不动。
 *
 * 代价：第三方升级后 preset 结构可能变。重跑一次 `--write`（或重启插件）即可重新对齐；
 * 对齐失败时**整条跳过**而不是写半条 —— 半条 YAML 会让整份 home 层 patch 失效。
 *
 * 纯函数 + 一个扫描函数，便于单测（不写盘；写盘走 `user-patch.mjs` 的原子写法）。
 */

import nodeFs from "node:fs";
import nodePath from "node:path";

import { createBlockScalarTracker, isBlockScalarHeader, blockScalarHeaderIndent, findCompactionPluginMembers, isBlockScalarPropertyLine } from "./yaml-block-scalar.mjs";
export { createBlockScalarTracker, isBlockScalarHeader, blockScalarHeaderIndent };

/** 我们自己，永不扫描（否则会把自己的四个 preset 当成「第三方」）。 */
const SELF_PACKAGE = "dsh-gokifu-compact";

/** 随包已覆盖的四个官方 preset（顶层行 id）。 */
export const OFFICIAL_PRESET_IDS = Object.freeze([
  "preset-standard",
  "preset-ptc",
  "preset-minimal",
  "preset-cordis",
]);

const LF = String.fromCharCode(10);

/** 按行切（顺带吃掉 CR，Windows 上生成的文件可能是 CRLF）。 */
export function splitLines(text) {
  const CR = String.fromCharCode(13);
  return String(text ?? "")
    .split(LF)
    .map((line) => (line.endsWith(CR) ? line.slice(0, -1) : line));
}

function trimStartLength(line) {
  let i = 0;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  return i;
}

/**
 * 从一个 patch 文本里抽出所有 `- id: preset-*` 块。
 *
 * 两种形态都要认：
 *   · 顶层：`- id: preset-standard`（0 缩进，本插件与用户层用这种）；
 *   · `insert` 内嵌：`    - id: preset-ops-ptc`（4 缩进，`dsh-ops` 用自己的 bundle patch 插新 preset 时用这种）。
 *
 * 块边界：从该行起，到**下一个缩进 ≤ 本行缩进、且以 `- ` 开头**的行之前。
 * 空行不结束块（YAML 里块内可以有空行）。
 *
 * @returns {Array<{id:string, indent:number, text:string, lines:string[]}>}
 */
/** 解析一行上的 YAML 字符串标量（允许单/双引号、行尾注释），返回 null 表示引号未闭合等非法形状。 */
function parseYamlScalarRest(rawRest) {
  const raw = String(rawRest ?? "").replace(/^[ \t]+/, "");
  if (raw === "" || raw.startsWith("#")) return "";
  const quote = raw[0];
  if (quote === '"' || quote === "'") {
    let value = "";
    let i = 1;
    for (; i < raw.length; i += 1) {
      const ch = raw[i];
      if (quote === "'" && ch === "'" && raw[i + 1] === "'") {
        value += "'";
        i += 1;
        continue;
      }
      if (quote === '"' && ch === "\\" && i + 1 < raw.length) {
        value += raw[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) break;
      value += ch;
    }
    if (i >= raw.length) return null;
    if (!/^[ \t]*(?:#.*)?$/.test(raw.slice(i + 1))) return null;
    return value;
  }
  const hash = raw.search(/[ \t]#/);
  return (hash >= 0 ? raw.slice(0, hash) : raw).trim();
}

/** 若该行是 `- id: preset-*` 条目行，按 YAML 标量语义返回 id（忽略引号与行尾注释）。 */
function parsePresetEntryLine(line) {
  const m = /^(\s{0,4})-\s+(?:id|'id'|"id")\s*:(.*)$/.exec(String(line ?? ""));
  if (m === null) return null;
  const rawId = parseYamlScalarRest(m[2]);
  if (rawId === null || !/^preset-[A-Za-z0-9._-]+$/.test(rawId)) return null;
  return { indent: m[1].length, id: rawId };
}

export function extractPresetBlocks(text) {
  const lines = splitLines(text);
  const out = [];
  // 先在**完整文件**上跑块标量跟踪器：`config: |` 里的四空格 preset 示例绝不能当真实条目。
  // comment/blank/scalar 正文都标记为 skip；它们既不触发新条目，也不结束当前块。
  const tracker = createBlockScalarTracker();
  const skip = lines.map((line) => tracker.skipLine(line));
  // 只接受真正属于补丁条目的 preset：顶层序列条目（列 0）或顶层 `insert` 序列的直接子项。
  // 普通插件 config 列表里缩进 4 格的 `- id: preset-example` 不是补丁预设，不能提升到机器层。
  const isAllowedEntry = (index, indent) => {
    if (indent === 0) return true;
    for (let j = index - 1; j >= 0; j -= 1) {
      if (skip[j]) continue;
      const raw = lines[j];
      if (raw.trim() === "" || raw.trim().startsWith("#")) continue;
      const lead = trimStartLength(raw);
      if (lead >= indent) continue;
      if (lead !== 0) return false;
      const content = raw.slice(lead).trim();
      return /^(?:-\s+)?(?:insert|['"]insert['"])\s*:\s*(?:#.*)?$/.test(content);
    }
    return false;
  };
  for (let i = 0; i < lines.length; i += 1) {
    if (skip[i]) continue;
    const parsed = parsePresetEntryLine(lines[i]);
    if (parsed === null) continue;
    if (!isAllowedEntry(i, parsed.indent)) continue;
    const indent = parsed.indent;
    let j = i + 1;
    for (; j < lines.length; j += 1) {
      if (skip[j]) continue;
      const lead = trimStartLength(lines[j]);
      if (lead <= indent) break;
    }
    const blockLines = lines.slice(i, j);
    // inserted=true 表示这是 `insert:` 的子项（重新插入）；顶层行是覆盖/更新。
    let parentInsert = false;
    if (indent > 0) {
      for (let k = i - 1; k >= 0; k -= 1) {
        if (skip[k]) continue;
        const raw = lines[k];
        if (raw.trim() === "" || raw.trim().startsWith("#")) continue;
        if (trimStartLength(raw) >= indent) continue;
        parentInsert = trimStartLength(raw) === 0 && /^(?:-\s+)?(?:insert|['"]insert['"])\s*:\s*(?:#.*)?$/.test(raw.trim());
        break;
      }
    }
    out.push({ id: parsed.id, indent, inserted: parentInsert, lines: blockLines, text: blockLines.join(LF) });
    i = j - 1;
  }
  return out;
}

const NATIVE_COMPACTION_ID_RE = /^\s*-\s+(?:id|'id'|"id")\s*:\s*(?:'compaction-basic'|"compaction-basic"|compaction-basic)\s*(?:#.*)?$/;
const NATIVE_COMPACTION_NAME_RE = /^\s*(?:name|'name'|"name")\s*:\s*(?:'@deepseek-ai\/dsh-compaction-basic'|"@deepseek-ai\/dsh-compaction-basic"|@deepseek-ai\/dsh-compaction-basic)\s*(?:#.*)?$/;
const ENGINE_COMPACTION_ID_RE = /^\s*-\s+(?:id|'id'|"id")\s*:\s*(?:'gokifu-compact'|"gokifu-compact"|gokifu-compact)\s*(?:#.*)?$/;
const ENGINE_COMPACTION_NAME_RE = /^\s*(?:name|'name'|"name")\s*:\s*(?:'dsh-gokifu-compact\/engine'|"dsh-gokifu-compact\/engine"|dsh-gokifu-compact\/engine)\s*(?:#.*)?$/;

/** 去重：两个带值字段的旧片段模式仍用原扫描（单测直接传成员片段）；结构化 preset 只认 plugins。 */
function pluginMemberIndexes(lines) {
  const found = findCompactionPluginMembers(lines);
  if (found.structured) return { structured: true, members: found.members };
  return { structured: false, members: null };
}

/** 块里有没有声明原生压缩后端（跳过注释、块标量与 metadata.examples 等嵌套示例）。 */
export function hasNativeCompaction(blockText) {
  const lines = splitLines(blockText);
  const scan = pluginMemberIndexes(lines);
  if (scan.structured) {
    return scan.members.some((m) => NATIVE_COMPACTION_ID_RE.test(lines[m.idIndex] ?? ""));
  }
  const scalars = createBlockScalarTracker();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (scalars.skipLine(line)) continue;
    if (NATIVE_COMPACTION_ID_RE.test(line)) return true;
  }
  return false;
}

/** 块里是否已经是棋谱引擎（只认真实 config.plugins 成员的 `name:` 行，示例不算）。 */
export function hasEngineCompaction(blockText) {
  const lines = splitLines(blockText);
  const scan = pluginMemberIndexes(lines);
  if (scan.structured) {
    return scan.members.some(
      (m) =>
        m.nameIndex !== null &&
        ENGINE_COMPACTION_ID_RE.test(lines[m.idIndex] ?? "") &&
        ENGINE_COMPACTION_NAME_RE.test(lines[m.nameIndex] ?? ""),
    );
  }
  const scalars = createBlockScalarTracker();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (scalars.skipLine(line)) continue;
    const lead = trimStartLength(line);
    const content = line.slice(lead);
    const idMatch = /^(?:-\s+)?id:\s*(?:'gokifu-compact'|"gokifu-compact"|gokifu-compact)\s*(?:#.*)?$/.exec(content);
    if (idMatch === null) continue;
    const isListItem = content.startsWith("-");
    const nameIndent = isListItem ? lead + 2 : lead;
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j];
      if (next.trim() === "") continue;
      const nextLead = trimStartLength(next);
      const nextContent = next.slice(nextLead);
      if (nextContent.startsWith("#")) continue;
      if (nextLead < nameIndent) break;
      if (nextLead > nameIndent) continue;
      if (/^(?:-\s+)?name:\s*['"]?dsh-gokifu-compact\/engine['"]?\s*(?:#.*)?$/.test(nextContent)) return true;
      break;
    }
  }
  return false;
}

/**
 * 在块里把 `compaction-basic` 换成棋谱引擎；结构化 preset 按成员内字段位置替换（不要求两行相邻），
 * 任一原生成员无法安全替换时整条拒绝并报告该成员。非结构化片段仍只替换相邻两行。
 */
export function swapCompactionWithReport(blockText) {
  const lines = splitLines(blockText);
  const scan = pluginMemberIndexes(lines);
  const unreplaced = [];
  let swapped = false;
  const trySwapPair = (i, j, requireAdjacent) => {
    if (requireAdjacent && j !== i + 1) return false;
    const idLine = /^(\s*-\s+)(?:id|'id'|"id")\s*:\s*(?:'compaction-basic'|"compaction-basic"|compaction-basic)(\s*(?:#.*)?)\s*$/.exec(lines[i]);
    const nameLine = /^(\s*)(?:name|'name'|"name")\s*:\s*(?:'@deepseek-ai\/dsh-compaction-basic'|"@deepseek-ai\/dsh-compaction-basic"|@deepseek-ai\/dsh-compaction-basic)(\s*(?:#.*)?)\s*$/.exec(lines[j]);
    if (idLine === null || nameLine === null) return false;
    if (nameLine[1].length !== idLine[1].length) return false;
    const idComment = idLine[2].trim() === "" ? "" : ` ${idLine[2].trim()}`;
    const nameComment = nameLine[2].trim() === "" ? "" : ` ${nameLine[2].trim()}`;
    lines[i] = `${idLine[1]}id: gokifu-compact${idComment}`;
    lines[j] = `${nameLine[1]}name: 'dsh-gokifu-compact/engine'${nameComment}`;
    return true;
  };
  if (scan.structured) {
    for (const member of scan.members) {
      if (!NATIVE_COMPACTION_ID_RE.test(lines[member.idIndex] ?? "")) continue;
      const ok = member.nameIndex !== null && trySwapPair(member.idIndex, member.nameIndex, false);
      if (!ok) { unreplaced.push((lines[member.idIndex] ?? "").trim()); continue; }
      swapped = true;
    }
    if (unreplaced.length > 0) return { text: null, unreplaced };
    return { text: swapped ? lines.join(LF) : null, unreplaced: [] };
  }
  const scalars = createBlockScalarTracker();
  for (let i = 0; i < lines.length - 1; i += 1) {
    if (scalars.skipLine(lines[i]) || scalars.skipLine(lines[i + 1])) continue;
    if (trySwapPair(i, i + 1, true)) swapped = true;
  }
  return { text: swapped ? lines.join(LF) : null, unreplaced: [] };
}

export function swapCompaction(blockText) {
  return swapCompactionWithReport(blockText).text;
}

/**
 * 行内容若是 YAML 块标量头，返回**映射键相对行首缩进**的列偏移（用于判断标量正文边界）。
 * 支持：
 *   · 普通映射键 `suffix: |2-`（返回 0）
 *   · 序列项里的紧凑映射 `- suffix: |`（返回 2；正文必须比映射键缩进更深）
 *   · 序列项裸标量 `- |`（返回 0）
 * 支持 `|2-` / `|-2` 两种指示符顺序与行尾注释。不是块标量头返回 null。
 */
/** 去掉每行开头的 n 个空格（`insert` 里的块要提升为顶层行才能写进 home 层）。 */
export function dedentLines(blockText, n) {
  if (n <= 0) return blockText;
  return splitLines(blockText)
    .map((line) => (line.trim() === "" ? "" : line.slice(Math.min(n, trimStartLength(line)))))
    .join(LF);
}

/**
 * 把一个源块变成可以直接写进 home 层的**顶层** preset 行。
 * @returns {{id:string, text:string} | null} 没有原生压缩后端（无需接管）时返回 null
 */
/** 去掉一行里的 YAML 行尾注释（引号内的 # 与转义字符不算注释）。 */
function stripYamlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === "\\") i += 1;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && line[i + 1] === "'") i += 1;
      else if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

/**
 * 块内是否引用了块外定义的 YAML 别名（`*anchor`）。独立复制单块到机器级 patch 时，
 * 外部 `&anchor` 不会一起迁移；Psych 会以 AnchorNotDefined 拒绝整份文件。
 */
export function hasExternalAnchorReference(blockText) {
  const lines = splitLines(blockText);
  const tracker = createBlockScalarTracker();
  const anchors = new Set();
  const scanTokens = (clean, allowAlias) => {
    let quote = null;
    for (let i = 0; i < clean.length; i += 1) {
      const ch = clean[i];
      if (quote === '"') {
        if (ch === "\\") i += 1;
        else if (ch === '"') quote = null;
        continue;
      }
      if (quote === "'") {
        if (ch === "'" && clean[i + 1] === "'") i += 1;
        else if (ch === "'") quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch !== "&" && ch !== "*") continue;
      const before = i === 0 ? "" : clean[i - 1];
      if (before !== "" && !/[\s\[{,:;-]/.test(before)) continue;
      const m = /^[^\s\[\]{},]+/.exec(clean.slice(i + 1));
      if (m === null) continue;
      if (ch === "&") {
        anchors.add(m[0]);
      } else if (allowAlias && !anchors.has(m[0])) {
        // 别名必须引用本块中**此前已经出现**的锚点；块外先前条目的锚点不会被复制。
        return true;
      }
      i += m[0].length;
    }
    return false;
  };
  for (const line of lines) {
    if (tracker.skipLine(line)) {
      // 块标量正文不扫；但 `suffix: &prompt |` 这类头行上的节点属性定义仍是本块本地锚点。
      if (isBlockScalarPropertyLine(line) && scanTokens(stripYamlComment(line), false)) return true;
      continue;
    }
    if (scanTokens(stripYamlComment(line), true)) return true;
  }
  return false;
}

/** 解析映射行开头的直接键（支持裸键、单引号成对转义、双引号转义）。 */
function directMappingEntry(content) {
  const m = /^(?:([A-Za-z0-9_.-]+)|'((?:[^']|'')*)'|"((?:[^"\\]|\\.)*)")\s*:/.exec(content);
  if (m === null) return null;
  let key;
  if (m[1] !== undefined) key = m[1];
  else if (m[2] !== undefined) key = m[2].replace(/''/g, "'");
  else key = m[3].replace(/\\(["\\])/g, "$1");
  return { key, rest: content.slice(m[0].length) };
}

/** 块内直接字段（相对 id 行的映射缩进）是否存在 config:；嵌套内容与块标量正文不算。 */
export function hasDirectConfigField(blockText, idIndent = 0) {
  const lines = splitLines(blockText);
  const scalars = createBlockScalarTracker();
  const skip = lines.map((line) => scalars.skipLine(line));
  const contentLines = lines.slice(1);
  const fieldIndent = idIndent + 2;
  for (let i = 0; i < contentLines.length; i += 1) {
    const raw = contentLines[i];
    if (raw.trim() === "" || raw.trim().startsWith("#")) continue;
    const lead = trimStartLength(raw);
    const content = raw.slice(lead);
    if (skip[i + 1] && !isBlockScalarHeader(content)) continue;
    if (lead === fieldIndent && directMappingEntry(content)?.key === "config") return true;
  }
  return false;
}

function directDisabledValue(blockText, idIndent = 0) {
  const lines = splitLines(blockText);
  const scalars = createBlockScalarTracker();
  const skip = lines.map((line) => scalars.skipLine(line));
  const contentLines = lines.slice(1);
  const fieldIndent = idIndent + 2;
  let disabled = null;
  for (let i = 0; i < contentLines.length; i += 1) {
    const raw = contentLines[i];
    if (raw.trim() === "" || raw.trim().startsWith("#")) continue;
    const lead = trimStartLength(raw);
    const content = raw.slice(lead);
    if (skip[i + 1] && !isBlockScalarHeader(content)) continue;
    if (lead !== fieldIndent) continue;
    const entry = directMappingEntry(content);
    if (entry === null || entry.key !== "disabled") continue;
    let value = stripYamlComment(entry.rest).trim().toLowerCase();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1).trim().toLowerCase();
    if (value === "true") disabled = true;
    else if (value === "false") disabled = false;
  }
  return disabled;
}

function hasDirectDisabledTrue(blockText, idIndent = 0) {
  return directDisabledValue(blockText, idIndent) === true;
}

/** 把后续同 ID 部分更新里的直接字段合并进原生块；只动源块自己的直接字段层。 */
function directFieldNodes(lines, fieldIndent) {
  const scalars = createBlockScalarTracker();
  const nodes = new Map();
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (raw.trim() === "" || raw.trim().startsWith("#")) continue;
    const lead = trimStartLength(raw);
    if (lead !== fieldIndent) continue;
    const content = raw.slice(lead);
    const skipped = scalars.skipLine(raw);
    if (skipped && !isBlockScalarHeader(content)) continue;
    const entry = directMappingEntry(content);
    if (entry === null || entry.key === "id") continue;
    let end = i + 1;
    // 块标量/后续缩进行都属于这个直接字段节点；只替换完整节点，绝不截断正文。
    if (isBlockScalarHeader(content)) {
      while (end < lines.length) {
        const next = lines[end];
        if (next.trim() === "") { end += 1; continue; }
        if (trimStartLength(next) <= fieldIndent) break;
        end += 1;
      }
      // 尾部空行留给下一个字段，避免吞掉格式空行。
      while (end > i + 1 && lines[end - 1].trim() === "") end -= 1;
    } else if (/^\s*[\[{|>&!*]/.test(entry.rest) && directMappingEntry(content.split(/:/)[0] + ":") !== null) {
      // 多行 flow 集合/后续属性：缩进更深的续行并入当前字段。
      while (end < lines.length) {
        const next = lines[end];
        if (next.trim() === "") { end += 1; continue; }
        if (trimStartLength(next) <= fieldIndent) break;
        end += 1;
      }
      while (end > i + 1 && lines[end - 1].trim() === "") end -= 1;
    }
    nodes.set(entry.key, { start: i, end });
  }
  return nodes;
}

function mergePartialDirectFields(blockText, idIndent, updates) {
  let lines = splitLines(blockText);
  const fieldIndent = idIndent + 2;
  for (const update of updates) {
    const ulines = splitLines(update.text);
    const unodes = directFieldNodes(ulines, update.indent + 2);
    for (const [key, span] of unodes) {
      const adjusted = [];
      for (let k = span.start; k < span.end; k += 1) {
        const raw = ulines[k];
        adjusted.push(raw === "" ? "" : " ".repeat(idIndent) + raw.slice(update.indent));
      }
      const nodes = directFieldNodes(lines, fieldIndent);
      const target = nodes.get(key);
      if (target !== undefined) lines.splice(target.start, target.end - target.start, ...adjusted);
      else lines.push(...adjusted);
    }
  }
  return lines.join(LF);
}

export function buildOverrideRow(block) {
  if (block === undefined || block === null) return null;
  if (!hasNativeCompaction(block.text) || hasEngineCompaction(block.text)) return null;
  if (hasExternalAnchorReference(block.text)) return null;
  const dedented = dedentLines(block.text, block.indent);
  const swapped = swapCompaction(dedented);
  if (swapped === null) return null;
  return { id: block.id, text: swapped };
}

/**
 * 一个 bundle 包声明的全部 patch 文件：严格按 `package.json` 的 `dsh.bundle.patch`
 * （string 或 string[]，与宿主 `bundlePatchPaths` 同规则）解析顺序，不再自行猜测
 * `cordis.patch.yml` 或 `presets/*.yml`。已核对 DSH 0.2.2-rc.5 与 0.3.0-rc.3 实现一致。
 * @param {string} pkgDir
 * @returns {string[]} 声明顺序的绝对路径（失败项跳过并由 onError 上报）
 */
export function listBundlePatchFiles(pkgDir, onError = null) {
  const files = [];
  const dir = String(pkgDir ?? "");
  if (dir === "") return files;
  const note = (message) => {
    if (typeof onError === "function") onError(message);
  };
  const manifestPath = nodePath.join(dir, "package.json");
  let manifest;
  try {
    manifest = JSON.parse(nodeFs.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    note(`无法读取 ${manifestPath}：${String(error?.message ?? error)}`);
    return files;
  }
  const bundle = manifest?.dsh?.bundle;
  // DSH 0.3 把未声明 dsh.bundle.patch 的 bundle 当作“没有补丁”（空列表），不是读取失败。
  if (bundle === undefined || bundle === null) return files;
  if (typeof bundle !== "object") {
    note(`${manifestPath} 的 dsh.bundle 必须是对象`);
    return files;
  }
  if (bundle.patch === undefined) return files;
  const declared = typeof bundle.patch === "string" ? [bundle.patch] : bundle.patch;
  if (!Array.isArray(declared) || !declared.every((file) => typeof file === "string")) {
    note(`${manifestPath} 的 dsh.bundle.patch 必须是文件路径或路径数组`);
    return files;
  }
  for (const rel of declared) {
    const patch = nodePath.join(dir, rel);
    try {
      if (!nodeFs.statSync(patch).isFile()) {
        note(`${patch} 不是文件`);
        continue;
      }
      files.push(patch);
    } catch (error) {
      note(`无法访问 ${patch}：${String(error?.message ?? error)}`);
    }
  }
  return files;
}
/**
 * 扫描一个 profile 里所有第三方 preset 源。
 *
 * 扫两处（真机两种都存在）：
 *   · `node_modules/<pkg>/cordis.patch.yml`   —— 顶层 `- insert:` 里插 preset（`dsh-ops` 之外的多数写法）
 *   · `node_modules/<pkg>/presets/*.patch.yml` —— 单独文件放 preset（`dsh-ops` 用这种）
 *
 * @param {string} profileDir
 * @param {{skipPackages?:string[]}} [options]
 * @returns {Array<{pkg:string, file:string, id:string, indent:number, text:string}>}
 */
export function scanForeignPresetSourcesDetailed(profileDir, options = {}) {
  const skip = new Set([SELF_PACKAGE, ...(options.skipPackages ?? [])]);
  const official = new Set(OFFICIAL_PRESET_IDS);
  // 未提供 activeBundles 才全盘扫描；显式空数组表示没有任何活动 bundle，不能退化成全扫。
  const activeBundles = Array.isArray(options.activeBundles) ? new Set(options.activeBundles) : null;
  const nm = nodePath.join(String(profileDir ?? ""), "node_modules");
  const out = [];
  const blocksSeen = [];
  const errors = [];
  let scannedFiles = 0;
  // 显式空活动清单就是“没有任何活动 bundle”：node_modules 缺失也应完整返回空来源，
  // 让已移除 bundle 的旧覆盖能被清除；非空清单里缺失 bundle 仍在下面逐项报错。
  if (activeBundles !== null && activeBundles.size === 0) return { sources: out, complete: true, errors };
  const noteError = (message) => {
    errors.push(String(message));
  };
  /** 处理一个包目录（`pkgName` 是展示用的全名，scoped 包要带 `@scope/` 前缀）。 */
  const scanPackage = (name, pkgDir) => {
    for (const file of listBundlePatchFiles(pkgDir, noteError)) {
      let text;
      try {
        text = nodeFs.readFileSync(file, "utf8");
      } catch (error) {
        noteError(`无法读取活动来源 ${file}：${String(error?.message ?? error)}`);
        continue;
      }
      scannedFiles += 1;
      for (const block of extractPresetBlocks(text)) {
        if (official.has(block.id)) continue;
        const native = hasNativeCompaction(block.text);
        const hasConfig = hasDirectConfigField(block.text, block.indent);
        const disabledValue = directDisabledValue(block.text, block.indent);
        const disabledTrue = disabledValue === true;
        let source = null;
        if (native) {
          source = { pkg: name, file, id: block.id, indent: block.indent, text: block.text };
          out.push(source);
        }
        blocksSeen.push({ id: block.id, native, source, inserted: block.inserted === true, hasConfig, disabledTrue, disabledValue, text: block.text, indent: block.indent });
      }
    }
  };
  /** 目录或指向目录的符号链接都算包目录（`link:` 安装的包在 node_modules 里是 symlink）。 */
  const isDirectoryEntry = (fullPath, entry) => {
    if (entry.isDirectory()) return true;
    if (!entry.isSymbolicLink()) return false;
    try {
      return nodeFs.statSync(fullPath).isDirectory();
    } catch {
      return false; // 失效链接按不存在处理
    }
  };

  if (activeBundles !== null) {
    // 按活动 bundle 清单顺序扫描（与宿主合并顺序一致），不读 node_modules 里未挂载的包。
    for (const name of activeBundles) {
      if (typeof name !== "string" || name.trim() === "") continue;
      if (skip.has(name) || (name.startsWith("@") && skip.has(name.split("/")[1]))) continue;
      const pkgDir = nodePath.join(nm, name);
      try {
        if (!nodeFs.statSync(pkgDir).isDirectory()) {
          noteError(`活动 bundle ${name} 不是目录`);
          continue;
        }
      } catch (error) {
        noteError(`无法读取活动 bundle ${name}：${String(error?.message ?? error)}`);
        continue;
      }
      scanPackage(name, pkgDir);
    }
  } else {
    // 只有全盘扫描才需要 node_modules 目录清单；按 activeBundles 扫描时不再预览整个目录
    // （原先无条件 readdirSync，既白读目录，又在 nm 缺失时多报一条与活动清单无关的错误）。
    let pkgs = [];
    try {
      pkgs = nodeFs.readdirSync(nm, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") {
        return { sources: out, complete: true, errors };
      }
      noteError(`无法读取 ${nm}：${String(error?.message ?? error)}`);
    }
    for (const entry of pkgs) {
      const fullPath = nodePath.join(nm, entry.name);
      if (!isDirectoryEntry(fullPath, entry)) continue;
      const name = entry.name;
      if (name.startsWith(".")) continue;
      // scoped 包：`node_modules/@scope/name` —— 必须再下一层。漏了这一层就等于
      // 「所有 @scope 的第三方插件都不被接管」，而且是静默的（目录读不到就当没有）。
      if (name.startsWith("@")) {
        const scopeDir = fullPath;
        let children = [];
        try {
          children = nodeFs.readdirSync(scopeDir, { withFileTypes: true });
        } catch (error) {
          noteError(`无法读取 ${scopeDir}：${String(error?.message ?? error)}`);
          continue;
        }
        for (const child of children) {
          const childPath = nodePath.join(scopeDir, child.name);
          if (!isDirectoryEntry(childPath, child)) continue;
          const full = `${name}/${child.name}`;
          if (skip.has(full) || skip.has(child.name)) continue;
          scanPackage(full, childPath);
        }
        continue;
      }
      if (skip.has(name)) continue;
      scanPackage(name, fullPath);
    }
  }
  // 宿主同 ID 后应用者胜出，但**只对实际替换/移除原生压缩的后续操作**遮蔽较早候选：
  //   · 重新插入（insert 子项）、带 config 的覆盖（config 整块替换）、disabled: true 覆盖 => 替换；
  //   · 仅写 disabled:false/name 等未给 config 的部分更新 => DSH 0.3 保留原 config，原生压缩仍在。
  for (let i = 0; i < blocksSeen.length; i += 1) {
    const seen = blocksSeen[i];
    if (!(seen.native && seen.source !== null)) continue;
    let finalDisabled = seen.disabledValue === true;
    let finalState = "candidate"; // candidate=尚无后续整块配置；native=后续又定义原生；removed=最终非原生配置
    let configReplaced = false;
    const partialUpdates = [];
    for (let j = i + 1; j < blocksSeen.length; j += 1) {
      const later = blocksSeen[j];
      if (later.id !== seen.id) continue;
      if (later.native === true) {
        // 另一个原生定义本身就是独立的歧义候选；继续向后看是否被 C 之类的非原生配置整体替换。
        finalState = "native";
        finalDisabled = later.disabledValue === true;
        partialUpdates.length = 0;
        continue;
      }
      if (later.inserted || later.hasConfig) {
        finalState = "removed";
        configReplaced = true;
        break;
      }
      if (later.disabledValue !== null) finalDisabled = later.disabledValue;
      if (finalState === "candidate") partialUpdates.push(later);
    }
    if (configReplaced || (finalState === "candidate" && finalDisabled)) {
      seen.source.shadowedByLater = true;
    } else if (finalState === "candidate" && partialUpdates.length > 0) {
      seen.source.text = mergePartialDirectFields(seen.source.text, seen.indent, partialUpdates);
    } else if (finalState === "native" && finalDisabled) {
      seen.source.shadowedByLater = true;
    }
  }
  return { sources: out, complete: errors.length === 0, errors, scanned: scannedFiles };
}

/** 兼容旧调用：返回扫描到的源（调用方不关心完整性时）；规划路径必须用 Detailed 版本检查 complete。 */
export function scanForeignPresetSources(profileDir, options = {}) {
  return scanForeignPresetSourcesDetailed(profileDir, options).sources;
}

/**
 * 从扫描结果里按配置挑选要接管的 preset。
 *
 * `spec`：
 *   · `""` / undefined —— 关闭（默认）；
 *   · `"all"` —— 全部（同 ID 多来源时无法消歧，整组拒绝并报 ambiguous）；
 *   · `"preset-ops-ptc,preset-hub"` —— 只接管列出的（允许不带 `preset-` 前缀，按后缀匹配）。
 *
 * @returns {{selected:Array, unknown:string[], ambiguous:string[]}} unknown = 用户点名但没找到的 id（给 doctor 用）
 */
export function selectForeignPresets(spec, sources) {
  const list = (Array.isArray(sources) ? sources : []).filter((source) => source?.shadowedByLater !== true);
  const raw = String(spec ?? "");
  if (raw.trim() === "") return { selected: [], unknown: [], ambiguous: [] };
  const byId = new Map();
  for (const source of list) {
    const group = byId.get(source.id);
    if (group === undefined) byId.set(source.id, [source]);
    else group.push(source);
  }
  const ambiguous = [...byId.entries()].filter(([, group]) => group.length > 1).map(([id]) => id);
  if (/^ *all *$/i.test(raw)) {
    const unique = [...byId.values()].filter((group) => group.length === 1).map((group) => group[0]);
    return { selected: unique, unknown: [], ambiguous };
  }
  const wanted = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  const selected = [];
  const unknown = [];
  const ambiguousWanted = [];
  for (const want of wanted) {
    const id = byId.has(want) ? want : byId.has(`preset-${want}`) ? `preset-${want}` : null;
    if (id === null) {
      if (!unknown.includes(want)) unknown.push(want);
      continue;
    }
    const group = byId.get(id);
    if (group.length > 1) {
      if (!ambiguousWanted.includes(id)) ambiguousWanted.push(id);
      continue;
    }
    if (!selected.includes(group[0])) selected.push(group[0]);
  }
  return { selected, unknown, ambiguous: ambiguousWanted };
}

/**
 * 把选中的源编译成 home 层要追加的行（已换好引擎、已提升为顶层行）。
 * @returns {{rows:Array<{id:string,text:string}>, skipped:Array<{id:string,reason:string}>}}
 */
export function buildOverrideRows(sources) {
  const rows = [];
  const skipped = [];
  const seen = new Set();
  for (const source of Array.isArray(sources) ? sources : []) {
    if (seen.has(source.id)) {
      skipped.push({ id: source.id, reason: "同 ID 多来源，无法消歧已跳过" });
      continue;
    }
    if (hasExternalAnchorReference(source.text)) {
      skipped.push({ id: source.id, reason: "引用了块外定义的锚点，独立迁移会丢失锚点（已跳过）" });
      continue;
    }
    const row = buildOverrideRow(source);
    if (row === null) {
      let reason = "没有 compaction-basic 可换（或已是引擎）";
      if (hasNativeCompaction(source.text) && !hasEngineCompaction(source.text)) {
        const report = swapCompactionWithReport(dedentLines(source.text, source.indent ?? 0));
        if (report.unreplaced.length > 0) reason = `原生压缩成员无法全部安全替换，已拒绝整条覆盖：${report.unreplaced.join(" / ")}`;
      }
      skipped.push({ id: source.id, reason });
      continue;
    }
    seen.add(source.id);
    rows.push(row);
  }
  return { rows, skipped };
}