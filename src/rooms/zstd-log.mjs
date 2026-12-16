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

/** zstd 帧 magic（小端 u32 = 0xFD2FB528）。 */
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];

/** 多帧 zstd 里每一帧的起始偏移（C463：`Buffer.indexOf` 找 magic，不要逐字节 for）。 */
function zstdFrameStarts(b) {
  const magic = Buffer.from(ZSTD_MAGIC);
  const starts = [];
  let from = 0;
  for (;;) {
    const at = b.indexOf(magic, from);
    if (at < 0) break;
    starts.push(at);
    from = at + magic.length;
  }
  return starts;
}

/**
 * 把多帧 zstd 拆成逐帧解压后的文本。
 *
 * 宿主把会话写成一串**首尾相接的 zstd 帧**（真机单个文件 9,236 帧），
 * `zstdDecompressSync` 只解**第一帧而且不报错** —— 这正是当初"只看到开头几十条消息"的原因。
 *
 * @param {Buffer} buf
 * @returns {{text: string, frames: number, okFrames: number}}
 */
export function decodeMultiFrameZstd(buf) {
  const b = buf;
  const starts = zstdFrameStarts(b);
  const parts = [];
  let okFrames = 0;
  for (let k = 0; k < starts.length; k += 1) {
    const end = starts[k + 1] ?? b.length;
    try {
      parts.push(zlib.zstdDecompressSync(b.subarray(starts[k], end)));
      okFrames += 1;
    } catch {
      /* 误切的 magic：解压失败就跳过 */
    }
  }
  return { text: Buffer.concat(parts).toString("utf8"), frames: starts.length, okFrames };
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
export function listSessionLogs(home) {
  const root = path.join(String(home ?? ""), "sessions");
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".zstd")) out.push(p);
    }
  };
  walk(root);
  return out;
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
export function buildSessionLogIndex(home) {
  const byDir = new Map();
  for (const file of listSessionLogs(home)) {
    // <home>/sessions/<projectKey>/<sessionDir>/session.v4.jsonl.zstd
    const dirName = path.basename(path.dirname(file));
    if (dirName !== "" && !byDir.has(dirName)) byDir.set(dirName, file);
  }
  return byDir;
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
export function streamSessionEvents(logFile, onEvent) {
  const out = {
    events: 0,
    frames: 0,
    processedFrames: 0,
    okFrames: 0,
    badFrames: 0,
    badLines: 0,
    stopped: false,
  };
  let buf;
  try {
    buf = fs.readFileSync(logFile);
  } catch {
    return out;
  }
  const starts = zstdFrameStarts(buf);
  out.frames = starts.length;
  let carry = "";
  const feed = (line) => {
    if (out.stopped) return;
    const raw = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (raw === "") return;
    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      out.badLines += 1;
      return; /* 坏行跳过（统计留给调用方判断历史是否完整） */
    }
    out.events += 1;
    let keep;
    try {
      keep = onEvent(event);
    } catch {
      /* 回调抛错不打断读日志 */
    }
    if (keep === false) out.stopped = true;
  };
  for (let k = 0; k < starts.length && !out.stopped; k += 1) {
    out.processedFrames += 1;
    const end = starts[k + 1] ?? buf.length;
    let text;
    try {
      text = zlib.zstdDecompressSync(buf.subarray(starts[k], end)).toString("utf8");
      out.okFrames += 1;
    } catch {
      out.badFrames += 1;
      continue; /* 误切的 magic 或损坏帧：跳过这一帧，但计数使调用方知道历史不完整 */
    }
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
  }
  if (!out.stopped && carry.trim() !== "") feed(carry);
  return out;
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
