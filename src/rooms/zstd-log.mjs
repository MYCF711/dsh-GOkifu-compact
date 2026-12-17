/**
 * zstd-log.mjs —— 读宿主会话日志（多帧 zstd）的最小实现（C498）
 *
 * 由来：这段代码原来只在 `scripts/session-scan.mjs` 里，而**插件进程**也要用它 ——
 * 归档后的会话只能从日志里读回来（宿主的 surface 已经没了）。
 * `src/rooms/` 不许 import `scripts/`（C3 守卫），所以把它搬到这里，脚本侧改为转发。
 */
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

const ZSTD_UNSUPPORTED_MESSAGE =
  "当前 Node 运行时不提供 zlib.zstdDecompressSync（需要 Node.js 22.15+ / 23.8+ 或兼容解压实现），无法读取 zstd 会话日志";


/**
 * 按 Zstandard 帧头/块头解析**真实帧边界**（不靠扫 magic）。
 * 只损坏中间帧 magic 时，旧实现会把坏帧字节塞进前一帧解压输入；Node 的解压器未必抛错，
 * 却会静默丢掉中间事件。这里逐帧按格式走完 header + blocks（+ checksum），无法确认边界就记坏帧并重新同步。
 */
function isStandardMagicAt(b, at) {
  return at + 4 <= b.length && b[at] === 0x28 && b[at + 1] === 0xb5 && b[at + 2] === 0x2f && b[at + 3] === 0xfd;
}

function isSkippableMagicAt(b, at) {
  return (
    at + 4 <= b.length &&
    b[at] >= 0x50 &&
    b[at] <= 0x5f &&
    b[at + 1] === 0x2a &&
    b[at + 2] === 0x4d &&
    b[at + 3] === 0x18
  );
}

function isFrameMagicAt(b, at) {
  return isStandardMagicAt(b, at) || isSkippableMagicAt(b, at);
}

/** 返回从 start 开始的完整帧结束偏移；无法确认完整合法边界返回 -1。 */
function zstdFrameEnd(b, start) {
  if (isSkippableMagicAt(b, start)) {
    if (start + 8 > b.length) return -1;
    const size = b.readUInt32LE(start + 4);
    const end = start + 8 + size;
    return end <= b.length ? end : -1;
  }
  if (!isStandardMagicAt(b, start)) return -1;
  let cur = start + 4;
  if (cur >= b.length) return -1;
  const fhd = b[cur];
  cur += 1;
  const fcsFlag = (fhd >>> 6) & 3;
  const singleSegment = (fhd >>> 5) & 1;
  // RFC 8878：bit4 是 Unused_bit（解码器必须忽略），只有 bit3 的 Reserved_bit 必须为 0。
  const reservedBit = (fhd >>> 3) & 1;
  const checksumFlag = (fhd >>> 2) & 1;
  const dictIdFlag = fhd & 3;
  if (reservedBit !== 0) return -1;
  if (singleSegment === 0) {
    if (cur >= b.length) return -1;
    cur += 1; // Window_Descriptor
  }
  const dictSize = dictIdFlag === 0 ? 0 : dictIdFlag === 1 ? 1 : dictIdFlag === 2 ? 2 : 4;
  if (cur + dictSize > b.length) return -1;
  cur += dictSize;
  const fcsSize = fcsFlag === 0 ? (singleSegment === 1 ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8;
  if (cur + fcsSize > b.length) return -1;
  cur += fcsSize;
  for (;;) {
    if (cur + 3 > b.length) return -1;
    const header = b[cur] | (b[cur + 1] << 8) | (b[cur + 2] << 16);
    cur += 3;
    const lastBlock = header & 1;
    const blockType = (header >>> 1) & 3;
    const blockSize = header >>> 3;
    if (blockType === 3) return -1; // reserved
    // RFC 8878：三类块的 Block_Size 都不能超过 Block_Maximum_Size（上限 128 KiB）。
    // 不校验的话，损坏块头里的超大块长会把后面的完整帧整个吞进一个伪帧，重新同步也找不到它们。
    if (blockSize > 128 * 1024) return -1;
    if (blockType === 0 || blockType === 2) cur += blockSize; // raw / compressed
    else cur += 1; // RLE（零长度 RLE 仍消耗 1 字节负载，不应按坏块拒绝）
    if (cur > b.length) return -1;
    if (lastBlock === 1) break;
  }
  if (checksumFlag === 1) {
    cur += 4;
    if (cur > b.length) return -1;
  }
  return cur;
}

const FRAME_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const SKIPPABLE_MAGIC_TAIL = Buffer.from([0x2a, 0x4d, 0x18]);

/** 从 from 起向前搜索下一个标准帧或可跳过帧魔数；原生 indexOf 单次前进，总耗时为 O(n)。 */
function findNextFrameMagic(b, from) {
  const start = Math.max(0, from);
  const magic = FRAME_MAGIC;
  const standard = b.indexOf(magic, start);
  let skippable = -1;
  let probe = start;
  for (;;) {
    const tail = b.indexOf(SKIPPABLE_MAGIC_TAIL, probe);
    if (tail < 0) break;
    const at = tail - 1;
    if (at >= start && b[at] >= 0x50 && b[at] <= 0x5f) {
      skippable = at;
      break;
    }
    probe = tail + SKIPPABLE_MAGIC_TAIL.length;
  }
  if (standard < 0) return skippable;
  if (skippable < 0) return standard;
  return Math.min(standard, skippable);
}

/**
 * 按真实 Zstandard 帧边界扫描整个 buffer。
 * @returns {{frames: Array<{start:number,end:number,skippable:boolean}>, badFrames:number}}
 */
export function scanZstdFrames(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf ?? []);
  const frames = [];
  const badPositions = [];
  let badFrames = 0;
  let cursor = 0;
  while (cursor < b.length) {
    let end = -1;
    if (isFrameMagicAt(b, cursor)) end = zstdFrameEnd(b, cursor);
    if (end > cursor && end <= b.length) {
      frames.push({ start: cursor, end, skippable: isSkippableMagicAt(b, cursor) });
      cursor = end;
      continue;
    }
    badFrames += 1;
    badPositions.push(cursor);
    const next = findNextFrameMagic(b, cursor + 1);
    if (next < 0) break;
    cursor = next;
  }
  return { frames, badFrames, badPositions };
}

/**
 * 逐帧解码并支持「暂定边界」恢复：结构扫描只对正常帧可信；若某帧解压失败，
 * 说明它的块长度可能已损坏并吞掉了后面的完整帧，此时从失败起点之后重新同步魔数，
 * 尝试后续帧边界。正常帧绝不扫描其负载里的 magic。
 * 回调收到 { start, end, skippable, raw?, bad? }；返回 false 提前停止。
 */
function iterateRecoveredZstdFrames(b, onFrame) {
  let cursor = 0;
  while (cursor < b.length) {
    let detectedStandardEnd = -1;
    if (isFrameMagicAt(b, cursor)) {
      const end = zstdFrameEnd(b, cursor);
      if (end > cursor && end <= b.length) {
        if (!isSkippableMagicAt(b, cursor)) detectedStandardEnd = end;
        if (isSkippableMagicAt(b, cursor)) {
          if (onFrame({ start: cursor, end, skippable: true }) === false) return;
          cursor = end;
          continue;
        }
        let raw = null;
        let decompressed = false;
        try {
          raw = zlib.zstdDecompressSync(b.subarray(cursor, end));
          decompressed = true;
        } catch { /* 落到下面按坏帧重新同步 */ }
        if (decompressed) {
          if (onFrame({ start: cursor, end, skippable: false, raw }) === false) return;
          cursor = end;
          continue;
        }
      }
    }
    if (onFrame({ start: cursor, end: -1, skippable: false, bad: true, standard: detectedStandardEnd > cursor }) === false) return;
    const next = findNextFrameMagic(b, cursor + 1);
    if (next < 0) break;
    cursor = next;
  }
}

/**
 * 把多帧 zstd 拆成逐帧解压后的文本。
 *
 * 宿主把会话写成一串**首尾相接的 zstd 帧**（真机单个文件 9,236 帧），
 * `zstdDecompressSync` 只解**第一帧而且不报错** —— 这正是当初"只看到开头几十条消息"的原因。
 *
 * @param {Buffer} buf
 * @returns {{text: string, frames: number, okFrames: number, badFrames: number}}
 */
export function decodeMultiFrameZstd(buf) {
  if (typeof zlib.zstdDecompressSync !== "function") {
    // 缺能力不是日志帧损坏：不计坏帧，明确返回“不支持”。
    return { text: "", frames: 0, okFrames: 0, badFrames: 0, hasZstd: false, unsupported: true, error: ZSTD_UNSUPPORTED_MESSAGE };
  }
  const b = buf;
  const parts = [];
  let okFrames = 0;
  let badFrames = 0;
  let standardFrames = 0;
  iterateRecoveredZstdFrames(b, (frame) => {
    if (frame.bad) {
      badFrames += 1;
      if (frame.standard === true) standardFrames += 1;
      return;
    }
    if (frame.skippable) return;
    standardFrames += 1;
    parts.push(frame.raw);
    okFrames += 1;
  });
  return { text: Buffer.concat(parts).toString("utf8"), frames: standardFrames, okFrames, badFrames, hasZstd: true, unsupported: false, error: null };
}

/**
 * 按会话 id 前缀在 `<home>/sessions/` 下找会话日志文件（多帧 zstd）。
 * @param {string} home DSH_HOME
 * @param {string} sessionId 完整或前缀
 * @returns {string|null}
 */
/**
 * ★ C572：**一次遍历拿到全部日志路径**。
 *
 * 为什么要有：`findSessionLog` 每次调用都会走一遍整棵 `<home>/sessions`（本机实测 110–120ms）。
 * 自动补账的 tick 要判 50 个欠账，逐个调就是 **5.5 秒同步 fs**，直接卡住宿主事件循环。
 *
 * @param {string} home
 * @returns {string[]} 所有 `*.zstd` 会话日志的绝对路径（空目录/读不到时返回空数组）
 */
export function listSessionLogsDetailed(home) {
  const root = path.join(String(home ?? ""), "sessions");
  const files = [];
  const errors = [];
  let complete = true;
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code !== "ENOENT") {
        complete = false;
        errors.push(`无法读取 ${dir}：${String(error?.message ?? error)}`);
      }
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".zstd")) files.push(p);
    }
  };
  walk(root);
  return { files, complete, errors };
}

export function listSessionLogs(home) {
  return listSessionLogsDetailed(home).files;
}

/**
 * ★ 1.21.0：会话目录名的**两代写法**候选。
 * 0.3 JSONL 布局是 `<home>/sessions/<projectKey>/<sessionDir>/session.v4.jsonl.zstd`，
 * 目录名 = `encodeSegment(id)`（UUID 字符原样）；老 id 策略还会多一层 `session-` 前缀。
 * @param {string} sessionId
 * @returns {string[]}
 */
export function sessionDirNameKeys(sessionId) {
  const id = String(sessionId ?? "");
  if (id === "") return [];
  const bare = id.startsWith("session-") ? id.slice("session-".length) : id;
  return [...new Set([id, `session-${bare}`, bare].filter(Boolean))];
}

/**
 * ★ 1.21.0：扫一遍 `<home>/sessions/`，建「会话目录名 → `*.zstd` 日志路径」索引。
 * 精确按目录名匹配（不用 `findSessionLog` 的 `path.includes(id)`：那是全树遍历 + 前缀撞车）。
 * @param {string} home DSH_HOME
 * @returns {Map<string,string>}
 */
export function buildSessionLogIndexDetailed(home) {
  const listed = listSessionLogsDetailed(home);
  const candidates = new Map();
  for (const file of listed.files) {
    // <home>/sessions/<projectKey>/<sessionDir>/session.v4.jsonl.zstd
    const dirName = path.basename(path.dirname(file));
    if (dirName === "") continue;
    const list = candidates.get(dirName) ?? [];
    if (!list.includes(file)) list.push(file);
    candidates.set(dirName, list);
  }
  const byDir = new Map();
  for (const [dirName, list] of candidates) {
    // 同一目录可能有多个 .zstd 文件：全部保留，标准日志名优先级最高，其余按路径字典序兜底。
    list.sort((a, b) => {
      const aStd = path.basename(a) === "session.v4.jsonl.zstd" ? 0 : 1;
      const bStd = path.basename(b) === "session.v4.jsonl.zstd" ? 0 : 1;
      if (aStd !== bStd) return aStd - bStd;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    candidates.set(dirName, list);
    byDir.set(dirName, list[0]);
  }
  return { index: byDir, candidates, complete: listed.complete, errors: listed.errors };
}

export function buildSessionLogIndex(home) {
  return buildSessionLogIndexDetailed(home).index;
}

/**
 * ★ 精确按**会话目录名**找日志（补折/自动补账用；不再用路径子串匹配）。
 * 目录名只允许两代策略的完整 id，不把 `sessions` 路径里恰巧包含 id 的别的日志认进来。
 * @param {string} home
 * @param {string} sessionId
 * @returns {string|null}
 */
export function findSessionLogExactCandidates(home, sessionId) {
  const keys = sessionDirNameKeys(sessionId);
  if (keys.length === 0) return [];
  const { candidates } = buildSessionLogIndexDetailed(home);
  const out = [];
  for (const key of keys) {
    for (const file of candidates.get(key) ?? []) {
      if (!out.includes(file)) out.push(file);
    }
  }
  return out;
}

export function findSessionLogExact(home, sessionId) {
  return findSessionLogExactCandidates(home, sessionId)[0] ?? null;
}

/**
 * 校验日志头绑定的是目标会话：真实日志首条是 `{type:"session", id}`；有头就必须匹配，
 * 无头（当前世代宿主不会出现，防御旧夹具/半截日志）视为无法确认身份。
 */
export function sessionLogMatchesId(events, sessionId) {
  const norm = (value) => String(value ?? "").replace(/^session-/, "");
  const want = norm(sessionId);
  if (want === "" || !Array.isArray(events) || events.length === 0) return false;
  // 离线认证只认第一条记录上的会话头；任意位置出现匹配头也不能给拼接日志背书。
  const first = events[0];
  if (first === null || typeof first !== "object" || first.type !== "session") return false;
  if (typeof first.id !== "string" || first.id === "" || norm(first.id) !== want) return false;
  // 第二份会话头（即使恰好同 id）也拒绝，避免把拼接日志整体接受。
  for (let i = 1; i < events.length; i += 1) {
    const event = events[i];
    if (event !== null && typeof event === "object" && event.type === "session") return false;
  }
  return true;
}

export function findSessionLog(home, sessionId) {
  const want = String(sessionId ?? "");
  if (want === "") return null;
  const root = path.join(String(home ?? ""), "sessions");
  let found = null;
  const walk = (dir) => {
    if (found !== null) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (found !== null) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".zstd") && p.includes(want)) found = p;
    }
  };
  walk(root);
  return found;
}

/**
 * ★ 1.21.0：**流式**读会话日志 —— 逐帧解压、逐行 JSON.parse、逐条回调。
 *
 * 为什么不能用 `readSessionEvents`：真机旧会话的 `session.v4.jsonl.zstd` 可以有 38 MB
 * （解压后数百 MB 文本 + 十几万行事件）。整份解压 + split + 全部 JSON.parse 驻留内存，
 * 在 `session/event` 回调里做一次就是一次大 GC 尖峰。这里一次只拿一帧、一行。
 *
 * @param {string} logFile
 * @param {(event: object) => (void|boolean)} onEvent 返回 `false` 表示提前停止（日志按 seq 追加，后面的不用再读）
 * @returns {{events: number, frames: number, okFrames: number, stopped: boolean}}
 */
function createStreamStats() {
  const out = {
    events: 0,
    frames: 0,
    processedFrames: 0,
    okFrames: 0,
    badFrames: 0,
    badLines: 0,
    readError: false,
    bytes: 0,
    stopped: false,
    hasZstd: true,
    unsupported: false,
    error: null,
    sessionHeaders: 0,
    foreignSessionHeader: false,
    firstNonEmptyLine: null,
    badFrameBeforeFirstRecord: false,
  };
  if (typeof zlib.zstdDecompressSync !== "function") {
    // I14：缺解压 API 不能把每一帧都算成坏帧/空日志。
    out.hasZstd = false;
    out.unsupported = true;
    out.error = ZSTD_UNSUPPORTED_MESSAGE;
  }
  return out;
}

/**
 * 从已读入内存的压缩字节流式解码（两遍读取同一份字节时避免重读文件造成内容漂移）。
 * 除输入来源外，统计/停止/坏帧计数语义与 streamSessionEvents 完全一致。
 */
export function streamSessionEventsFromBuffer(input, onEvent) {
  const out = createStreamStats();
  if (out.unsupported) return out;
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input ?? []);
  out.bytes = buf.length;

  let carry = "";
  let decoder = new StringDecoder("utf8");
  let lastEnd = -1;
  const resetDecoderAndLine = () => {
    decoder = new StringDecoder("utf8");
    carry = "";
  };
  const feed = (line) => {
    if (out.stopped) return;
    const raw = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (raw === "") return;
    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      if (out.firstNonEmptyLine === null) out.firstNonEmptyLine = "invalid";
      out.badLines += 1;
      return; /* 坏行跳过（统计留给调用方判断历史是否完整） */
    }
    if (out.firstNonEmptyLine === null) out.firstNonEmptyLine = "valid";
    out.events += 1;
    if (event !== null && typeof event === "object" && event.type === "session") {
      out.sessionHeaders += 1;
      if (out.sessionHeaders > 1) {
        // I13：第二份会话头出现即停止，不把它之后的事件归入首个会话。
        out.foreignSessionHeader = true;
        out.stopped = true;
        return;
      }
    }
    let keep;
    try {
      keep = onEvent(event);
    } catch {
      /* 回调抛错不打断读日志 */
    }
    if (keep === false) out.stopped = true;
  };
  const feedText = (text) => {
    if (out.stopped || text === "") return;
    const joined = carry + text;
    let idx = 0;
    for (;;) {
      const nl = joined.indexOf("\n", idx);
      if (nl < 0) break;
      feed(joined.slice(idx, nl));
      idx = nl + 1;
      if (out.stopped) break;
    }
    carry = out.stopped ? "" : joined.slice(idx);
  };
  // 正常帧按结构边界逐帧解压；只有解压失败才从失败起点之后重新同步后续完整帧。
  // 相邻有效帧之间复用同一个增量 UTF-8 解码器；损坏缺口会重置解析状态。
  iterateRecoveredZstdFrames(buf, (frame) => {
    if (out.stopped) return false;
    if (frame.bad) {
      out.badFrames += 1;
      if (out.firstNonEmptyLine === null) out.badFrameBeforeFirstRecord = true;
      resetDecoderAndLine();
      lastEnd = -1;
      return;
    }
    if (frame.skippable) {
      // 只有与上一段连续时才推进边界；损坏缺口后的可跳过帧不能凭空建立连续关系。
      if (lastEnd === frame.start) lastEnd = frame.end;
      return;
    }
    out.frames += 1;
    out.processedFrames += 1;
    if (lastEnd !== frame.start) {
      if (lastEnd >= 0) resetDecoderAndLine();
      else {
        decoder = new StringDecoder("utf8");
        carry = "";
      }
    }
    out.okFrames += 1;
    feedText(decoder.write(frame.raw));
    lastEnd = frame.end;
  });
  if (!out.stopped) {
    // 损坏区间已在迭代回调中重置解码器与 carry，尾部半行不会当成干净 EOF 记录交付。
    feedText(decoder.end());
    if (carry.trim() !== "") feed(carry);
  }
  return out;
}


export function streamSessionReadErrorStats() {
  const out = createStreamStats();
  if (!out.unsupported) out.readError = true;
  return out;
}

export function streamSessionEvents(logFile, onEvent) {
  if (Buffer.isBuffer(logFile)) return streamSessionEventsFromBuffer(logFile, onEvent);
  const out = createStreamStats();
  if (out.unsupported) return out;
  let buf;
  try {
    buf = fs.readFileSync(logFile);
  } catch {
    out.readError = true;
    return out;
  }
  return streamSessionEventsFromBuffer(buf, onEvent);
}

/**
 * 读会话日志 → 事件数组（坏行跳过；读不到就是空数组，调用方自己判断）。
 * 与 `streamSessionEvents` 共用同一套解帧 / 切行 / 解析逻辑（1.21.0 起不再各写一份）。
 * @param {string} logFile
 * @returns {Array<object>}
 */
export function readSessionEvents(logFile) {
  const out = [];
  streamSessionEvents(logFile, (event) => {
    out.push(event);
  });
  return out;
}
