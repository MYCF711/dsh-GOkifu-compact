/**
 * yaml-block-scalar.mjs —— YAML 块标量逐行跳过器（foreign-presets / preset-format / ui 共用）。
 * 纯函数、零外部依赖，避免 preset-format 依赖 foreign-presets。
 */
function trimStartLength(line) {
  let i = 0;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  return i;
}

const BLOCK_SCALAR_VALUE_RE = /^[|>](?:[+-][1-9]?|[1-9][+-]?)?\s*(?:#.*)?$/;
const BLOCK_SCALAR_KEY_RE = /^(?:[A-Za-z0-9_.-]+|'(?:[^']|'')*'|"(?:[^"\\]|\\.)*")\s*:/;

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
  /**
   * 返回 `{skip, blockScalar}`：`skip` 表示该行不能被当作普通 YAML 成员；
   * `blockScalar` 额外区分该行是否属于块标量头/正文（注释行是 skip 但非 blockScalar），
   * 供只认「块标量外段头」的定位器使用。
   */
  const skipLineKind = (line) => {
      if (line.trim() === "") return { skip: true, blockScalar: false, propertyLine: false };
      const lead = trimStartLength(line);
      const content = line.slice(lead);
      if (skipIndent >= 0) {
        if (lead > skipIndent) return { skip: true, blockScalar: true, propertyLine: false };
        skipIndent = -1;
      }
      if (content.startsWith("#")) return { skip: true, blockScalar: false, propertyLine: false };
      // `suffix:` 后紧跟同列的 `&a` / `|` / 正文：边界应沿用**父键**的列，而不是属性 token 所在列。
      if (pendingKeyIndent !== null) {
        if (lead > pendingKeyIndent) {
          if (isBlockScalarValueAfterProps(content)) {
            skipIndent = pendingKeyIndent;
            pendingKeyIndent = null;
            pendingBoundary = null;
            return { skip: true, blockScalar: true, propertyLine: true };
          }
          // 独立的节点属性行（`&prompt` / `!!str`）继承父键缩进作为块标量边界；
          // 典型 `suffix:\n  &prompt\n  |\n  - id: ...`：正文与属性同列，边界若取属性列会把正文漏成真成员。
          if (isNodePropertiesOnly(content)) {
            pendingBoundary = pendingKeyIndent;
            pendingKeyIndent = null;
            return { skip: true, blockScalar: true, propertyLine: true };
          }
          const propertyParent = blockScalarPropertyParentIndent(content);
          if (propertyParent !== null) {
            // 当前行自己已有键（`suffix: !!str`）：标量边界必须用该键的列，
            // 不能用外层父键（如 `config:`）的列，否则同列的 `plugins:` 会被吞进正文。
            pendingBoundary = lead + propertyParent;
            pendingKeyIndent = null;
            return { skip: true, blockScalar: true, propertyLine: true };
          }
        } else if (lead === pendingKeyIndent && isNodePropertiesOnly(content)) {
          pendingBoundary = pendingKeyIndent;
          pendingKeyIndent = null;
          return { skip: true, blockScalar: true, propertyLine: true };
        }
        pendingKeyIndent = null;
      }
      if (pendingBoundary !== null) {
        if (isBlockScalarValueAfterProps(content)) {
          skipIndent = pendingBoundary;
          pendingBoundary = null;
          return { skip: true, blockScalar: true, propertyLine: true };
        }
        // 连续属性行（&prompt / !!str / ...）仍属于同一块标量的头部：保留父键边界，
        // 不能在后续属性行把 pendingBoundary 清掉；只有真正识别到标量头或离开该值才清除。
        if (lead >= pendingBoundary && isNodePropertiesOnly(content)) {
          return { skip: true, blockScalar: true, propertyLine: true };
        }
        pendingBoundary = null;
      }
      const scalarIndent = blockScalarHeaderIndent(content);
      if (scalarIndent !== null) {
        skipIndent = lead + scalarIndent;
        return { skip: true, blockScalar: true, propertyLine: true };
      }
      const propertyParent = blockScalarPropertyParentIndent(content);
      if (propertyParent !== null) {
        pendingBoundary = lead + propertyParent;
        return { skip: true, blockScalar: true, propertyLine: true };
      }
      const keyColumn = emptyMappingKeyColumn(content);
      if (keyColumn !== null) {
        pendingKeyIndent = lead + keyColumn;
      }
      return { skip: false, blockScalar: false, propertyLine: false };
  };
  return {
    skipLineKind,
    skipLine(line) {
      return skipLineKind(line).skip;
    },
  };
}

/** 行内容是否以 YAML 块标量（`|` / `>`）开头 —— 支持映射键、序列项映射键与 `|2-` / `|-2`。 */
export function isBlockScalarHeader(content) {
  return blockScalarHeaderIndent(content) !== null;
}

/** 该行是否是块标量节点属性所在行（标量头或换行书写的 tag/anchor 属性行），用于收集 &锚点 而不扫正文。 */
export function isBlockScalarPropertyLine(line) {
  const text = String(line ?? "");
  if (text.trim() === "" || text.trim().startsWith("#")) return false;
  const lead = trimStartLength(text);
  const content = text.slice(lead);
  if (blockScalarHeaderIndent(content) !== null) return true;
  if (blockScalarPropertyParentIndent(content) !== null) return true;
  const { rest } = splitSeqPrefix(content);
  if (isNodePropertiesOnly(rest)) return true;
  const km = BLOCK_SCALAR_KEY_RE.exec(rest);
  if (km === null) return false;
  const after = rest.slice(km[0].length).replace(/^\s*/, "");
  return isNodePropertiesOnly(after);
}


/**
 * 按 YAML 层级定位 preset 块里真正的 `config.plugins` 序列成员（只返回成员里 `- id:` 行及其
 * 紧邻同级 `name:` 行的行号，不解析值）。`config.metadata.examples`、`persona.suffix` 块标量
 * 等嵌套示例即使长得一模一样也不会被当成真实插件成员。
 * 支持一个文件里包含多个顶层 preset：逐个顶层序列项解析后合并成员位置。
 * 若传入的是独立的成员片段（没有 `preset-*` 顶层条目，例如单测直接调 swapCompaction），
 * 返回 `structured:false`，调用方可沿用旧的片段模式。
 * @param {string[]} inputLines
 */
export function findCompactionPluginMembers(inputLines) {
  const lines = Array.isArray(inputLines) ? inputLines.map((l) => String(l ?? "").replace(/\r$/, "")) : [];
  const tracker = createBlockScalarTracker();
  const kinds = lines.map((line) => tracker.skipLineKind(line));
  const skip = kinds.map((kind) => kind.blockScalar === true);
  // `config: &a` / `plugins: !!seq` 这类带节点属性的结构行仍是映射键，不能当块标量头部跳过；正文才跳过。
  const isBlockedLine = (index) => skip[index] === true && kinds[index]?.propertyLine !== true;
  const leadOf = (line) => (/^[ \t]*/.exec(line) ?? [""])[0].length;
  const contentOf = (line) => line.replace(/^\s+/, "");
  let keyUncertain = false;
  const decodeDoubleKey = (raw) => {
    let out = "";
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      if (ch !== "\\") { out += ch; continue; }
      const esc = raw[i + 1];
      if (esc === undefined) return null;
      const simple = { "0": "\0", a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r", e: "\x1b", " ": " ", '"': '"', "/": "/", "\\": "\\", N: "\u00a0", _: "\u00a0", L: "\u2028", P: "\u2029" };
      if (Object.prototype.hasOwnProperty.call(simple, esc)) { out += simple[esc]; i += 1; continue; }
      const width = esc === "x" ? 2 : esc === "u" ? 4 : esc === "U" ? 8 : 0;
      const hex = width > 0 ? raw.slice(i + 2, i + 2 + width) : "";
      if (width === 0 || hex.length !== width || !new RegExp(`^[0-9a-fA-F]{${width}}$`).test(hex)) return null;
      const code = Number.parseInt(hex, 16);
      if (code > 0x10ffff) return null;
      out += String.fromCodePoint(code);
      i += width + 1;
    }
    return out;
  };
  const parseKey = (content) => {
    const source = String(content ?? "");
    const propMatch = /^(?:(?:[!&]\S+)[ \t]+)*/.exec(source);
    const body = source.slice(propMatch === null ? 0 : propMatch[0].length);
    const m = /^(?:([A-Za-z0-9_.-]+)|'((?:[^']|'')*)'|"((?:[^"\\]|\\.)*)")\s*:/.exec(body);
    if (m === null) return null;
    let key;
    if (m[1] !== undefined) key = m[1];
    else if (m[2] !== undefined) key = m[2].replace(/''/g, "'");
    else {
      key = decodeDoubleKey(m[3]);
      if (key === null) { keyUncertain = true; return null; }
    }
    return { key, rest: body.slice(m[0].length) };
  };
  const nextVisible = (from, upper = lines.length) => {
    for (let i = from; i < upper; i += 1) {
      if (isBlockedLine(i)) continue;
      const t = lines[i].trim();
      if (t === "" || t.startsWith("#")) continue;
      return i;
    }
    return -1;
  };
  const nextNonBlank = (from, upper = lines.length) => {
    for (let i = from; i < upper; i += 1) {
      const t = lines[i].trim();
      if (t === "" || t.startsWith("#")) continue;
      return i;
    }
    return -1;
  };
  const scalarValue = (rest) => String(rest ?? "").replace(/\s+#.*$/, "").trim().replace(/^['"]|['"]$/g, "");
  const firstIndex = nextVisible(0);
  if (firstIndex < 0) return { structured: false, members: [] };
  const firstLine = lines[firstIndex];
  const rootIndent = leadOf(firstLine);
  const firstContent = contentOf(firstLine);
  const rootIsSeq = /^-[ \t]*(?:#.*)?$/.test(firstContent) || /^-[ \t]+/.test(firstContent);
  if (!rootIsSeq) return { structured: false, members: [] };
  // 找到同一顶层缩进下的所有序列项范围；只解析 preset-* 条目。
  const roots = [];
  for (let cursor = firstIndex; cursor >= 0 && cursor < lines.length; ) {
    const raw = lines[cursor];
    if (isBlockedLine(cursor)) break;
    const content = contentOf(raw);
    if (leadOf(raw) !== rootIndent) break;
    if (!/^-[ \t]*(?:#.*)?$/.test(content) && !/^-[ \t]+/.test(content)) break;
    let end = lines.length;
    for (let j = cursor + 1; j < lines.length; j += 1) {
      if (lines[j].trim() === "" || lines[j].trim().startsWith("#")) continue;
      if (isBlockedLine(j)) continue;
      if (leadOf(lines[j]) <= rootIndent) { end = j; break; }
    }
    roots.push({ start: cursor, end });
    cursor = nextVisible(end);
  }
  let structured = false;
  const members = [];
  const scanSequence = (headerIndex, headerIndent, upperEnd) => {
    const first = nextNonBlank(headerIndex + 1, upperEnd);
    if (first < 0) return;
    const seqIndent = leadOf(lines[first]);
    if (seqIndent < headerIndent) return;
    if (!lines[first].slice(seqIndent).startsWith("-")) return;
    for (let i = first; i >= 0 && i < upperEnd; ) {
      const raw = lines[i];
      const lead = leadOf(raw);
      if (lead < seqIndent) break;
      if (lead === seqIndent && !raw.slice(lead).startsWith("-")) break;
      if (lead !== seqIndent) { i = nextNonBlank(i + 1, upperEnd); continue; }
      const itemContent = raw.slice(lead);
      const standaloneDash = /^-[ \t]*(?:#.*)?$/.test(itemContent);
      let memberFieldIndent = seqIndent + ((/^-[ \t]*/.exec(itemContent) ?? ["- "])[0].length);
      if (standaloneDash) {
        let child = nextNonBlank(i + 1, upperEnd);
        while (child >= 0 && isBlockedLine(child)) child = nextNonBlank(child + 1, upperEnd);
        if (child < 0 || leadOf(lines[child]) <= seqIndent) { i = nextNonBlank(i + 1, upperEnd); continue; }
        memberFieldIndent = leadOf(lines[child]);
      }
      const fields = [];
      const firstRest = standaloneDash ? "" : itemContent.replace(/^-[ \t]*/, "");
      const firstEntry = standaloneDash ? null : parseKey(firstRest);
      if (firstEntry !== null) fields.push({ key: firstEntry.key, rest: firstEntry.rest, index: i });
      for (let j = i + 1; j < upperEnd; j += 1) {
        const line = lines[j];
        if (line.trim() === "" || line.trim().startsWith("#")) continue;
        if (isBlockedLine(j)) continue;
        const lineLead = leadOf(line);
        if (lineLead <= seqIndent) break;
        if (lineLead === memberFieldIndent) {
          const entry = parseKey(contentOf(line));
          if (entry !== null) fields.push({ key: entry.key, rest: entry.rest, index: j });
        }
      }
      let idField = null;
      let nameIndex = null;
      let isGroup = false;
      let configLineIndex = -1;
      let configField = null;
      for (const field of fields) {
        if (field.key === "id" && idField === null) idField = field;
        if (field.key === "name" && nameIndex === null) nameIndex = field.index;
        if (field.key === "group" && /^true(?:\s+#.*)?$/i.test(field.rest.trim())) isGroup = true;
        if (field.key === "name" && scalarValue(field.rest) === "cordis:group") isGroup = true;
        if (field.key === "config") {
          configField = field;
          if (/^\s*(?:[!&]\S+(?:\s+|$))*(?:#.*)?$/.test(field.rest)) configLineIndex = field.index;
        }
      }
      // group 可能写在 config 之后：识别出组后再统一检查非空内联 flow config。
      if (isGroup && configField !== null && /^\s*[\[{]/.test(configField.rest)) {
        const trimmedFlow = configField.rest.trim().replace(/\s+#.*$/, "").trim();
        if (trimmedFlow !== "[]" && trimmedFlow !== "{}") keyUncertain = true;
      }
      if (idField !== null) {
        members.push({ startIndex: i, idIndex: idField.index, nameIndex, fieldIndent: memberFieldIndent, id: scalarValue(idField.rest) });
        if (isGroup && configLineIndex >= 0) scanSequence(configLineIndex, memberFieldIndent, upperEnd);
      }
      i = nextNonBlank(i + 1, upperEnd);
      if (i >= 0 && i < upperEnd && leadOf(lines[i]) < seqIndent) break;
    }
  };
  for (const root of roots) {
    const firstIndexHere = root.start;
    const firstLineHere = lines[firstIndexHere];
    const firstContentHere = contentOf(firstLineHere);
    const standaloneRootDash = /^-[ \t]*(?:#.*)?$/.test(firstContentHere);
    const firstDash = standaloneRootDash ? null : /^-[ \t]+(.*)$/.exec(firstContentHere);
    let fieldIndent;
    if (standaloneRootDash) {
      const child = nextNonBlank(firstIndexHere + 1, root.end);
      if (child < 0 || leadOf(lines[child]) <= rootIndent || isBlockedLine(child)) continue;
      fieldIndent = leadOf(lines[child]);
    } else {
      fieldIndent = rootIndent + ((/^-[ \t]*/.exec(firstContentHere) ?? ["- "])[0].length);
    }
    const firstEntry = firstDash === null ? null : parseKey(firstDash[1]);
    let rootId = firstEntry?.key === "id" ? scalarValue(firstEntry.rest) : "";
    let configIndex = firstEntry?.key === "config" && !/^\s*[\[{]/.test(firstEntry.rest) ? firstIndexHere : -1;
    for (let i = nextVisible(firstIndexHere + 1, root.end); i >= 0; i = nextVisible(i + 1, root.end)) {
      const lead = leadOf(lines[i]);
      if (lead <= rootIndent) break;
      if (lead !== fieldIndent) continue;
      const entry = parseKey(contentOf(lines[i]));
      if (rootId === "" && entry?.key === "id") rootId = scalarValue(entry.rest);
      if (configIndex < 0 && entry?.key === "config" && !/^\s*[\[{]/.test(entry.rest)) configIndex = i;
    }
    if (!/^preset-[A-Za-z0-9._-]+$/.test(rootId)) continue;
    structured = true;
    if (configIndex < 0) continue;
    const configIndent = fieldIndent;
    let configChildIndent = null;
    let pluginsIndex = -1;
    for (let i = nextVisible(configIndex + 1, root.end); i >= 0; i = nextVisible(i + 1, root.end)) {
      const lead = leadOf(lines[i]);
      if (lead <= configIndent) break;
      const entry = parseKey(contentOf(lines[i]));
      if (entry === null) continue;
      if (configChildIndent === null) configChildIndent = lead;
      if (lead !== configChildIndent) continue;
      if (entry.key === "plugins") {
        if (/^\s*[\[{]/.test(entry.rest)) {
          const trimmedFlow = entry.rest.trim().replace(/\s+#.*$/, "").trim();
          if (trimmedFlow !== "[]" && trimmedFlow !== "{}") keyUncertain = true;
          pluginsIndex = -1;
          break;
        }
        pluginsIndex = i;
        break;
      }
    }
    if (pluginsIndex >= 0) scanSequence(pluginsIndex, configChildIndent, root.end);
  }
  if (!structured) return { structured: false, members: [] };
  if (keyUncertain) return { structured: true, members: [], uncertain: true };
  const unique = [];
  const seen = new Set();
  for (const member of members) {
    if (seen.has(member.idIndex)) continue;
    seen.add(member.idIndex);
    unique.push(member);
  }
  unique.sort((a, b) => a.idIndex - b.idIndex);
  return { structured: true, members: unique };
}

/** 去掉一行里的 YAML 行尾注释（引号内的 # 与转义字符不算注释）。 */
function stripYamlCommentForAnchor(line) {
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
 * 放在 yaml-block-scalar 让 foreign-presets 与 user-patch 共用同一实现（保持房间依赖面干净）。
 */
export function hasExternalAnchorReference(blockText) {
  const lines = String(blockText ?? "").replace(/\r\n/g, "\n").split("\n");
  const tracker = createBlockScalarTracker();
  const anchors = new Set();
  let flowDepth = 0;
  // 引号标量可以跨行：单/双引号状态在整个块范围内共享，否则多行引号里的 `&`/`*`（以及 `#`）
  // 会被逐行重置后误当成 YAML 锚点/别名或注释。
  const quoteState = { quote: null };
  // 只把 YAML 节点起始位置的 `&name` 当锚点定义、`*name` 当别名引用；
  // `note: overview &shared` / `text *shared` 里的普通标量文本不是锚点定义/别名。
  const scanTokens = (clean, allowAlias) => {
    let nodeStart = true;
    let atLineStart = true;
    let justClosedQuote = false;
    for (let i = 0; i < clean.length; i += 1) {
      const ch = clean[i];
      if (quoteState.quote === '"') {
        if (ch === "\\") i += 1;
        else if (ch === '"') { quoteState.quote = null; nodeStart = false; justClosedQuote = true; }
        continue;
      }
      if (quoteState.quote === "'") {
        if (ch === "'" && clean[i + 1] === "'") i += 1;
        else if (ch === "'") { quoteState.quote = null; nodeStart = false; justClosedQuote = true; }
        continue;
      }
      if ((ch === '"' || ch === "'") && nodeStart) {
        quoteState.quote = ch;
        atLineStart = false;
        justClosedQuote = false;
        continue;
      }
      if (ch === "#" && (i === 0 || /\s/.test(clean[i - 1]))) break;
      if (ch === " " || ch === "\t" || ch === "\r") continue;
      if ((ch === "[" || ch === "{") && nodeStart) {
        flowDepth += 1;
        nodeStart = true;
        atLineStart = false;
        justClosedQuote = false;
        continue;
      }
      if (ch === "]" || ch === "}") {
        flowDepth = Math.max(0, flowDepth - 1);
        nodeStart = false;
        atLineStart = false;
        justClosedQuote = false;
        continue;
      }
      if (ch === ",") {
        nodeStart = flowDepth > 0;
        atLineStart = false;
        justClosedQuote = false;
        continue;
      }
      if (ch === ":" && (i + 1 >= clean.length || /\s/.test(clean[i + 1]) || (flowDepth > 0 && justClosedQuote))) {
        nodeStart = true;
        atLineStart = false;
        justClosedQuote = false;
        continue;
      }
      justClosedQuote = false;
      if (ch === "-" && nodeStart && (i + 1 >= clean.length || /\s/.test(clean[i + 1]))) {
        // 序列项指示符：后面的节点仍处于节点起始位置。
        nodeStart = true;
        atLineStart = false;
        continue;
      }
      atLineStart = false;
      if (ch === "!" && nodeStart) {
        // tag 属性也是节点属性，后面仍可跟 &anchor 或节点本体。
        i += 1;
        while (i < clean.length && !/\s/.test(clean[i])) i += 1;
        i -= 1;
        continue;
      }
      if ((ch === "&" || ch === "*") && nodeStart) {
        const m = /^[^\s\[\]{},]+/.exec(clean.slice(i + 1));
        if (m === null) continue;
        const finish = i + 1 + m[0].length - 1;
        if (ch === "&") {
          anchors.add(m[0]);
          // anchor 是节点属性，后面还可以接 tag/块标量头/节点本体。
          i = finish;
          nodeStart = true;
          continue;
        }
        if (allowAlias && !anchors.has(m[0])) {
          // 别名必须引用本块中**此前已经出现**的锚点；块外先前条目的锚点不会被复制。
          return true;
        }
        i = finish;
        nodeStart = false;
        continue;
      }
      // 普通标量开始：直到结构分隔符前都不再是节点起始位置。
      nodeStart = false;
    }
    return false;
  };
  let prevIndent = 0;
  let prevPlainScalar = false;
  for (const line of lines) {
    const kind = tracker.skipLineKind(line);
    if (kind.skip) {
      // 块标量正文（propertyLine=false）整行不扫；只扫 `suffix: &prompt |` 这类真实属性/头行。
      if (kind.propertyLine && scanTokens(line, false)) return true;
      continue;
    }
    const indent = (/^[ \t]*/.exec(line) ?? [""])[0].length;
    const trimmed = line.trim();
    if (trimmed !== "" && !trimmed.startsWith("#")) {
      // 普通标量的缩进续行整体仍是文本，其中的 & 不是锚点定义、* 也不是别名。
      if (prevPlainScalar && indent > prevIndent && !/^[^#\s][^:]*:\s/.test(trimmed)) {
        prevPlainScalar = false;
        continue;
      }
      let after = line.slice(indent);
      after = after.replace(/^(?:-[ \t]+)?/, "");
      const colon = after.search(/:\s/);
      const val = colon >= 0 ? after.slice(colon + 2).trim() : "";
      prevPlainScalar = colon >= 0 && val !== "" && !/^[&*!|>[{"'%@`]/.test(val) && !/^-(?:\s|$)/.test(after) ? true : false;
      prevIndent = indent;
    }
    if (scanTokens(line, true)) return true;
  }
  return false;
}
