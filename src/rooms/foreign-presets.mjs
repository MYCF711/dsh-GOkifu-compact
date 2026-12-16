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
  const m = /^(\s{0,4})-\s+id\s*:(.*)$/.exec(String(line ?? ""));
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
  for (let i = 0; i < lines.length; i += 1) {
    if (skip[i]) continue;
    const parsed = parsePresetEntryLine(lines[i]);
    if (parsed === null) continue;
    const indent = parsed.indent;
    let j = i + 1;
    for (; j < lines.length; j += 1) {
      if (skip[j]) continue;
      const lead = trimStartLength(lines[j]);
      if (lead <= indent) break;
    }
    const blockLines = lines.slice(i, j);
    out.push({ id: parsed.id, indent, lines: blockLines, text: blockLines.join(LF) });
    i = j - 1;
  }
  return out;
}

/** 块里有没有声明原生压缩后端（跳过注释与块标量里的示例）。 */
export function hasNativeCompaction(blockText) {
  const lines = splitLines(blockText);
  const scalars = createBlockScalarTracker();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (scalars.skipLine(line)) continue;
    const lead = trimStartLength(line);
    const content = line.slice(lead);
    if (/^(?:-\s+)?id:\s*(?:'compaction-basic'|"compaction-basic"|compaction-basic)\s*(?:#.*)?$/.test(content)) return true;
  }
  return false;
}

/**
 * 行内容若是 YAML 块标量头，返回**映射键相对行首缩进**的列偏移（用于判断标量正文边界）。
 * 支持：
 *   · 普通映射键 `suffix: |2-`（返回 0）
 *   · 序列项里的紧凑映射 `- suffix: |`（返回 2；正文必须比映射键缩进更深）
 *   · 序列项裸标量 `- |`（返回 0）
 * 支持 `|2-` / `|-2` 两种指示符顺序与行尾注释。不是块标量头返回 null。
 */
const BLOCK_SCALAR_VALUE_RE = /^[|>](?:[+-][1-9]?|[1-9][+-]?)?\s*(?:#.*)?$/;
const BLOCK_SCALAR_KEY_RE = /^(?:[A-Za-z0-9_.-]+|'[^']*'|"[^"]*")\s*:/;

/**
 * 线性识别节点属性 token（`!tag` / `&anchor`，必须空白分隔），返回剩余正文起点。
 * 旧正则 `(?:[!&]\S*\s*)+` 允许 `\S*` 吞掉下一组且不要求空白，半匹配失败会指数回溯。
 */
function skipNodePropertyTokens(text) {
  let pos = 0;
  let count = 0;
  while (pos < text.length) {
    if (count > 0) {
      const beforeWs = pos;
      while (pos < text.length && /\s/.test(text[pos])) pos += 1;
      if (pos >= text.length) break;
      if (pos === beforeWs) break;
    }
    const ch = text[pos];
    if (ch !== "!" && ch !== "&") break;
    pos += 1;
    while (pos < text.length && !/\s/.test(text[pos])) pos += 1;
    count += 1;
  }
  return { pos, count, end: pos >= text.length };
}

/** 去掉可选的节点属性前缀后，整段是否正好是一个 YAML 块标量头。 */
function isBlockScalarValueAfterProps(text) {
  const parsed = skipNodePropertyTokens(text);
  if (parsed.end) return false;
  return BLOCK_SCALAR_VALUE_RE.test(text.slice(parsed.pos));
}

/** 整段是否只由节点属性 token 与可选行尾注释组成（换行后再写 `|`/`>` 的父键行）。 */
function isNodePropertiesOnly(text) {
  const parsed = skipNodePropertyTokens(text);
  if (parsed.count === 0) return false;
  if (parsed.end) return true;
  return text[parsed.pos] === "#";
}

export function blockScalarHeaderIndent(content) {
  const text = String(content ?? "");
  if (text === "") return null;
  const { rest, pos } = splitSeqPrefix(text);
  // YAML 块标量头允许节点属性前缀（tag/anchor）：`suffix: !!str |-`、`- !!str |`、`&a !!str |`。
  if (isBlockScalarValueAfterProps(rest)) return 0;
  const keyMatch = BLOCK_SCALAR_KEY_RE.exec(rest);
  if (keyMatch === null) return null;
  const afterKey = rest.slice(keyMatch[0].length).replace(/^\s*/, "");
  return isBlockScalarValueAfterProps(afterKey) ? pos : null;
}

function splitSeqPrefix(content) {
  let pos = 0;
  for (;;) {
    const m = /^-\s+/.exec(content.slice(pos));
    if (m === null) break;
    pos += m[0].length;
  }
  return { pos, rest: content.slice(pos) };
}

/** 属性行（例如 `suffix: !!str` / `- suffix: &a !!str`）后面另起一行写 `|` 时，正文边界取父键列。 */
function blockScalarPropertyParentIndent(content) {
  const text = String(content ?? "");
  if (text === "" || text.startsWith("#")) return null;
  const { pos, rest } = splitSeqPrefix(text);
  if (isNodePropertiesOnly(rest)) return 0;
  const keyMatch = BLOCK_SCALAR_KEY_RE.exec(rest);
  if (keyMatch === null) return null;
  return isNodePropertiesOnly(rest.slice(keyMatch[0].length).replace(/^\s*/, "")) ? pos : null;
}

/** 映射键行（`suffix:` / `- suffix:`，值在后续行）的键列相对行首偏移；不是空值键返回 null。 */
function emptyMappingKeyColumn(content) {
  const { pos, rest } = splitSeqPrefix(String(content ?? ""));
  const keyMatch = BLOCK_SCALAR_KEY_RE.exec(rest);
  if (keyMatch === null) return null;
  const afterKey = rest.slice(keyMatch[0].length);
  return /^[ \t]*(?:#.*)?$/.test(afterKey) ? pos : null;
}

/**
 * 逐行块标量跳过器：识别普通同行头、节点属性换行后再写 `|`/`>`，以及其正文范围。
 * 返回 `skipLine(line) === true` 表示该行属于块标量头/正文，不得当成 YAML 成员扫描。
 */
export function createBlockScalarTracker() {
  let skipIndent = -1;
  let pendingBoundary = null;
  let pendingKeyIndent = null;
  return {
    skipLine(line) {
      if (line.trim() === "") return true;
      const lead = trimStartLength(line);
      const content = line.slice(lead);
      if (skipIndent >= 0) {
        if (lead > skipIndent) return true;
        skipIndent = -1;
      }
      if (content.startsWith("#")) return true;
      // `suffix:` 后紧跟同列的 `&a` / `|` / 正文：边界应沿用**父键**的列，而不是属性 token 所在列。
      if (pendingKeyIndent !== null) {
        if (lead > pendingKeyIndent) {
          if (isBlockScalarValueAfterProps(content)) {
            skipIndent = pendingKeyIndent;
            pendingKeyIndent = null;
            pendingBoundary = null;
            return true;
          }
          if (blockScalarPropertyParentIndent(content) !== null) {
            pendingBoundary = pendingKeyIndent;
            pendingKeyIndent = null;
            return true;
          }
        }
        pendingKeyIndent = null;
      }
      if (pendingBoundary !== null) {
        if (isBlockScalarValueAfterProps(content)) {
          skipIndent = pendingBoundary;
          pendingBoundary = null;
          return true;
        }
        pendingBoundary = null;
      }
      const scalarIndent = blockScalarHeaderIndent(content);
      if (scalarIndent !== null) {
        skipIndent = lead + scalarIndent;
        return true;
      }
      const propertyParent = blockScalarPropertyParentIndent(content);
      if (propertyParent !== null) {
        pendingBoundary = lead + propertyParent;
        return true;
      }
      const keyColumn = emptyMappingKeyColumn(content);
      if (keyColumn !== null) {
        pendingKeyIndent = lead + keyColumn;
      }
      return false;
    },
  };
}

/** 行内容是否以 YAML 块标量（`|` / `>`）开头 —— 支持映射键、序列项映射键与 `|2-` / `|-2`。 */
export function isBlockScalarHeader(content) {
  return blockScalarHeaderIndent(content) !== null;
}

/** 块里是否已经是棋谱引擎（只认实际插件成员的 `name:` 行，注释/块标量里的字样不算）。 */
export function hasEngineCompaction(blockText) {
  const lines = splitLines(blockText);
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
 * 在块里把 `compaction-basic` 换成棋谱引擎（找不到返回 null）。
 * 只动紧邻的两行：`- id:` 与 `name:` —— 与 `user-patch.mjs` 的 `swapCompactionMember` 同规则。
 */
export function swapCompaction(blockText) {
  const lines = splitLines(blockText);
  const scalars = createBlockScalarTracker();
  let swapped = false;
  for (let i = 0; i < lines.length - 1; i += 1) {
    const line = lines[i];
    if (scalars.skipLine(line)) continue;
    const idLine = /^(\s*)- id:\s*(?:'compaction-basic'|"compaction-basic"|compaction-basic)(\s*(?:#.*)?)\s*$/.exec(line);
    const nameLine = /^(\s*)name:\s*(?:'@deepseek-ai\/dsh-compaction-basic'|"@deepseek-ai\/dsh-compaction-basic"|@deepseek-ai\/dsh-compaction-basic)(\s*(?:#.*)?)\s*$/.exec(lines[i + 1]);
    if (idLine === null || nameLine === null) continue;
    if (nameLine[1].length !== idLine[1].length + 2) continue;
    const idComment = idLine[2].trim() === "" ? "" : ` ${idLine[2].trim()}`;
    const nameComment = nameLine[2].trim() === "" ? "" : ` ${nameLine[2].trim()}`;
    lines[i] = `${idLine[1]}- id: gokifu-compact${idComment}`;
    lines[i + 1] = `${nameLine[1]}name: 'dsh-gokifu-compact/engine'${nameComment}`;
    swapped = true;
  }
  return swapped ? lines.join(LF) : null;
}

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
  const aliases = [];
  for (const line of lines) {
    if (tracker.skipLine(line)) continue;
    const clean = stripYamlComment(line);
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
      const m = /^[A-Za-z0-9_-]+/.exec(clean.slice(i + 1));
      if (m === null) continue;
      if (ch === "&") anchors.add(m[0]);
      else aliases.push(m[0]);
      i += m[0].length;
    }
  }
  return aliases.some((name) => !anchors.has(name));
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
  if (bundle === null || typeof bundle !== "object" || bundle.patch === undefined) {
    note(`${manifestPath} 未声明 dsh.bundle.patch`);
    return files;
  }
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
      for (const block of extractPresetBlocks(text)) {
        if (official.has(block.id)) continue;
        const native = hasNativeCompaction(block.text);
        let source = null;
        if (native) {
          source = { pkg: name, file, id: block.id, indent: block.indent, text: block.text };
          out.push(source);
        }
        blocksSeen.push({ id: block.id, native, source });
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
  // 宿主同 ID 后应用者胜出：后面还有同 ID 的非原生压缩块时，较早的原生候选不能算“唯一来源”。
  const lastById = new Map();
  for (const seen of blocksSeen) lastById.set(seen.id, seen);
  for (const seen of blocksSeen) {
    const last = lastById.get(seen.id);
    if (seen.native && seen.source !== null && last !== undefined && last.native !== true) {
      seen.source.shadowedByLater = true;
    }
  }
  return { sources: out, complete: errors.length === 0, errors };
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
  const raw = String(spec ?? "").trim();
  if (raw === "") return { selected: [], unknown: [], ambiguous: [] };
  const byId = new Map();
  for (const source of list) {
    const group = byId.get(source.id);
    if (group === undefined) byId.set(source.id, [source]);
    else group.push(source);
  }
  const ambiguous = [...byId.entries()].filter(([, group]) => group.length > 1).map(([id]) => id);
  if (raw.toLowerCase() === "all") {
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
      skipped.push({ id: source.id, reason: "没有 compaction-basic 可换（或已是引擎）" });
      continue;
    }
    seen.add(source.id);
    rows.push(row);
  }
  return { rows, skipped };
}