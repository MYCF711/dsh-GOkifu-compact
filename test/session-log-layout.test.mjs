/**
 * session-log-layout.test.mjs —— 会话日志的**目录形状**（C707，DSH 0.3 适配）
 *
 * ## 为什么要有这条
 *
 * 0.3.0-rc.1 起引入 `@deepseek-ai/dsh-session-persistence-sqlite`（rc.3 未变），落盘形态完全不同：
 *   · JSONL（默认，`dsh-base` 的 preset 仍是它）：`<home>/sessions/<projectKey>/<id>/session.v4.jsonl.zstd`
 *     —— **id 在目录名**，文件名只有 `session.<version>.jsonl.zstd`，不含 id；
 *   · SQLite（可选，本版没有任何 preset 注册）：`<root>/.segments/sessions.sqlite`
 *     ＋ `.segments/sessions.sqlite.cold/<uuid>.jsonl.zst` —— 文件名是**随机 UUID**，还要换后缀。
 *
 * 本插件读取面分两层：**引擎接管/补折**走精确日志索引（`findSessionLogExact*`：按会话目录名
 * 建表，并用日志头 `type:"session"` + `id` 校验身份，拒绝前缀碰撞与错头日志）；**CLI/调试**
 * 仍保留旧的 `findSessionLog` 全树路径子串/前缀查找（S3 钉住旧行为）。
 * 递归 walk `<home>/sessions` + 按 `.zstd` 后缀收，遇到 id 可用就用，不拼固定层级、不比文件名。
 * 所以「层级从 2 级变 3 级」「文件名不含 id」都不会失配 —— 但这是**实现细节的巧合**，
 * 谁哪天为了"更快"改成 `path.join(home,"sessions",id,"session.v4.jsonl.zstd")` 就会静默坏掉。
 * 这条守卫把两种形状都钉住。
 *
 * ## 已知缺口（不是「通过」，是「记录」）
 *
 * SQLite 后端读不到：`.jsonl.zst` 后缀不匹配、文件名里也没有 id。S4 把这件事断言成
 * **今天的事实**——如果哪天它变成 1，说明宿主切了默认后端，这里必须补支持（按归档首行的
 * `header.id` 建映射，或读 sqlite 索引），届时这条会红，正好提醒。
 */

import nodeFs from "node:fs";
import nodePath from "node:path";
import nodeOs from "node:os";
import nodeZlib from "node:zlib";

import {
  decodeMultiFrameZstd,
  findSessionLog,
  findSessionLogExact,
  findSessionLogExactCandidates,
  listSessionLogs,
  scanZstdFrames,
  sessionLogMatchesId,
  readSessionEvents,
  streamSessionEvents,
  buildSessionLogIndexDetailed,
  listSessionLogsDetailed,
} from "../src/rooms/zstd-log.mjs";

export const tests = {};

/** 一次性的假 DSH_HOME。 */
const createdLayoutHomes = [];
const mkHome = () => {
  const home = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-layout-"));
  createdLayoutHomes.push(home);
  return home;
};

/**
 * 按宿主形态写日志：**每条事件一个独立 zstd 帧**，首尾相接落进同一个文件。
 * 这是真正的生产形态（真机单文件 9,236 帧），不是「整段压一次」。
 */
function writeFrameLog(file, events) {
  nodeFs.mkdirSync(nodePath.dirname(file), { recursive: true });
  const frames = events.map((event) =>
    nodeZlib.zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`, "utf8")),
  );
  nodeFs.writeFileSync(file, Buffer.concat(frames));
}

const EVENTS = [
  { type: "session/start", seq: 0, data: { version: 4, id: "3f2a9c1e-7b44-0d21-0a3e-8c5d2f1b0a76" } },
  { type: "user/message", seq: 1, data: { content: [{ type: "text", text: "棋谱压缩在吗" }] } },
  { type: "assistant/message", seq: 2, data: { content: [{ type: "text", text: "在" }] } },
];

tests["S1 0.3 三级布局（id 在目录名、文件名不含 id）仍能被列出并按 id 命中"] = (t) => {
  const home = mkHome();
  const id = "3f2a9c1e-7b44-0d21-0a3e-8c5d2f1b0a76";
  // projectKey 是 cwd 编码后的目录名，形态与 id 无关；这里刻意用带 `~` 转义的一段，
  // 防止实现退化成「只认两层」或「按 cwd 猜层级」。
  const projectKey = "~002F0000home0000user0000proj";
  const file = nodePath.join(home, "sessions", projectKey, id, "session.v4.jsonl.zstd");
  const headedEvents = [{ type: "session", version: 4, id: `session-${id}`, cwd: "/tmp/proj" }, ...EVENTS];
  writeFrameLog(file, headedEvents);

  t.eq(listSessionLogs(home), [file], "递归 walk 必须能穿到第三级目录里的 .zstd");
  t.eq(findSessionLog(home, id), file, "id 只出现在目录名时也必须命中（不能改成比文件名）");
  t.eq(findSessionLogExact(home, id), file, "引擎精确索引也必须命中 0.3 三级目录名");
  t.eq(JSON.stringify(findSessionLogExactCandidates(home, id)), JSON.stringify([file]), "精确候选列表只返回该日志");
  const loaded = readSessionEvents(file);
  t.eq(loaded.length, headedEvents.length, "多帧按序拼接后逐行解析，事件一条不少");
  t.ok(sessionLogMatchesId(loaded, id), "有效 session 头（type=session + id）通过身份校验");
  t.eq(sessionLogMatchesId(loaded, "other-session"), false, "错头日志必须被身份校验拒绝");
};

tests["S2 多帧 zstd 逐帧解；单帧（冷归档形态）同样能解"] = (t) => {
  const home = mkHome();
  const multi = nodePath.join(home, "sessions", "p", "id-1", "session.v4.jsonl.zstd");
  writeFrameLog(multi, EVENTS);
  const many = decodeMultiFrameZstd(nodeFs.readFileSync(multi));
  t.eq(many.frames, EVENTS.length, "每一帧都被 magic 切出来");
  t.eq(many.okFrames, EVENTS.length, "每一帧都解得开");
  t.ok(many.text.includes("棋谱压缩在吗"), "内容没有丢在首帧之后");

  // 冷归档是一次性压整段（单帧）。同一个解码器必须兼容，否则将来接 SQLite 冷档还要第二套解析。
  const single = nodePath.join(home, "sessions", ".segments", "sessions.sqlite.cold", "0b9f.jsonl.zst");
  nodeFs.mkdirSync(nodePath.dirname(single), { recursive: true });
  nodeFs.writeFileSync(single, nodeZlib.zstdCompressSync(Buffer.from(EVENTS.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8")));
  const one = decodeMultiFrameZstd(nodeFs.readFileSync(single));
  t.eq(one.frames, 1, "单帧只找到一处 magic");
  t.ok(one.text.includes("assistant/message"), "单帧整段解得出全部行");
};

tests["S3 短 id 作为前缀命中：0.2 的 sess-xxx 目录名形态不许回退成精确相等"] = (t) => {
  const home = mkHome();
  const file = nodePath.join(home, "sessions", "--x--sess-c500--", "session.v4.jsonl.zstd");
  writeFrameLog(file, EVENTS);
  t.eq(findSessionLog(home, "sess-c500"), file, "前缀命中（老 home 的拼接式目录名）");
  t.eq(findSessionLog(home, "sess-c500-extra"), null, "不存在的 id 不许误命中");
  t.eq(listSessionLogs(home).length, 1, "同一棵树只列一条");
};

tests["S4 已知缺口：SQLite 后端（.segments/*.jsonl.zst，随机 UUID 名）不在读取面内"] = (t) => {
  const home = mkHome();
  const segments = nodePath.join(home, "sessions", ".segments");
  nodeFs.mkdirSync(nodePath.join(segments, "sessions.sqlite.cold"), { recursive: true });
  nodeFs.writeFileSync(nodePath.join(segments, "sessions.sqlite"), "");
  writeFrameLog(nodePath.join(segments, "sessions.sqlite.cold", "8e1c4d2a-1f3b-0a5c-0d7e-2b6a0c8f4e13.jsonl.zst"), EVENTS);

  // 断言的是「今天的读取面」。变成 1 就意味着宿主切了默认后端 ⇒ 这条红，补支持：
  // 归档首行是 header（含 id），可据此建 id→path 映射；主库形态还得读 sqlite 索引。
  t.eq(listSessionLogs(home).length, 0, "SQLite 冷归档是 .jsonl.zst + UUID 名：后缀与 id 两处都不匹配，当前读不到");
  t.eq(findSessionLog(home, "8e1c4d2a-1f3b-0a5c-0d7e-2b6a0c8f4e13"), null, "按归档文件名 UUID 找也找不到（扩展名 .jsonl.zst 不在读取面）");
  t.eq(findSessionLog(home, "11111111-2222-3333-4444-555555555555"), null, "按另一个无关 UUID 查询同样不得误命中该归档");
  t.eq(findSessionLogExact(home, "8e1c4d2a-1f3b-0a5c-0d7e-2b6a0c8f4e13"), null, "精确索引也不把 SQLite 冷归档归档名当会话目录名");
};

tests["S5 真帧边界：中间帧 magic 损坏/截断不丢后帧，badFrames 如实计数"] = (t) => {
  const f1 = nodeZlib.zstdCompressSync(Buffer.from(`${JSON.stringify(EVENTS[0])}\n`, "utf8"));
  const f2 = nodeZlib.zstdCompressSync(Buffer.from(`${JSON.stringify(EVENTS[1])}\n`, "utf8"));
  const f3 = nodeZlib.zstdCompressSync(Buffer.from(`${JSON.stringify(EVENTS[2])}\n`, "utf8"));
  const badMagic = Buffer.from(f2);
  badMagic[0] = 0x00; // 破坏第二帧 magic，后一帧仍然是合法标准帧
  const scanned = scanZstdFrames(Buffer.concat([f1, badMagic, f3]));
  t.eq(scanned.frames.length, 2, "坏 magic 帧跳过并按真实边界重新同步到第三帧");
  t.ok(scanned.badFrames >= 1, "损坏字节计入 badFrames");
  const decoded = decodeMultiFrameZstd(Buffer.concat([f1, badMagic, f3]));
  t.eq(decoded.frames, 2, "标准帧计数只数合法边界帧");
  t.eq(decoded.okFrames, 2, "两帧都解得开");
  t.ok(decoded.badFrames >= 1, "坏帧进入 badFrames 供完整性判断");
  t.includes(decoded.text, "session/start", "第一帧内容保留");
  t.includes(decoded.text, "assistant/message", "损坏帧之后的第三帧仍被解出");
  t.eq(decoded.text.includes("棋谱压缩在吗"), false, "中间损坏帧不冒充成功解出");

  const truncated = Buffer.concat([f1, f3.subarray(0, f3.length - 4)]);
  const trunc = decodeMultiFrameZstd(truncated);
  t.ok(trunc.badFrames >= 1, "截断帧计入 badFrames");
  t.eq(trunc.frames, 1, "截断尾帧不算完整标准帧");
  t.eq(trunc.text.includes("assistant/message"), false, "截断帧不会被交给解压器误读");
  t.includes(trunc.text, "session/start", "截断帧之前的完整帧仍然解出");
};

tests["S5c zstd 帧头：Unused_bit 必须忽略，只有 Reserved_bit 才拒绝帧（RFC 8878）"] = (t) => {
  const raw = nodeZlib.zstdCompressSync(Buffer.from(`${JSON.stringify(EVENTS[0])}\n`, "utf8"));
  const unused = Buffer.from(raw);
  unused[4] |= 0x10;
  const ok = decodeMultiFrameZstd(unused);
  t.eq(ok.frames, 1, "Unused_bit=1 的帧仍应按完整合法帧计入");
  t.eq(ok.okFrames, 1, "Unused_bit=1 的帧必须能解码（解码器不解释该位）");
  t.includes(ok.text, "session/start", "Unused_bit=1 帧里的内容正常解出");

  const reserved = Buffer.from(raw);
  reserved[4] |= 0x08;
  const bad = decodeMultiFrameZstd(reserved);
  t.eq(bad.okFrames, 0, "Reserved_bit=1 的帧必须拒绝");
  t.ok(bad.badFrames >= 1, "保留位非零计入坏帧");
  t.eq(bad.text.includes("session/start"), false, "保留位非零的帧不得被解压");
};

tests["S5b 合法可跳过帧不拆 UTF-8；损坏缺口重置 decoder 与行 carry（不拼假事件）"] = (t) => {
  const home = mkHome();
  const skippable = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 0, 0, 0, 0]);
  const emojiLine = Buffer.from(`${JSON.stringify({ type: "user/message", seq: 1, data: { text: "😀" } })}\n`, "utf8");
  const emojiAt = emojiLine.indexOf(Buffer.from("😀", "utf8"));
  const cut = emojiAt + 2; // 把 4 字节 emoji 拆到两帧
  const fA = nodeZlib.zstdCompressSync(emojiLine.subarray(0, cut));
  const fB = nodeZlib.zstdCompressSync(emojiLine.subarray(cut));
  const file = nodePath.join(home, "sessions", "p", "skippable", "session.v4.jsonl.zstd");
  nodeFs.mkdirSync(nodePath.dirname(file), { recursive: true });
  nodeFs.writeFileSync(file, Buffer.concat([fA, skippable, fB]));
  const events = [];
  const stats = streamSessionEvents(file, (event) => { events.push(event); });
  t.eq(stats.badFrames, 0, "合法可跳过帧不计坏帧");
  t.eq(stats.badLines, 0, "跨帧 emoji 不得拆成 U+FFFD 坏行");
  t.eq(events.length, 1, "跨帧 emoji 行仍解析为一条事件");
  t.eq(events[0]?.data?.text, "😀", "emoji 完整保留");

  const partial = Buffer.from('{"type":"user/message","seq":1', "utf8");
  const tail = Buffer.from('}\n{"type":"user/message","seq":2}\n', "utf8");
  const g1 = nodeZlib.zstdCompressSync(partial);
  const gap = Buffer.from("XXXX", "utf8");
  const g2 = nodeZlib.zstdCompressSync(tail);
  const file2 = nodePath.join(home, "sessions", "p", "gap-carry", "session.v4.jsonl.zstd");
  nodeFs.mkdirSync(nodePath.dirname(file2), { recursive: true });
  nodeFs.writeFileSync(file2, Buffer.concat([g1, gap, g2]));
  const events2 = [];
  const stats2 = streamSessionEvents(file2, (event) => { events2.push(event); });
  t.eq(events2.filter((e) => e?.seq === 1).length, 0, "损坏缺口两侧残片不得拼成假 seq1 事件");
  t.eq(events2.filter((e) => e?.seq === 2).length, 1, "缺口后的完整新事件仍正常解析");
  t.ok(stats2.badLines >= 1, "缺口后的残片行计入 badLines");
};

tests["S6 日志身份头与目录名精确匹配：拒绝前缀碰撞与无头/错头日志"] = (t) => {
  const home = mkHome();
  const exactFile = nodePath.join(home, "sessions", `--proj-abc--`, "session-abc", "session.v4.jsonl.zstd");
  writeFrameLog(exactFile, EVENTS);
  const prefixCollision = nodePath.join(home, "sessions", "--p--", "session-abc-extra", "session.v4.jsonl.zstd");
  writeFrameLog(prefixCollision, EVENTS);
  t.eq(findSessionLogExact(home, "abc"), exactFile, "只按完整会话目录名命中");
  t.eq(findSessionLogExact(home, "session-abc"), exactFile, "session- 前缀形 id 也按目录名精确命中");
  t.eq(findSessionLogExact(home, "ab"), null, "更短前缀不得撞到 session-abc");
  const noHeader = [{ seq: 1, type: "user/message", data: {} }];
  t.eq(sessionLogMatchesId(noHeader, "abc"), false, "没有身份头的日志不能确认归属");
  t.eq(sessionLogMatchesId([{ type: "session", id: "session-abc" }, noHeader[0]], "abc"), true, "有头且去掉 session- 后相等即匹配");
  t.eq(sessionLogMatchesId([{ type: "session", id: "session-other" }, noHeader[0]], "abc"), false, "身份头不匹配必须拒绝");
  t.eq(sessionLogMatchesId([{ type: "session", id: "" }, noHeader[0]], "abc"), false, "空身份头必须拒绝");
};

tests["S7 同一目录多个 .zstd 时索引优先标准日志名；缺失目录标准名兜底，扫描错误标不完整"] = (t) => {
  const home = mkHome();
  try {
    const dir = nodePath.join(home, "sessions", "--proj--", "sid-multi");
    nodeFs.mkdirSync(dir, { recursive: true });
    const other = nodePath.join(dir, "aaa.other.zstd");
    const standard = nodePath.join(dir, "session.v4.jsonl.zstd");
    writeFrameLog(other, [{ type: "session", version: 4, id: "sid-multi" }]);
    writeFrameLog(standard, [{ type: "session", version: 4, id: "sid-multi" }]);
    const detailed = buildSessionLogIndexDetailed(home);
    t.eq(detailed.complete, true, "正常目录扫描完整");
    t.eq(detailed.index.get("sid-multi"), standard, "标准文件名必须优先于遍历到的其它 .zstd");
    nodeFs.rmSync(standard);
    t.eq(buildSessionLogIndexDetailed(home).index.get("sid-multi"), other, "标准文件不存在时才兜底其它 .zstd");

    const originalReaddir = nodeFs.readdirSync;
    nodeFs.readdirSync = function injectedReaddir(dirPath, ...args) {
      if (String(dirPath) === nodePath.join(home, "sessions")) {
        const error = new Error("injected EACCES");
        error.code = "EACCES";
        throw error;
      }
      return originalReaddir.call(this, dirPath, ...args);
    };
    try {
      const listed = listSessionLogsDetailed(home);
      t.eq(listed.complete, false, "sessions 目录 readdir 失败必须标记扫描不完整");
      t.ok(listed.errors.length > 0, "给出明确错误");
      t.eq(buildSessionLogIndexDetailed(home).complete, false, "索引接口同样暴露不完整");
    } finally {
      nodeFs.readdirSync = originalReaddir;
    }
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["S8 跨相邻帧拆开的 UTF-8 字节由增量解码器还原；损坏间隔要重置解码器"] = (t) => {
  const home = mkHome();
  try {
    const file = nodePath.join(home, "sessions", "--p--", "sid-utf8", "session.v4.jsonl.zstd");
    const line = Buffer.from(`${JSON.stringify({ type: "session", version: 4, id: "sid-utf8" })}\n`, "utf8");
    const eventLine = Buffer.from(`${JSON.stringify({ seq: 1, type: "user/message", data: { text: "压缩中文😀" } })}\n`, "utf8");
    const all = Buffer.concat([line, eventLine]);
    // 找到 UTF-8 多字节字符中间位置，把事件行拆到两个相邻合法帧。
    const emojiBytes = Buffer.from("😀", "utf8");
    const splitAt = all.indexOf(emojiBytes) + 2;
    const f1 = nodeZlib.zstdCompressSync(all.subarray(0, splitAt));
    const f2 = nodeZlib.zstdCompressSync(all.subarray(splitAt));
    nodeFs.mkdirSync(nodePath.dirname(file), { recursive: true });
    nodeFs.writeFileSync(file, Buffer.concat([f1, f2]));
    const events = [];
    const stats = streamSessionEvents(file, (e) => events.push(e));
    t.eq(stats.badFrames, 0, "相邻合法帧没有坏帧");
    t.eq(events.length, 2, "两行事件都解析成功");
    t.includes(events[1]?.data?.text ?? "", "压缩中文😀", "跨帧中文/emoji 不得变成 U+FFFD");
    t.eq(JSON.stringify(events[1]).includes("\uFFFD"), false, "不得有替换字符");

    // 损坏路径：f1 以半个 emoji 结尾，中间夹损坏字节，随后立即放完整 seq2 事件 f3。
    // 若只清行缓存而不重置 UTF-8 解码器，f1 残留的半个 emoji 会在 f3 前产生前导替换字符，导致 seq2 JSON 解析失败。
    const completeLine = Buffer.from(`${JSON.stringify({ seq: 2, type: "assistant/message", data: { text: "独立完整事件" } })}\n`, "utf8");
    const f3 = nodeZlib.zstdCompressSync(completeLine);
    const damagedBytes = Buffer.from([0xf0, 0x9f, 0x28, 0xb5, 0x2f, 0xfd, 0, 1]);
    nodeFs.writeFileSync(file, Buffer.concat([f1, damagedBytes, f3]));
    const brokenEvents = [];
    const brokenStats = streamSessionEvents(file, (e) => brokenEvents.push(e));
    t.ok(brokenStats.badFrames >= 1, "损坏间隔计入坏帧");
    t.eq(JSON.stringify(brokenEvents).includes("😀"), false, "损坏间隔后的残字节不能被当作完整 emoji");
    t.eq(brokenEvents.filter((e) => e?.seq === 1).length, 0, "跨损坏间隙的 seq1 事件不得交付残片");
    t.eq(brokenEvents.filter((e) => e?.seq === 2).length, 1, "损坏间隔后的独立完整事件只交付一次");
    t.eq(brokenEvents.filter((e) => e?.seq === 2)[0]?.data?.text, "独立完整事件", "独立完整事件内容完整");
    t.eq(JSON.stringify(brokenEvents.find((e) => e?.seq === 2)).includes("\uFFFD"), false, "损坏后先前的半个 emoji 不得泄入后续事件（解码器必须重置）");
  } finally {
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

// 所有用例统一兜底清理临时 home（断言中途抛错也不会漏目录）。
for (const [name, fn] of Object.entries(tests)) {
  tests[name] = async (t) => {
    const before = createdLayoutHomes.length;
    try {
      return await fn(t);
    } finally {
      for (const dir of createdLayoutHomes.splice(before)) nodeFs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

// 能力探测：测试自身用 zlib.zstdCompressSync 造帧，读取面依赖 zlib.zstdDecompressSync。
// 运行时不具备任一能力时按用例显式跳过（而不是在注册后运行到 TypeError）。
const HAS_ZSTD = typeof nodeZlib.zstdCompressSync === "function" && typeof nodeZlib.zstdDecompressSync === "function";
if (!HAS_ZSTD) {
  // 只跳过真正需要压缩/解压的用例；目录发现、前缀误匹配、标准名优先级、扫描失败等仍用普通占位文件运行。
  const needsZstd = /^S(?:2|5|5b|5c|8) /;
  for (const name of Object.keys(tests)) {
    if (!needsZstd.test(name)) continue;
    tests[name] = (t) => t.skip("当前 Node 运行时不具备 zstd 压缩/解压能力，跳过 zstd 日志布局用例");
  }
}
