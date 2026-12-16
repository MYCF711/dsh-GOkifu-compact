/**
 * session-rehydrate.test.mjs —— 接管旧会话：从本地会话日志回放完整记录编入棋谱（★ 1.21.0）
 *
 * 背景：换 preset / 装插件之前就存在的旧会话，本进程第一次收到它的新事件时棋谱是空的
 * （历史事件本插件一条都没见过）。引擎应把 `<home>/sessions/**` 里该会话的
 * `session.v4.jsonl.zstd` 流式读回来，按 seq 顺序喂 `observeEvent`，一次把节点/边补齐。
 *
 * 夹具纪律：日志一律写在 os.tmpdir() 的临时 home；`DSH_HOME` 指到它，真 home 一个字节不碰。
 * 日志按**多帧** zstd 写（与宿主一致：每行一帧），顺带验证多帧拼接能被流式读通。
 */

import nodeFs from "node:fs";
import nodeOs from "node:os";
import nodePath from "node:path";
import zlib from "node:zlib";

import { createGraph, addUserNode } from "../src/rooms/kifu-model.mjs";
import { createPersistStore, sessionPaths } from "../src/rooms/kifu-persist.mjs";
import { load as loadEngine, makeCtx } from "./engine-harness.test.mjs";

export const tests = {};

/* ───────────────────────── 夹具 ───────────────────────── */

function mkHome(label) {
  return nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), `gokifu-rehydrate-${label}-`));
}

async function withHome(label, fn) {
  const home = mkHome(label);
  const saved = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    return await fn(home);
  } finally {
    if (saved === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = saved;
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
}

function clearFlushTimers(engine) {
  for (const timer of engine.flushTimers.values()) clearTimeout(timer);
  engine.flushTimers.clear();
}

/** 宿主会话日志：一行一帧 zstd（首行是 `{type:"session"}` 文件头，其余是事件行）。 */
function writeLog(home, sid, events, { dirName = `session-${sid}` } = {}) {
  const file = nodePath.join(home, "sessions", "--proj--", dirName, "session.v4.jsonl.zstd");
  nodeFs.mkdirSync(nodePath.dirname(file), { recursive: true });
  const lines = [
    JSON.stringify({ type: "session", version: 4, id: `session-${sid}`, cwd: "/tmp/fixture" }),
    ...events.map((e) => JSON.stringify(e)),
  ];
  const frames = lines.map((line) => zlib.zstdCompressSync(Buffer.from(`${line}\n`, "utf8")));
  nodeFs.writeFileSync(file, Buffer.concat(frames));
  return file;
}

/** 旧会话的完整事件记录（seq 0..9）：两轮对话、两次 tool-call、两个 step/end。 */
function oldEvents() {
  const toolCall = (id, command) => ({
    type: "assistant/message",
    seq: id === "c1" ? 3 : 7,
    data: {
      message: {
        id: `a-${id}`,
        role: "assistant",
        content: [
          { type: "text", text: "先试一下。" },
          { type: "tool-call", id, name: "bash", arguments: JSON.stringify({ command }) },
        ],
        source: { kind: "model", provider: "p", model: "m" },
      },
    },
  });
  const toolResult = (id, seq) => ({
    type: "tool/result",
    seq,
    data: {
      message: {
        id: `r-${id}`,
        role: "tool",
        toolCallId: id,
        source: { kind: "tool", callId: id },
        content: [{ type: "text", text: "ok\n[exit code: 0]" }],
        isError: false,
      },
    },
  });
  return [
    { seq: 0, type: "permission/preset", data: { preset: "workspace-write" } },
    { seq: 1, type: "system/message", data: {} },
    {
      seq: 2,
      type: "user/message",
      data: { id: "u2", role: "user", content: [{ type: "text", text: "旧会话第一问：把构建跑通" }], source: { kind: "prompt", rpcId: "r2" } },
    },
    toolCall("c1", "npm test"),
    toolResult("c1", 4),
    { seq: 5, type: "step/end", data: { turn: 1, step: 1 } },
    {
      seq: 6,
      type: "user/message",
      data: { id: "u6", role: "user", content: [{ type: "text", text: "旧会话第二问：列一下文件" }], source: { kind: "prompt", rpcId: "r6" } },
    },
    toolCall("c2", "ls"),
    toolResult("c2", 8),
    { seq: 9, type: "step/end", data: { turn: 2, step: 1 } },
  ];
}

function userMessageEvent(seq, text) {
  return {
    type: "user/message",
    seq,
    data: { id: `u${seq}`, role: "user", content: [{ type: "text", text }], source: { kind: "prompt", rpcId: `r${seq}` } },
  };
}

function sessionStub(id, seq) {
  return { id, cwd: process.cwd(), seq, surface: { nodes: [] } };
}

function nodeList(g) {
  return g.order.map((id) => g.nodes[id]).filter(Boolean);
}

/* ───────────────────────── 用例 ───────────────────────── */

tests["R1 接管旧会话：首个事件触发从本地日志回放完整历史，节点/边一次性编入棋谱"] = async (t) => {
  await withHome("r1", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "b4dd527c-old-session";
    writeLog(home, sid, oldEvents());
    const ctx = makeCtx();
    const infos = [];
    ctx.logger.info = (m) => infos.push(String(m));
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    const session = sessionStub(sid, 11);

    await ctx.emitRaw("session/event", session, userMessageEvent(10, "接管后的新问题"));

    const g = engine.graphs.get(sid);
    t.ok(g !== undefined, "图已建立");
    const users = nodeList(g).filter((n) => n.kind === "user");
    const agents = nodeList(g).filter((n) => n.kind === "agent");
    t.eq(users.length, 3, "两条历史用户消息 + 当前这条，一条不多一条不少");
    t.eq(users.map((n) => n.seq).join(","), "2,6,10", "用户节点按 seq 升序落地");
    t.eq(users[0].text, "旧会话第一问：把构建跑通", "历史原话逐字进图");
    t.eq(users[0].manual, true, "历史消息的 manual（rpcId）也一并恢复");
    t.eq(users[1].seq, 6, "第二条历史用户消息也在");
    // 回放期保守禁用状态置换：两次 step/end 各自建状态节点，不靠路径集合误合并
    t.eq(agents.map((n) => n.seq).join(","), "5,9", "两个 step/end 各自保留状态节点");
    t.eq(Object.keys(g.edges).length, 2, "两条 tool-call 边都回放出来");
    const edges = Object.values(g.edges);
    t.eq(edges.map((e) => e.evidence?.start).sort((a, b) => a - b).join(","), "3,7", "边的证据起点 = 原事件 seq");

    // 回放完立即 full flush 落基线 —— 不靠 1.2s 的 debounce
    const paths = sessionPaths(nodePath.join(home, "chess-context"), sid);
    t.ok(nodeFs.existsSync(paths.graphFile), "回放后 graph.json 已落盘");
    const disk = JSON.parse(nodeFs.readFileSync(paths.graphFile, "utf8"));
    t.eq(disk.order.length, 4, "基线里是回放出的 4 个节点（2 用户 + 2 状态；当前触发事件还没进这份基线）");
    t.ok(
      infos.some((m) => m.includes("接管旧会话") && m.includes("回放") && m.includes("10 条")),
      `要打一行接管回放日志（回放全部 10 条历史事件）：${JSON.stringify(infos.filter((m) => m.includes("接管")))}`,
    );
    clearFlushTimers(engine);
  });
};

tests["R2 接管只补一次：下一条事件正常落账，不重放旧历史"] = async (t) => {
  await withHome("r2", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "b4dd527c-once";
    writeLog(home, sid, oldEvents());
    const ctx = makeCtx();
    const infos = [];
    ctx.logger.info = (m) => infos.push(String(m));
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    const session = sessionStub(sid, 12);

    await ctx.emitRaw("session/event", session, userMessageEvent(10, "接管后的新问题"));
    await ctx.emitRaw("session/event", session, userMessageEvent(11, "接管后的第二个问题"));

    const g = engine.graphs.get(sid);
    const users = nodeList(g).filter((n) => n.kind === "user");
    t.eq(users.map((n) => n.seq).join(","), "2,6,10,11", "历史只回放一次，新事件各落一次");
    t.eq(Object.keys(g.edges).length, 2, "历史边没有重复");
    const replayedLogs = infos.filter((m) => m.includes("接管旧会话"));
    t.eq(replayedLogs.length, 1, `接管日志只能打一次，实际 ${replayedLogs.length} 次`);
    clearFlushTimers(engine);
  });
};

tests["R3 已有棋谱不重放：磁盘上的图非空时直接跳过"] = async (t) => {
  await withHome("r3", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "b4dd527c-existing";
    writeLog(home, sid, oldEvents());
    const root = nodePath.join(home, "chess-context");
    const store = createPersistStore({ root });
    const g0 = createGraph({ sessionId: sid, cwd: home });
    addUserNode(g0, { seq: 1, text: "已有棋谱里的节点", constraints: [] });
    t.eq(store.flush({ id: sid, cwd: home }, g0, { full: true }).ok, true, "前置：已有棋谱落盘");

    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: root, auto: false });
    const session = sessionStub(sid, 11);
    await ctx.emitRaw("session/event", session, userMessageEvent(10, "接管后的新问题"));

    const g = engine.graphs.get(sid);
    const users = nodeList(g).filter((n) => n.kind === "user");
    t.eq(users.map((n) => n.seq).join(","), "1,10", "只保留原有节点 + 当前事件；没有把本地日志再折一遍");
    t.eq(Object.keys(g.edges).length, 0, "旧日志里的边也没进来");
    clearFlushTimers(engine);
  });
};

tests["R4 找不到本地日志：只落当前事件，不抛错也不报回放失败"] = async (t) => {
  await withHome("r4", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "b4dd527c-no-log";
    // 不写任何日志；home 只有棋谱目录
    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    const session = sessionStub(sid, 51);
    await ctx.emitRaw("session/event", session, userMessageEvent(50, "没有日志也要能聊"));

    const g = engine.graphs.get(sid);
    const users = nodeList(g).filter((n) => n.kind === "user");
    t.eq(users.length, 1, "只有当前这一条");
    t.eq(users[0].seq, 50, "当前事件照常落账");
    t.ok(
      !ctx.warns.some((w) => w.includes("回放失败")),
      `不能把「没有旧日志」当失败报：${JSON.stringify(ctx.warns)}`,
    );
    clearFlushTimers(engine);
  });
};

tests["R5 pre-step 路径也补历史：没有 session/event 时在注入前把旧会话记录编入棋谱"] = async (t) => {
  await withHome("r5", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "b4dd527c-prestep";
    writeLog(home, sid, oldEvents());
    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    const session = sessionStub(sid, 10);
    await ctx.waterfall(
      "agent/pre-step",
      { agent: { session, options: { provider: "p", model: "m" } }, messages: [], step: 1, signal: undefined },
      () => ({ kind: "enter", messages: [] }),
    );
    const g = engine.graphs.get(sid);
    t.ok(g !== undefined, "pre-step 也把图读进来了");
    const users = nodeList(g).filter((n) => n.kind === "user");
    const agents = nodeList(g).filter((n) => n.kind === "agent");
    t.eq(users.map((n) => n.seq).join(","), "2,6", "两条历史用户消息已进棋谱");
    t.eq(agents.length, 2, "历史状态节点各自补齐（回放期不做状态置换）");
    t.eq(Object.keys(g.edges).length, 2, "两条历史边也在");
    clearFlushTimers(engine);
  });
};

tests["R6 目录名两代兼容：老策略 `session-<id>` 目录也能找到日志（且不会认错别的会话）"] = async (t) => {
  await withHome("r6", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "legacy-uuid-0001";
    // 宿主老策略：目录名带 session- 前缀，而传入的 session.id 没有前缀
    writeLog(home, sid, oldEvents(), { dirName: `session-${sid}` });
    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    await ctx.emitRaw("session/event", sessionStub(sid, 11), userMessageEvent(10, "新问题"));
    const g = engine.graphs.get(sid);
    t.eq(nodeList(g).filter((n) => n.kind === "user").length, 3, "带 session- 前缀的目录也命中了");
    clearFlushTimers(engine);
  });
};
tests["R7 流式读日志：多帧不漏、坏行跳过、回调返回 false 立刻停"] = async (t) => {
  const { streamSessionEvents, readSessionEvents } = await import("../src/rooms/zstd-log.mjs");
  await withHome("r7", async (home) => {
    const file = nodePath.join(home, "sessions", "--p--", "s1", "session.v4.jsonl.zstd");
    nodeFs.mkdirSync(nodePath.dirname(file), { recursive: true });
    const lines = [
      JSON.stringify({ type: "session", version: 4, id: "s1" }),
      JSON.stringify({ seq: 0, type: "user/message", data: {} }),
      "{ 坏行，不是 JSON",
      JSON.stringify({ seq: 1, type: "assistant/message", data: {} }),
      JSON.stringify({ seq: 2, type: "step/end", data: {} }),
    ];
    nodeFs.writeFileSync(file, Buffer.concat(lines.map((l) => zlib.zstdCompressSync(Buffer.from(`${l}\n`, "utf8")))));

    const whole = readSessionEvents(file);
    const got = [];
    const stats = streamSessionEvents(file, (e) => {
      got.push(e.seq ?? null);
    });
    t.eq(got.join(","), whole.map((e) => e.seq ?? null).join(","), "流式与整份读取结果一致");
    t.eq(stats.events, whole.length, "事件条数一致（文件头也算一条，坏行跳过）");
    t.eq(stats.stopped, false, "没提前停");
    t.ok(stats.okFrames >= 5, "每一帧都解出来了");

    const stopped = [];
    const early = streamSessionEvents(file, (e) => {
      stopped.push(e.seq ?? null);
      if (e.seq === 1) return false;
    });
    t.eq(early.stopped, true, "回调返回 false ⇒ 停止");
    t.eq(stopped.map(String).join(","), "null,0,1", "停在 seq=1 之后，后面的不再喂");
  });
};

tests["R8 日志里已经写了当前事件：seq 过滤保证只回放历史，当前事件不算两遍"] = async (t) => {
  await withHome("r8", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "b4dd527c-already-logged";
    // 宿主 append 先写日志再广播 ⇒ 回调里读到的日志很可能已经包含当前事件（seq 10）
    const current = userMessageEvent(10, "接管后的新问题");
    writeLog(home, sid, [...oldEvents(), current]);
    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    await ctx.emitRaw("session/event", sessionStub(sid, 11), current);
    const g = engine.graphs.get(sid);
    const users = nodeList(g).filter((n) => n.kind === "user");
    t.eq(users.map((n) => n.seq).join(","), "2,6,10", "当前事件只算一次（回放不管它，落账算一次）");
    t.eq(users[2].text, "接管后的新问题", "落在图上的是当前事件本身");
    clearFlushTimers(engine);
  });
};

tests["R9 本地日志缺失时退回宿主 session.snapshotEvents 快照回放（只取 seq < 当前）"] = async (t) => {
  await withHome("r9", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "host-snapshot-only";
    const ctx = makeCtx();
    const infos = [];
    ctx.logger.info = (m) => infos.push(String(m));
    const calls = [];
    const session = sessionStub(sid, 11);
    session.snapshotEvents = (from, to) => {
      calls.push([from, to]);
      // 故意多给一条 seq=10（当前事件），验证 cutoff 过滤
      return [...oldEvents(), userMessageEvent(10, "不该被回放")];
    };
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    await ctx.emitRaw("session/event", session, userMessageEvent(10, "当前问题"));
    const g = engine.graphs.get(sid);
    const users = nodeList(g).filter((n) => n.kind === "user");
    t.eq(calls.join("|"), "0,10", "按 (0, cutoff) 向宿主取快照");
    t.eq(users.map((n) => n.seq).join(","), "2,6,10", "快照补回历史两条，当前事件落一条");
    t.eq(users[2].text, "当前问题", "seq=10 的快照条目不重复消费");
    t.eq(infos.some((m) => m.includes("snapshotEvents") && m.includes("10 条")), true, "日志点名来源与条数");
    clearFlushTimers(engine);
  });
};

tests["R12 日志路径存在但读不出事件时，仍切换到宿主 snapshotEvents 快照回放"] = async (t) => {
  await withHome("r12", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "broken-log-snapshot";
    const logFile = writeLog(home, sid, oldEvents(), { dirName: sid });
    // 路径仍在日志索引里，但文件不是可解码的 zstd 帧（模拟临时权限/损坏/空帧）
    nodeFs.writeFileSync(logFile, Buffer.from("not-zstd-at-all", "utf8"));
    const ctx = makeCtx();
    const infos = [];
    ctx.logger.info = (m) => infos.push(String(m));
    const session = sessionStub(sid, 11);
    session.snapshotEvents = () => oldEvents();
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    await ctx.emitRaw("session/event", session, userMessageEvent(10, "当前问题"));
    const g = engine.graphs.get(sid);
    const users = nodeList(g).filter((n) => n.kind === "user");
    t.eq(users.map((n) => n.seq).join(","), "2,6,10", "日志读不出时快照补回历史，当前事件仍只落一次");
    t.eq(infos.some((m) => m.includes("snapshotEvents") && m.includes("10 条")), true, "日志来源切换要可见");
    clearFlushTimers(engine);
  });
};

tests["R13 日志只有文件头帧（okFrames>0 但无 seq 事件）时仍切 snapshotEvents，不误判历史已回放"] = async (t) => {
  await withHome("r13", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "header-only-snapshot";
    writeLog(home, sid, []); // 只有 zstd 文件头帧，没有任何 seq 事件
    const ctx = makeCtx();
    const infos = [];
    ctx.logger.info = (m) => infos.push(String(m));
    const session = sessionStub(sid, 11);
    session.snapshotEvents = () => oldEvents();
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    await ctx.emitRaw("session/event", session, userMessageEvent(10, "当前问题"));
    const g = engine.graphs.get(sid);
    const users = nodeList(g).filter((n) => n.kind === "user");
    t.eq(users.map((n) => n.seq).join(","), "2,6,10", "文件头帧不能压过可用快照；旧历史与当前事件都要在");
    t.eq(infos.some((m) => m.includes("snapshotEvents") && m.includes("10 条")), true, "必须记录实际按快照来源回放");
    clearFlushTimers(engine);
  });
};

tests["R14 首次恢复失败后新事件写图，重试仍补回缺失历史且不重复新事件"] = async (t) => {
  await withHome("r14", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "retry-after-new-event";
    const logFile = writeLog(home, sid, oldEvents(), { dirName: sid });
    nodeFs.writeFileSync(logFile, Buffer.from("not-zstd-at-all", "utf8"));
    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    const session = sessionStub(sid, 12);
    // 首次：日志不可读、宿主也无快照接口 ⇒ 暂不能确认历史，但当前事件仍正常落账。
    await ctx.emitRaw("session/event", session, userMessageEvent(10, "新事件一"));
    let g = engine.graphs.get(sid);
    t.eq(nodeList(g).filter((n) => n.kind === "user").map((n) => n.seq).join(","), "10", "当前新事件先落账");
    t.ok(Number(g.historyPending) > 0, "失败后写出的图必须保留待补标记");
    // 日志恢复可读：下一条事件触发重试，只补 seq < 原 cutoff 的旧历史，不重放 seq 10。
    writeLog(home, sid, oldEvents(), { dirName: sid });
    await ctx.emitRaw("session/event", sessionStub(sid, 13), userMessageEvent(11, "新事件二"));
    g = engine.graphs.get(sid);
    const users = nodeList(g).filter((n) => n.kind === "user");
    t.eq(users.map((n) => n.seq).join(","), "2,6,10,11", "缺失旧历史补回且新事件保持顺序、不重复");
    t.eq(g.historyPending, undefined, "恢复成功后清除待补标记");
    clearFlushTimers(engine);
  });
};

tests["R10 日志索引：按会话目录名精确建表，候选名去重且前缀不撞车"] = async (t) => {
  const { buildSessionLogIndex, sessionDirNameKeys } = await import("../src/rooms/zstd-log.mjs");
  await withHome("r10", async (home) => {
    const f1 = writeLog(home, "abc", oldEvents(), { dirName: "abc" });
    const f2 = writeLog(home, "abcd", oldEvents(), { dirName: "session-abcd" });
    const idx = buildSessionLogIndex(home);
    t.eq(idx.get("abc"), f1, "精确命中 abc 自己的日志");
    t.eq(idx.get("session-abcd"), f2, "老前缀写法也进索引");
    t.eq(idx.has("ab"), false, "前缀不能命中任何日志");
    t.eq(sessionDirNameKeys("abc").join(","), "abc,session-abc", "无前缀 id 的两代候选");
    t.eq(sessionDirNameKeys("session-abc").join(","), "session-abc,abc", "带前缀 id 也会试裸名且去重");
    t.eq(sessionDirNameKeys("").length, 0, "空 id 不给候选");
  });
};

tests["R11 回放两轮修改同一文件：路径集合相同也不合并状态节点（不丢 seq/goal）"] = async (t) => {
  await withHome("r11", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "same-file-two-turns";
    const toolCall = (seq, id) => ({
      type: "assistant/message",
      seq,
      data: {
        message: {
          id: `a-${id}`,
          role: "assistant",
          content: [
            { type: "text", text: `写同一文件 ${id}` },
            { type: "tool-call", id, name: "write", arguments: JSON.stringify({ file_path: "/tmp/same.js" }) },
          ],
        },
      },
    });
    const toolResult = (seq, id) => ({
      type: "tool/result",
      seq,
      data: {
        message: {
          id: `r-${id}`,
          role: "tool",
          toolCallId: id,
          source: { kind: "tool", callId: id },
          content: [{ type: "text", text: "ok" }],
          isError: false,
        },
      },
    });
    const events = [
      { seq: 1, type: "user/message", data: { id: "u1", role: "user", content: [{ type: "text", text: "第一轮" }], source: { kind: "prompt", rpcId: "r1" } } },
      toolCall(2, "c1"),
      toolResult(3, "c1"),
      { seq: 4, type: "step/end", data: { turn: 1, step: 1 } },
      { seq: 5, type: "user/message", data: { id: "u5", role: "user", content: [{ type: "text", text: "第二轮" }], source: { kind: "prompt", rpcId: "r5" } } },
      toolCall(6, "c2"),
      toolResult(7, "c2"),
      { seq: 8, type: "step/end", data: { turn: 2, step: 1 } },
    ];
    writeLog(home, sid, events);
    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    await ctx.emitRaw("session/event", sessionStub(sid, 9), userMessageEvent(9, "接管后"));
    const g = engine.graphs.get(sid);
    const agents = nodeList(g).filter((n) => n.kind === "agent");
    t.eq(agents.map((n) => n.seq).join(","), "4,8", "两轮各自保留自己的状态节点");
    t.eq(new Set(agents.map((n) => n.worldHash)).size, 2, "同路径集合也必须得到不同状态哈希");
    t.ok(agents.every((n) => n.worldHash !== "pending"), "合成哈希不能留 pending（否则下次 fold 会全部合并）");
    t.eq(agents.map((n) => n.goal).join("|").includes("写同一文件 c1"), true, "第一轮 goal 保留");
    t.eq(agents.map((n) => n.goal).join("|").includes("写同一文件 c2"), true, "第二轮 goal 保留");
    clearFlushTimers(engine);
  });
};
