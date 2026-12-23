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

import { createBlockScalarTracker, isBlockScalarHeader, blockScalarHeaderIndent, findCompactionPluginMembers, hasExternalAnchorReference } from "./yaml-block-scalar.mjs";
export { createBlockScalarTracker, isBlockScalarHeader, blockScalarHeaderIndent, hasExternalAnchorReference };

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
function decodeYamlDoubleEscape(raw, start) {
  // start 指向反斜杠后的字符；返回 {text,next} 或 null。
  const ch = raw[start];
  const simple = { "0": "\0", a: "\x07", b: "\b", t: "\t", "\t": "\t", n: "\n", v: "\v", f: "\f", r: "\r", e: "\x1b", " ": " ", '"': '"', "/": "/", "\\": "\\", N: "\u0085", _: "\u00a0", L: "\u2028", P: "\u2029" };
  if (Object.prototype.hasOwnProperty.call(simple, ch)) return { text: simple[ch], next: start + 1 };
  const widths = { x: 2, u: 4, U: 8 };
  const width = widths[ch];
  if (width === undefined || start + width >= raw.length + 0 && start + width > raw.length) return null;
  const hex = raw.slice(start + 1, start + 1 + width);
  if (hex.length !== width || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const code = Number.parseInt(hex, 16);
  if (!Number.isFinite(code) || code > 0x10ffff) return null;
  try { return { text: String.fromCodePoint(code), next: start + 1 + width }; } catch { return null; }
}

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
      if (quote === '"' && ch === "\\") {
        if (i + 1 >= raw.length) return null;
        const decoded = decodeYamlDoubleEscape(raw, i + 1);
        if (decoded === null) return null;
        value += decoded.text;
        i = decoded.next - 1;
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

/** 从条目块里读取直接映射字段 id（YAML 解码后），支持 id 不在首行、name 在 id 前等字段顺序。 */
function blockDirectPresetId(blockLines, indent, keyIndent) {
  for (let i = 0; i < blockLines.length; i += 1) {
    let content;
    if (i === 0) {
      const first = String(blockLines[0] ?? "");
      const prefix = /^[ \t]*-[ \t]*/.exec(first);
      if (prefix === null) return null;
      content = first.slice(prefix[0].length);
    } else {
      const raw = String(blockLines[i] ?? "");
      if (raw.trim() === "" || raw.trim().startsWith("#")) continue;
      if (trimStartLength(raw) !== keyIndent) continue;
      content = raw.slice(keyIndent);
    }
    const entry = directMappingEntry(content);
    if (entry === null || entry.key !== "id") continue;
    const id = parseYamlScalarRest(entry.rest);
    if (id !== null && /^preset-[A-Za-z0-9._-]+$/.test(id)) return id;
  }
  return null;
}

/** 若该行是 `- id: preset-*` 条目行，按 YAML 标量语义返回 id（忽略引号与行尾注释）。 */
function parsePresetEntryLine(line) {
  const m = /^([ \t]*)(-[ \t]+)((?:id|'id'|"id")[ \t]*:.*)$/.exec(String(line ?? ""));
  if (m === null) return null;
  const rawId = parseYamlScalarRest(m[3].slice(m[3].indexOf(":") + 1));
  if (rawId === null || !/^preset-[A-Za-z0-9._-]+$/.test(rawId)) return null;
  return { indent: m[1].length, keyIndent: m[1].length + m[2].length, id: rawId };
}

export function extractPresetBlocks(text) {
  const lines = splitLines(text);
  const out = [];
  // 先在**完整文件**上跑块标量跟踪器：`config: |` 里的四空格 preset 示例绝不能当真实条目。
  // comment/blank/scalar 正文都标记为 skip；它们既不触发新条目，也不结束当前块。
  const tracker = createBlockScalarTracker();
  const skip = lines.map((line) => tracker.skipLine(line));
  // 只接受真正属于补丁条目的 preset：顶层序列条目（列 0），或**顶层**宿主补丁操作
  // `- insert:`（含 `-\n  insert:` 写法）的直接子项。普通插件 config/plugins 里嵌套的
  // `- insert:` 只是插件配置示例，不是宿主插入操作，绝不能提升到机器级 patch。
  const allowedInsertChildren = new Set();
  const isSignificant = (idx) => !skip[idx] && lines[idx].trim() !== "" && !lines[idx].trim().startsWith("#");
  const INSERT_KEY_RE = /^(?:insert|['"]insert['"])\s*:\s*(?:#.*)?$/;
  for (let i = 0; i < lines.length; i += 1) {
    if (!isSignificant(i)) continue;
    const raw = lines[i];
    const lead = trimStartLength(raw);
    if (lead !== 0 || !/^-\s/.test(raw)) continue;
    let opEnd = lines.length;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (!isSignificant(j)) continue;
      if (trimStartLength(lines[j]) === 0) { opEnd = j; break; }
    }
    const rest = raw.replace(/^-[ \t]*/, "").trim();
    let insertKeyIndent = null;
    let searchFrom = i + 1;
    if (INSERT_KEY_RE.test(rest)) {
      insertKeyIndent = 0;
    } else if (/^-\s*(?:#.*)?$/.test(raw.trim())) {
      let mapIndent = null;
      for (let j = i + 1; j < opEnd; j += 1) {
        if (!isSignificant(j)) continue;
        const lineLead = trimStartLength(lines[j]);
        if (lineLead === 0) break;
        if (mapIndent === null) mapIndent = lineLead;
        if (lineLead === mapIndent && INSERT_KEY_RE.test(lines[j].slice(lineLead).trim())) {
          insertKeyIndent = mapIndent;
          searchFrom = j + 1;
          break;
        }
      }
    }
    if (insertKeyIndent === null) continue;
    let childIndent = null;
    for (let j = searchFrom; j < opEnd; j += 1) {
      if (!isSignificant(j)) continue;
      const lineLead = trimStartLength(lines[j]);
      const content = lines[j].slice(lineLead);
      if (lineLead <= insertKeyIndent) break;
      if (!/^-(?:\s|$)/.test(content)) {
        // 兄弟键（例如同一顶层补丁操作的 config:）缩进不大于子序列项时，insert 的直接子项已结束；
        // 不能把兄弟配置里更深的示例列表误当成 insert 直接子项。
        if (childIndent === null || lineLead <= childIndent) break;
        continue;
      }
      if (childIndent === null) childIndent = lineLead;
      if (lineLead < childIndent) break;
      if (lineLead === childIndent) allowedInsertChildren.add(j);
    }
  }
  for (let i = 0; i < lines.length; i += 1) {
    if (skip[i]) continue;
    const startMatch = /^([ \t]*)(-[ \t]*)(.*)$/.exec(lines[i]);
    if (startMatch === null || startMatch[3].trim() === "" && !/^[ \t]*-[ \t]*$/.test(lines[i])) continue;
    const indent = startMatch[1].length;
    if (indent !== 0 && !allowedInsertChildren.has(i)) continue;
    const keyIndent = indent + Math.max(2, startMatch[2].length);
    let j = i + 1;
    for (; j < lines.length; j += 1) {
      if (skip[j]) continue;
      const lead = trimStartLength(lines[j]);
      if (lead <= indent) break;
    }
    const blockLines = lines.slice(i, j);
    const id = blockDirectPresetId(blockLines, indent, keyIndent);
    if (id === null) continue;
    // inserted=true 表示这是 `insert:` 的子项（重新插入）；顶层行是覆盖/更新。
    let parentInsert = false;
    if (indent > 0) {
      for (let k = i - 1; k >= 0; k -= 1) {
        if (skip[k]) continue;
        const raw = lines[k];
        if (raw.trim() === "" || raw.trim().startsWith("#")) continue;
        if (trimStartLength(raw) >= indent) continue;
        parentInsert = /^(?:-\s+)?(?:insert|['"]insert['"])\s*:\s*(?:#.*)?$/.test(raw.trim());
        break;
      }
    }
    out.push({ id, indent, keyIndent, inserted: parentInsert, startLine: i, lines: blockLines, text: blockLines.join(LF) });
    i = j - 1;
  }
  return out;
}

const NATIVE_COMPACTION_ID_RE = /^\s*-\s+(?:id|'id'|"id")\s*:\s*(?:'compaction-basic'|"compaction-basic"|compaction-basic)\s*(?:#.*)?$/;
const NATIVE_COMPACTION_ID_FIELD_RE = /^\s*(?:-\s+)?(?:id|'id'|"id")\s*:\s*(?:'compaction-basic'|"compaction-basic"|compaction-basic)\s*(?:#.*)?$/;
const ENGINE_COMPACTION_ID_FIELD_RE = /^\s*(?:-\s+)?(?:id|'id'|"id")\s*:\s*(?:'gokifu-compact'|"gokifu-compact"|gokifu-compact)\s*(?:#.*)?$/;
const ENGINE_COMPACTION_NAME_FIELD_RE = /^\s*(?:-\s+)?(?:name|'name'|"name")\s*:\s*(?:'dsh-gokifu-compact\/engine'|"dsh-gokifu-compact\/engine"|dsh-gokifu-compact\/engine)\s*(?:#.*)?$/;
const NATIVE_COMPACTION_NAME_FIELD_RE = /^\s*(?:-\s+)?(?:name|'name'|"name")\s*:\s*(?:'@deepseek-ai\/dsh-compaction-basic'|"@deepseek-ai\/dsh-compaction-basic"|@deepseek-ai\/dsh-compaction-basic)\s*(?:#.*)?$/;

/** 去重：两个带值字段的旧片段模式仍用原扫描（单测直接传成员片段）；结构化 preset 只认 plugins。 */
function pluginMemberIndexes(lines) {
  const found = findCompactionPluginMembers(lines);
  if (found.uncertain === true) return { structured: true, members: [], uncertain: true };
  if (found.structured) return { structured: true, members: found.members };
  return { structured: false, members: null };
}

/** 块里有没有声明原生压缩后端（跳过注释、块标量与 metadata.examples 等嵌套示例）。 */
export function hasNativeCompaction(blockText) {
  const lines = splitLines(blockText);
  const scan = pluginMemberIndexes(lines);
  if (scan.uncertain === true) return true; // 无法确认结构时保守视为存在，拒绝覆盖
  if (scan.structured) {
    return scan.members.some((m) => NATIVE_COMPACTION_ID_FIELD_RE.test(lines[m.idIndex] ?? ""));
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
  if (scan.uncertain === true) return false;
  if (scan.structured) {
    return scan.members.some(
      (m) =>
        m.nameIndex !== null &&
        ENGINE_COMPACTION_ID_FIELD_RE.test(lines[m.idIndex] ?? "") &&
        ENGINE_COMPACTION_NAME_FIELD_RE.test(lines[m.nameIndex] ?? ""),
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
  if (scan.uncertain === true) return { text: null, unreplaced: ["结构化 preset 成员定位不确定，拒绝替换"] };
  const idFieldRe = /^([ \t]*(?:-[ \t]+)?)(?:id|'id'|"id")[ \t]*:[ \t]*(?:'compaction-basic'|"compaction-basic"|compaction-basic)[ \t]*([ \t]*(?:#.*)?)$/;
  const nameFieldRe = /^([ \t]*(?:-[ \t]+)?)(?:name|'name'|"name")[ \t]*:[ \t]*(?:'@deepseek-ai\/dsh-compaction-basic'|"@deepseek-ai\/dsh-compaction-basic"|@deepseek-ai\/dsh-compaction-basic)[ \t]*([ \t]*(?:#.*)?)$/;
  const trySwapPair = (idIndex, nameIndex, requireAdjacent) => {
    if (requireAdjacent && idIndex !== nameIndex - 1) return false;
    const idLine = idFieldRe.exec(lines[idIndex]);
    const nameLine = nameFieldRe.exec(lines[nameIndex]);
    if (idLine === null || nameLine === null) return false;
    // 键列必须一致：首键可在 `- ` 后，后续键在等宽缩进处。id/name 谁先出现都成立。
    if (nameLine[1].length !== idLine[1].length) return false;
    const idComment = idLine[2].trim() === "" ? "" : ` ${idLine[2].trim()}`;
    const nameComment = nameLine[2].trim() === "" ? "" : ` ${nameLine[2].trim()}`;
    lines[idIndex] = `${idLine[1]}id: gokifu-compact${idComment}`;
    lines[nameIndex] = `${nameLine[1]}name: 'dsh-gokifu-compact/engine'${nameComment}`;
    return true;
  };
  if (scan.structured) {
    for (const member of scan.members) {
      if (!NATIVE_COMPACTION_ID_FIELD_RE.test(lines[member.idIndex] ?? "")) continue;
      if (member.nameIndex === null) {
        unreplaced.push(`成员 ${member.startIndex + 1}（compaction-basic 缺少 name 字段）`);
        continue;
      }
      if (!trySwapPair(member.idIndex, member.nameIndex, false)) {
        unreplaced.push(`成员 ${member.startIndex + 1}（compaction-basic 的 name 不匹配或字段列不一致）`);
        continue;
      }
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
/** 去掉一行里的 YAML 行尾注释（引号内的 # 不算注释）；供 disabled 值解析复用。 */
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
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

/** 解析映射行开头的直接键（支持裸键、单引号成对转义、双引号转义）。 */
function directMappingEntry(content) {
  const source = String(content ?? "");
  const propMatch = /^(?:(?:[!&]\S+)\s+)*/.exec(source);
  const body = source.slice(propMatch === null ? 0 : propMatch[0].length);
  const m = /^(?:([A-Za-z0-9_.-]+)|'((?:[^']|'')*)'|"((?:[^"\\]|\\.)*)")\s*:/.exec(body);
  if (m === null) return null;
  let key;
  if (m[1] !== undefined) key = m[1];
  else if (m[2] !== undefined) key = m[2].replace(/''/g, "'");
  else key = m[3].replace(/\\(["\\])/g, "$1");
  return { key, rest: body.slice(m[0].length) };
}

/** 把首行 `- key: value` 的短横前缀展开为同级映射键列，使三个直接字段读取入口共用同一逻辑。 */
function expandLeadingDashFields(blockText, fieldIndent) {
  const lines = splitLines(blockText);
  if (lines.length === 0) return lines;
  const m = /^([ \t]*)-[ \t]+(.*)$/.exec(lines[0]);
  if (m === null) return lines;
  return [" ".repeat(fieldIndent) + m[2], ...lines.slice(1)];
}

/** 块内直接字段（相对 id 行的映射缩进）是否存在 config:；嵌套内容与块标量正文不算。 */
export function hasDirectConfigField(blockText, idIndent = 0, keyIndent = idIndent + 2) {
  const lines = expandLeadingDashFields(blockText, keyIndent);
  const scalars = createBlockScalarTracker();
  const kinds = lines.map((line) => scalars.skipLineKind(line));
  const contentLines = lines.slice(1);
  const fieldIndent = keyIndent;
  for (let i = 0; i < contentLines.length; i += 1) {
    const raw = contentLines[i];
    if (raw.trim() === "" || raw.trim().startsWith("#")) continue;
    const lead = trimStartLength(raw);
    const content = raw.slice(lead);
    const kind = kinds[i + 1];
    if (kind.blockScalar && !kind.propertyLine && !isBlockScalarHeader(content)) continue;
    if (lead === fieldIndent && directMappingEntry(content)?.key === "config") return true;
  }
  return false;
}

/** 读取 preset 块的直接 disabled 布尔值；支持同行与下一缩进标量。无法确认时返回 uncertain=true。 */
export function directDisabledInfo(blockText, idIndent = 0, keyIndent = idIndent + 2) {
  const lines = expandLeadingDashFields(blockText, keyIndent);
  const scalars = createBlockScalarTracker();
  const kinds = lines.map((line) => scalars.skipLineKind(line));
  const contentLines = lines.slice(1);
  const fieldIndent = keyIndent;
  let disabled = null;
  let uncertain = false;
  for (let i = 0; i < contentLines.length; i += 1) {
    const raw = contentLines[i];
    if (raw.trim() === "" || raw.trim().startsWith("#")) continue;
    const lead = trimStartLength(raw);
    const content = raw.slice(lead);
    const kind = kinds[i + 1];
    if (kind.blockScalar && !kind.propertyLine && !isBlockScalarHeader(content)) continue;
    if (lead !== fieldIndent) continue;
    const entry = directMappingEntry(content);
    if (entry === null || entry.key !== "disabled") continue;
    let value = stripYamlComment(entry.rest).trim();
    if (value === "" || value.startsWith("#")) {
      // YAML 允许值写在后续缩进行（`disabled:\n    true`）；只接受更深缩进的第一个标量行。
      let nextValue = null;
      for (let j = i + 2; j < lines.length; j += 1) {
        const next = lines[j];
        if (next.trim() === "") continue;
        const nextLead = trimStartLength(next);
        const nextContent = next.slice(nextLead);
        if (nextContent.startsWith("#")) continue;
        if (nextLead > fieldIndent && !isBlockScalarHeader(nextContent)) nextValue = nextContent.trim();
        break;
      }
      if (nextValue === null) {
        disabled = null;
        uncertain = false;
        continue;
      }
      value = nextValue;
    }
    value = stripYamlComment(value).trim().toLowerCase();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1).trim().toLowerCase();
    if (value === "true") { disabled = true; uncertain = false; }
    else if (value === "false") { disabled = false; uncertain = false; }
    else { disabled = null; uncertain = true; }
  }
  return { value: disabled, uncertain };
}

function directDisabledValue(blockText, idIndent = 0, keyIndent = idIndent + 2) {
  return directDisabledInfo(blockText, idIndent, keyIndent).value;
}

function hasDirectDisabledTrue(blockText, idIndent = 0, keyIndent = idIndent + 2) {
  return directDisabledValue(blockText, idIndent, keyIndent) === true;
}

/** 把后续同 ID 部分更新里的直接字段合并进原生块；只动源块自己的直接字段层。 */
function directFieldNodes(inputLines, fieldIndent) {
  const lines = (() => {
    if (inputLines.length === 0) return inputLines;
    const m = /^([ \t]*)-[ \t]+(.*)$/.exec(inputLines[0]);
    return m === null ? inputLines : [" ".repeat(fieldIndent) + m[2], ...inputLines.slice(1)];
  })();
  const scalars = createBlockScalarTracker();
  const nodes = new Map();
  let incomplete = false;
  /** 从起始引号（位于 line[i0]）跨行扫描到闭合引号；无法确认闭合/尾部垃圾返回 null。 */
  const scanQuotedFieldEnd = (startLine, lineText, quoteIndex) => {
    const quote = lineText[quoteIndex];
    for (let lineIndex = startLine; lineIndex < lines.length; lineIndex += 1) {
      const text = lineIndex === startLine ? lineText : lines[lineIndex];
      if (lineIndex > startLine) {
        const lead = trimStartLength(text);
        if (text.trim() === "") continue;
        if (lead <= fieldIndent) return null; // 仍未闭合就回到直接字段列：范围无法确定
      }
      let i = lineIndex === startLine ? quoteIndex + 1 : 0;
      while (i < text.length) {
        const ch = text[i];
        if (quote === "'" && ch === "'" && text[i + 1] === "'") { i += 2; continue; }
        if (quote === '"' && ch === "\\") { i += 2; continue; }
        if (ch === quote) {
          const tail = text.slice(i + 1);
          if (!/^[ \t]*(?:#.*)?$/.test(tail)) return null;
          return lineIndex + 1;
        }
        i += 1;
      }
    }
    return null;
  };
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (raw.trim() === "" || raw.trim().startsWith("#")) continue;
    const lead = trimStartLength(raw);
    if (lead !== fieldIndent) continue;
    const content = raw.slice(lead);
    const kind = scalars.skipLineKind(raw);
    if (kind.blockScalar && !kind.propertyLine && !isBlockScalarHeader(content)) continue;
    const entry = directMappingEntry(content);
    if (entry === null || entry.key === "id") continue;
    let end = i + 1;
    const valueRest = entry.rest.replace(/^[ \t]+/, "");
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
    } else if (valueRest.startsWith("'") || valueRest.startsWith('"')) {
      // 多行带引号标量：完整字段范围包含所有续行；未闭合/尾部不合法时标为不完整。
      const quoteIndex = lead + (content.length - entry.rest.length) + (entry.rest.length - valueRest.length);
      const quotedEnd = scanQuotedFieldEnd(i, raw, quoteIndex);
      if (quotedEnd === null) {
        incomplete = true;
        nodes.set(entry.key, { start: i, end: lines.length });
        continue;
      }
      end = quotedEnd;
    } else if (
      (/^\s*[\[{|>&!*]/.test(entry.rest) || entry.rest.trim() === "" || entry.rest.trim().startsWith("#")) &&
      directMappingEntry(content.split(/:/)[0] + ":") !== null
    ) {
      // 多行 flow 集合/后续属性/下一行标量（如 `disabled:\n    true`）：缩进更深的续行并入当前字段。
      while (end < lines.length) {
        const next = lines[end];
        if (next.trim() === "") { end += 1; continue; }
        if (trimStartLength(next) <= fieldIndent) break;
        end += 1;
      }
      while (end > i + 1 && lines[end - 1].trim() === "") end -= 1;
    } else {
      // 多行裸标量（plain scalar）的续行缩进更深，属于同一个直接字段节点；一并保留完整范围。
      let scan = i + 1;
      let lastContent = -1;
      while (scan < lines.length) {
        const next = lines[scan];
        if (next.trim() === "") { scan += 1; continue; }
        if (trimStartLength(next) <= fieldIndent) break;
        const nextKind = scalars.skipLineKind(next);
        if (nextKind.blockScalar && !nextKind.propertyLine) { incomplete = true; return { nodes, incomplete: true }; }
        lastContent = scan;
        scan += 1;
      }
      if (lastContent >= 0) end = lastContent + 1;
    }
    nodes.set(entry.key, { start: i, end });
  }
  return { nodes, incomplete };
}

function mergePartialDirectFields(blockText, idIndent, updates, keyIndent = idIndent + 2) {
  let lines = splitLines(blockText);
  const fieldIndent = keyIndent;
  for (const update of updates) {
    const ulines = splitLines(update.text);
    const updateFieldIndent = update.keyIndent ?? update.indent + 2;
    const unodesResult = directFieldNodes(ulines, updateFieldIndent);
    if (unodesResult.incomplete === true) return { text: blockText, incomplete: true };
    for (const [key, span] of unodesResult.nodes) {
      const adjusted = [];
      for (let k = span.start; k < span.end; k += 1) {
        const raw = ulines[k];
        adjusted.push(raw === "" ? "" : " ".repeat(fieldIndent) + raw.slice(updateFieldIndent));
      }
      const existingResult = directFieldNodes(lines, fieldIndent);
      if (existingResult.incomplete === true) return { text: blockText, incomplete: true };
      const target = existingResult.nodes.get(key);
      if (target !== undefined) {
        const dashMatch = target.start === 0 ? /^([ \t]*)-[ \t]+/.exec(lines[target.start] ?? "") : null;
        if (dashMatch !== null) {
          // 首个字段带序列短横时保留条目边界（替换后的首行不能退化成映射缩进）。
          adjusted[0] = `${dashMatch[1]}- ${adjusted[0].slice(fieldIndent)}`;
        }
        lines.splice(target.start, target.end - target.start, ...adjusted);
      } else lines.push(...adjusted);
    }
  }
  return { text: lines.join(LF), incomplete: false };
}

export function buildOverrideRow(block) {
  if (block === undefined || block === null) return null;
  if (!hasNativeCompaction(block.text) || hasEngineCompaction(block.text)) return null;
  if (hasExternalAnchorReference(block.text)) return null;
  let blockIndent = Number.isInteger(block.indent) ? block.indent : null;
  if (blockIndent === null) {
    const leads = splitLines(block.text).filter((line) => line.trim() !== "").map((line) => trimStartLength(line));
    blockIndent = leads.length > 0 ? Math.min(...leads) : 0;
  }
  const dedented = dedentLines(block.text, blockIndent);
  const firstContent = dedented.split(/\r?\n/).find((line) => line.trim() !== "" && !line.trim().startsWith("#")) ?? "";
  if (!/^-[ \t]*(?:#.*)?$/.test(firstContent) && !/^-[ \t]+/.test(firstContent)) return null;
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
  const seenPhysical = new Set();
  for (const rel of declared) {
    const patch = nodePath.join(dir, rel);
    try {
      if (!nodeFs.statSync(patch).isFile()) {
        note(`${patch} 不是文件`);
        continue;
      }
      let physical = patch;
      try {
        physical = nodeFs.realpathSync(patch);
      } catch {
        /* stat 已通过；realpath 瞬时失败时退回规范化绝对路径 */
      }
      physical = nodePath.resolve(physical);
      if (seenPhysical.has(physical)) continue;
      seenPhysical.add(physical);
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
        // 官方 web-app 的 chat 模式明确保持官方压缩；只按官方包身份排除，同 ID 的第三方 preset 仍可接管。
        if (name === "@deepseek-ai/dsh-web-app" && block.id === "preset-chat") continue;
        const native = hasNativeCompaction(block.text);
        const hasConfig = hasDirectConfigField(block.text, block.indent, block.keyIndent);
        const disabledInfo = directDisabledInfo(block.text, block.indent, block.keyIndent);
        const disabledValue = disabledInfo.value;
        const disabledTrue = disabledValue === true;
        if (disabledInfo.uncertain) {
          // 状态未知的 preset 不能当作可接管候选，同时让扫描明确报不完整。
          noteError(`无法确认 ${name} 中 preset ${block.id} 的 disabled 状态（第 ${block.indent + 1} 缩进块）`);
        }
        let source = null;
        if (native && !disabledInfo.uncertain) {
          source = { pkg: name, file, id: block.id, indent: block.indent, keyIndent: block.keyIndent, text: block.text };
          out.push(source);
        }
        blocksSeen.push({ id: block.id, native, source, inserted: block.inserted === true, hasConfig, disabledTrue, disabledValue, disabledUncertain: disabledInfo.uncertain === true, text: block.text, indent: block.indent, keyIndent: block.keyIndent });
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
  // 先按 ID 折叠 disabled 状态：普通后续更新缺省保留原值，重新插入才重新初始化。
  const effectiveDisabledById = new Map();
  for (const block of blocksSeen) {
    let effective = block.disabledValue;
    if (block.inserted) effective = block.disabledValue === true;
    else if (block.disabledValue === null && effectiveDisabledById.has(block.id)) effective = effectiveDisabledById.get(block.id);
    block.effectiveDisabled = block.disabledUncertain ? null : effective;
    if (!block.disabledUncertain) effectiveDisabledById.set(block.id, effective === true);
  }
  // 宿主同 ID 后应用者胜出，但**只对实际替换/移除原生压缩的后续操作**遮蔽较早候选：
  //   · 重新插入（insert 子项）、带 config 的覆盖（config 整块替换）、disabled: true 覆盖 => 替换；
  //   · 仅写 disabled:false/name 等未给 config 的部分更新 => DSH 0.3 保留原 config，原生压缩仍在。
  for (let i = 0; i < blocksSeen.length; i += 1) {
    const seen = blocksSeen[i];
    if (seen.source !== null && seen.effectiveDisabled === true) seen.source.shadowedByLater = true;
    if (!(seen.native && seen.source !== null)) continue;
    let finalDisabled = seen.effectiveDisabled === true;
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
      const merged = mergePartialDirectFields(seen.source.text, seen.indent, partialUpdates, seen.keyIndent);
      if (merged.incomplete) {
        noteError(`无法确认 preset ${seen.id} 后续部分更新的多行引号字段范围，保留合并前基线`);
      } else {
        seen.source.text = merged.text;
      }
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