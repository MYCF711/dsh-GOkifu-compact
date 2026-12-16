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
      if (line.trim() === "") return { skip: true, blockScalar: false };
      const lead = trimStartLength(line);
      const content = line.slice(lead);
      if (skipIndent >= 0) {
        if (lead > skipIndent) return { skip: true, blockScalar: true };
        skipIndent = -1;
      }
      if (content.startsWith("#")) return { skip: true, blockScalar: false };
      // `suffix:` 后紧跟同列的 `&a` / `|` / 正文：边界应沿用**父键**的列，而不是属性 token 所在列。
      if (pendingKeyIndent !== null) {
        if (lead > pendingKeyIndent) {
          if (isBlockScalarValueAfterProps(content)) {
            skipIndent = pendingKeyIndent;
            pendingKeyIndent = null;
            pendingBoundary = null;
            return { skip: true, blockScalar: true };
          }
          if (blockScalarPropertyParentIndent(content) !== null) {
            pendingBoundary = pendingKeyIndent;
            pendingKeyIndent = null;
            return { skip: true, blockScalar: true };
          }
        }
        pendingKeyIndent = null;
      }
      if (pendingBoundary !== null) {
        if (isBlockScalarValueAfterProps(content)) {
          skipIndent = pendingBoundary;
          pendingBoundary = null;
          return { skip: true, blockScalar: true };
        }
        pendingBoundary = null;
      }
      const scalarIndent = blockScalarHeaderIndent(content);
      if (scalarIndent !== null) {
        skipIndent = lead + scalarIndent;
        return { skip: true, blockScalar: true };
      }
      const propertyParent = blockScalarPropertyParentIndent(content);
      if (propertyParent !== null) {
        pendingBoundary = lead + propertyParent;
        return { skip: true, blockScalar: true };
      }
      const keyColumn = emptyMappingKeyColumn(content);
      if (keyColumn !== null) {
        pendingKeyIndent = lead + keyColumn;
      }
      return { skip: false, blockScalar: false };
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

