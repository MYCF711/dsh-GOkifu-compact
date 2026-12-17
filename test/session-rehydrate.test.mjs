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
import { load as loadEngineRaw, makeCtx } from "./engine-harness.test.mjs";

export const tests = {};

/* ───────────────────────── 夹具 ───────────────────────── */

const activeEngineTrackers = [];
async function loadEngine() {
  const loaded = await loadEngineRaw();
  const Base = loaded.Engine;
  if (!Base.__gokifuTrackedEngine) {
    class TrackedEngine extends Base {
      constructor(...args) {
        super(...args);
        for (const tracker of activeEngineTrackers) tracker.add(this);
      }
    }
    TrackedEngine.__gokifuTrackedEngine = true;
    loaded.Engine = TrackedEngine;
  }
  return loaded;
}

function mkHome(label) {
  return nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), `gokifu-rehydrate-${label}-`));
}

async function withHome(label, fn) {
  const home = mkHome(label);
  const saved = process.env.DSH_HOME;
  const engines = new Set();
  activeEngineTrackers.push(engines);
  process.env.DSH_HOME = home;
  try {
    return await fn(home);
  } finally {
    activeEngineTrackers.pop();
    for (const engine of engines) clearFlushTimers(engine);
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
    t.eq(JSON.stringify(got.map((s) => (s === undefined ? null : s))), JSON.stringify([null, 0, 1, 2]), "流式完整读取必须交付文件头与全部有效事件");
    const wholeSeqs = whole.map((e) => (e.seq === undefined ? null : e.seq));
    t.eq(JSON.stringify(wholeSeqs), JSON.stringify([null, 0, 1, 2]), "整份读取直接断言 [null,0,1,2]");
    t.eq(whole.length, 4, "整份读取事件数 = 文件头 + 3 条有效事件");
    t.eq(stats.events, whole.length, "事件条数一致（文件头也算一条，坏行跳过）");
    t.eq(stats.events, 4, "流式统计 events === 4");
    t.eq(stats.badLines, 1, "坏行计数 badLines === 1");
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
    const loggedCurrent = userMessageEvent(10, "日志里已写入的旧版本正文");
    const current = userMessageEvent(10, "实时收到的接管后新问题");
    t.ok(loggedCurrent.data.content[0].text !== current.data.content[0].text, "日志事件与实时事件正文必须可区分");
    writeLog(home, sid, [...oldEvents(), loggedCurrent]);
    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    await ctx.emitRaw("session/event", sessionStub(sid, 11), current);
    const g = engine.graphs.get(sid);
    const users = nodeList(g).filter((n) => n.kind === "user");
    t.eq(users.map((n) => n.seq).join(","), "2,6,10", "当前事件只算一次（回放不管它，落账算一次）");
    t.eq(users[2].text, "实时收到的接管后新问题", "落在图上的是实时事件正文，不是日志里同 seq 的旧副本");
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

tests["R12 快照优先于本地日志；日志损坏仍用快照，快照失败才回退完整日志"] = async (t) => {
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
    let snapCalls = 0;
    session.snapshotEvents = () => {
      snapCalls += 1;
      return oldEvents();
    };
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    await ctx.emitRaw("session/event", session, userMessageEvent(10, "当前问题"));
    const g = engine.graphs.get(sid);
    const users = nodeList(g).filter((n) => n.kind === "user");
    t.eq(users.map((n) => n.seq).join(","), "2,6,10", "日志读不出时快照补回历史，当前事件仍只落一次");
    t.eq(snapCalls, 1, "可用快照只读取一次");
    t.eq(g.historyPending, undefined, "快照回放成功后清掉待补标记");
    t.eq(engine.runtime.get(sid).rehydrateRetryCount, undefined, "快照成功不消耗日志重试预算");
    t.eq(infos.some((m) => m.includes("部分损坏")), false, "快照优先时不应把损坏日志当成回放来源");
    t.eq(infos.some((m) => m.includes("snapshotEvents") && m.includes("10 条")), true, "日志来源切换要可见");
    clearFlushTimers(engine);

    // 快照与可用日志并存时：快照优先，本地日志里的不同内容不得进入图。
    const sidPreferred = "snapshot-preferred-over-log";
    writeLog(
      home,
      sidPreferred,
      [{ seq: 2, type: "user/message", data: { id: "ulog", role: "user", content: [{ type: "text", text: "日志历史不应被采用" }], source: { kind: "prompt", rpcId: "rlog" } } }],
      { dirName: sidPreferred },
    );
    const ctxPreferred = makeCtx();
    const sessionPreferred = sessionStub(sidPreferred, 11);
    let preferredSnapCalls = 0;
    sessionPreferred.snapshotEvents = () => {
      preferredSnapCalls += 1;
      return oldEvents();
    };
    const enginePreferred = new Engine(ctxPreferred, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    await ctxPreferred.emitRaw("session/event", sessionPreferred, userMessageEvent(10, "当前问题"));
    const gPreferred = enginePreferred.graphs.get(sidPreferred);
    const preferredUsers = nodeList(gPreferred).filter((n) => n.kind === "user");
    t.eq(preferredSnapCalls, 1, "快照优先：优先取宿主快照");
    t.eq(preferredUsers.map((n) => n.seq).join(","), "2,6,10", "快照优先：历史来自快照（2、6）而非日志的不同条目");
    t.eq(preferredUsers[0].text, "旧会话第一问：把构建跑通", "快照优先：日志里的不同文本不得进入图");
    clearFlushTimers(enginePreferred);

    // 快照接口失败时回退到完整本地日志。
    const sidFallback = "snapshot-fail-log-fallback";
    writeLog(home, sidFallback, oldEvents(), { dirName: sidFallback });
    const ctxFallback = makeCtx();
    const sessionFallback = sessionStub(sidFallback, 11);
    sessionFallback.snapshotEvents = () => { throw new Error("snapshot transient failure"); };
    const engineFallback = new Engine(ctxFallback, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    await ctxFallback.emitRaw("session/event", sessionFallback, userMessageEvent(10, "当前问题"));
    const gFallback = engineFallback.graphs.get(sidFallback);
    t.eq(
      nodeList(gFallback).filter((n) => n.kind === "user").map((n) => n.seq).join(","),
      "2,6,10",
      "快照失败回退到本地完整日志",
    );
    clearFlushTimers(engineFallback);
  });
};

tests["R13 快照非空时优先于仅文件头的日志；无快照时干净文件头日志确认为空历史"] = async (t) => {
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

    // 对照：没有非空快照时，只有文件头的干净日志仍会被实际读取并确认历史事件为 0，当前事件正常落账。
    const sidNoSnap = "header-only-no-snapshot";
    writeLog(home, sidNoSnap, []);
    const ctxNoSnap = makeCtx();
    const infosNoSnap = [];
    ctxNoSnap.logger.info = (m) => infosNoSnap.push(String(m));
    const engineNoSnap = new Engine(ctxNoSnap, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    await ctxNoSnap.emitRaw("session/event", sessionStub(sidNoSnap, 11), userMessageEvent(10, "当前问题"));
    const gNoSnap = engineNoSnap.graphs.get(sidNoSnap);
    const usersNoSnap = nodeList(gNoSnap).filter((n) => n.kind === "user");
    t.eq(usersNoSnap.map((n) => n.seq).join(","), "10", "文件头日志历史事件为 0，只落当前事件");
    t.eq(nodeList(gNoSnap).filter((n) => n.kind !== "user").length, 0, "不得从只有文件头的日志造历史节点");
    t.eq(gNoSnap.historyPending, undefined, "干净空日志可确认无历史并关闭待补");
    t.eq(engineNoSnap.runtime.get(sidNoSnap).rehydrated, true, "确认空历史后标记已回放");
    t.eq(infosNoSnap.some((m) => m.includes("snapshotEvents")), false, "无快照路径不应伪造 snapshotEvents 来源");
    clearFlushTimers(engineNoSnap);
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

tests["R15 重试回放保留当前事件流游标与未结算工具步骤"] = async (t) => {
  await withHome("r15", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "retry-preserve-cursor";
    const logFile = writeLog(home, sid, oldEvents(), { dirName: sid });
    nodeFs.writeFileSync(logFile, Buffer.from("not-zstd-at-all", "utf8"));
    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    const session = sessionStub(sid, 20);
    await ctx.emitRaw("session/event", session, userMessageEvent(10, "当前问题一"));
    await ctx.emitRaw("session/event", session, {
      type: "assistant/message",
      seq: 11,
      data: {
        message: {
          id: "a-current-c3",
          role: "assistant",
          content: [
            { type: "text", text: "处理当前文件" },
            {
              type: "tool-call",
              id: "c3",
              name: "write",
              arguments: JSON.stringify({ file_path: "/tmp/current-only.js", content: "current" }),
            },
          ],
          source: { kind: "model", provider: "p", model: "m" },
        },
      },
    });
    let g = engine.graphs.get(sid);
    const st = engine.runtime.get(sid);
    t.eq(st.lastNodeId, nodeList(g).find((n) => n.kind === "user" && n.seq === 10)?.id, "失败后当前用户消息是当前游标");
    const pendingEdgeId = st.pendingEdges.get("c3");
    t.ok(pendingEdgeId !== undefined, "当前未结算工具调用已挂在待结算表");
    const pendingEdge = g.edges[pendingEdgeId];
    t.eq(pendingEdge?.to, null, "当前未结算边在 step/end 前不得指向任何历史节点");
    const beforeCursor = st.lastNodeId;
    const beforeTouched = [...st.touched];
    const beforeStepEdges = [...(st.stepEdges ?? [])];
    t.ok(beforeTouched.includes("/tmp/current-only.js"), "当前步骤的触碰路径在运行时状态里");

    writeLog(home, sid, oldEvents(), { dirName: sid });
    await ctx.emitRaw("session/event", session, {
      type: "tool/result",
      seq: 12,
      data: {
        message: {
          id: "r-current-c3",
          role: "tool",
          toolCallId: "c3",
          source: { kind: "tool", callId: "c3" },
          content: [{ type: "text", text: "ok\n[exit code: 0]" }],
          isError: false,
        },
      },
    });
    g = engine.graphs.get(sid);
    t.eq(nodeList(g).filter((n) => n.kind === "user").map((n) => n.seq).join(","), "2,6,10", "重试补回旧历史且不重复当前用户消息");
    t.eq(st.pendingEdges.has("c3"), false, "重试回放不能清掉当前未结算步骤，结果事件应正常结算");
    t.eq(g.edges[pendingEdgeId]?.evidence?.end, 12, "当前工具调用的边由结果事件结算");
    t.eq(g.edges[pendingEdgeId]?.to, null, "回放后重新读取当前图当前边：历史 step/end 不得把当前工具调用边目标改为历史节点");
    t.eq(pendingEdge?.to, null, "历史 step/end 不得把当前工具调用边的目标改写为历史节点");
    t.eq(st.lastNodeId, beforeCursor, "重试回放不得把当前事件流游标退回历史节点");
    t.eq(st.lastAssistantText, "处理当前文件", "当前步骤的意图文本保留");
    t.eq(st.lastStepSeq, 11, "当前步骤边界 seq 保留");
    t.eq((st.stepEdges ?? []).join(","), beforeStepEdges.join(","), "未结算步骤边集保留");
    t.eq(st.touched.join("|"), beforeTouched.join("|"), "当前触碰集合不被历史回放污染或覆盖");
    clearFlushTimers(engine);
  });
};

tests["R16 historyPending 随增量 delta 落盘并在进程重载后继续指导补历史"] = async (t) => {
  await withHome("r16", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "delta-history-pending";
    const root = nodePath.join(home, "chess-context");
    const logFile = writeLog(home, sid, oldEvents(), { dirName: sid });
    nodeFs.writeFileSync(logFile, Buffer.from("not-zstd-at-all", "utf8"));
    // 已有空基线：之后的节点变化只写 delta（不会重新写 full baseline）。
    const store = createPersistStore({ root });
    const g0 = createGraph({ sessionId: sid, cwd: home });
    t.eq(store.flush({ id: sid, cwd: home }, g0, { full: true }).ok, true, "前置：空基线落盘成功");

    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: root, auto: false });
    const session = sessionStub(sid, 10);
    await ctx.emitRaw("session/event", session, userMessageEvent(10, "新事件一"));
    let g = engine.graphs.get(sid);
    t.eq(g.historyPending, 10, "首次恢复失败标记待补 cutoff");
    t.eq(engine.runtime.get(sid).rehydrateRetryCount, 1, "无 magic 的垃圾日志也计入重试预算");
    const flushed = engine.persist.flush({ id: sid, cwd: home }, g, {});
    t.eq(flushed.ok, true, `落盘应成功：${JSON.stringify(flushed)}`);
    const paths = sessionPaths(root, sid);
    // ★ A1：待补截止点必须写入全量基线（不能只落 delta；旧版回滚不应用 delta 里的 historyPending）。
    t.includes(nodeFs.readFileSync(paths.graphFile, "utf8"), "\"historyPending\": 10", "全量基线必须带待补标记");
    if (nodeFs.existsSync(paths.deltaFile)) {
      t.eq(nodeFs.readFileSync(paths.deltaFile, "utf8").includes("historyPending"), false, "待补标记不得只存在于 delta");
    }
    clearFlushTimers(engine);

    // 模拟进程退出后重新加载：仍是同一条损坏日志，标记还在 ⇒ 失败时继续保留。
    const ctx2 = makeCtx();
    const engine2 = new Engine(ctx2, { graphDir: root, auto: false });
    await ctx2.emitRaw("session/event", sessionStub(sid, 11), userMessageEvent(11, "新事件二"));
    let g2 = engine2.graphs.get(sid);
    t.eq(g2.historyPending, 10, "重载后从全量基线恢复待补标记");
    t.eq(nodeList(g2).filter((n) => n.kind === "user").map((n) => n.seq).join(","), "10,11", "失败期间新增节点都保留");

    writeLog(home, sid, oldEvents(), { dirName: sid });
    await ctx2.emitRaw("session/event", sessionStub(sid, 12), userMessageEvent(12, "新事件三"));
    g2 = engine2.graphs.get(sid);
    t.eq(nodeList(g2).filter((n) => n.kind === "user").map((n) => n.seq).join(","), "2,6,10,11,12", "日志恢复后补齐旧历史，当前事件顺序不乱");
    t.eq(g2.historyPending, undefined, "成功后清除待补标记");
    const disk = JSON.parse(nodeFs.readFileSync(paths.graphFile, "utf8"));
    t.eq(disk.historyPending, undefined, "full baseline 落地后磁盘也不再带待补标记");
    clearFlushTimers(engine2);
  });
  // 历史待补时写入首个 live step/end：边界随图持久化，重启并修复日志后补回的未结束工具边
  // 必须挂到这个首个 live 边界节点，而不是重启后新建的节点。
  await withHome("r16-first-live-boundary", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "first-live-boundary";
    const root = nodePath.join(home, "chess-context");
    const logFile = writeLog(home, sid, oldEvents().slice(0, 8), { dirName: sid });
    nodeFs.writeFileSync(logFile, Buffer.from("not-zstd-at-all", "utf8"));
    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: root, auto: false });
    const session = sessionStub(sid, 8);
    // seq8 是首个 live step/end：历史缺失时没有实时工具边，但边界必须被记录。
    await ctx.emitRaw("session/event", session, { type: "step/end", seq: 8, data: { turn: 1, step: 2 } });
    let g = engine.graphs.get(sid);
    t.eq(g.historyPending, 8, "待补 cutoff 固定为首个 live 事件");
    t.eq(g.historyBoundary?.seq, 8, "首个 live step/end 边界写入图基线");
    const flushed = engine.persist.flush({ id: sid, cwd: home }, g, {});
    t.eq(flushed.ok, true, `边界基线落盘应成功：${JSON.stringify(flushed)}`);
    clearFlushTimers(engine);

    const ctx2 = makeCtx();
    const engine2 = new Engine(ctx2, { graphDir: root, auto: false });
    writeLog(home, sid, oldEvents().slice(0, 8), { dirName: sid });
    await ctx2.emitRaw("session/event", sessionStub(sid, 9), userMessageEvent(9, "修复后继续"));
    g = engine2.graphs.get(sid);
    const liveBoundaryNode = nodeList(g).find((n) => n.kind === "agent" && Number(n.seq) === 8);
    t.ok(liveBoundaryNode?.id !== undefined, "重启后修复日志应建出首个 live 边界节点 seq8");
    const historicalCallEdges = Object.values(g.edges ?? {}).filter((edge) => edge?.evidence?.start === 7);
    t.eq(historicalCallEdges.length, 1, "补回的未结束历史工具边只应有一条");
    t.eq(historicalCallEdges[0].to, liveBoundaryNode?.id, "补回的未结束工具边必须指回首个 live 边界节点");
    const laterAgentNodes = nodeList(g).filter((n) => n.kind === "agent" && Number(n.seq) > 8);
    t.eq(laterAgentNodes.length, 0, "不得另建重启后的新节点来接管历史未结束工具边");
    t.eq(g.historyPending, undefined, "日志补全后关闭待补闸门");
    t.eq(g.historyBoundary, undefined, "完整恢复后清除边界记录");
    clearFlushTimers(engine2);
  });
};

tests["R17 重试补入更早历史后根用户引用按历史顺序重建，与首次按序回放一致"] = async (t) => {
  await withHome("r17", async (home) => {
    const { Engine } = await loadEngine();
    const root = nodePath.join(home, "chess-context");
    const freshSid = "root-fresh";
    writeLog(home, freshSid, oldEvents());
    const ctx1 = makeCtx();
    const engine1 = new Engine(ctx1, { graphDir: root, auto: false });
    await ctx1.emitRaw("session/event", sessionStub(freshSid, 10), userMessageEvent(10, "当前问题"));
    const freshG = engine1.graphs.get(freshSid);
    const freshRoot = freshG.nodes[freshG.rootUserNodeIds?.[0]];
    t.eq(freshRoot?.seq, 2, "首次按序回放的根引用指向最早历史用户消息");

    const sid = "root-retry";
    const logFile = writeLog(home, sid, oldEvents(), { dirName: sid });
    nodeFs.writeFileSync(logFile, Buffer.from("not-zstd-at-all", "utf8"));
    const ctx2 = makeCtx();
    const engine2 = new Engine(ctx2, { graphDir: root, auto: false });
    await ctx2.emitRaw("session/event", sessionStub(sid, 10), userMessageEvent(10, "当前问题"));
    let g = engine2.graphs.get(sid);
    t.eq(g.nodes[g.rootUserNodeIds?.[0]]?.seq, 10, "失败先落账时根引用暂时指向当前用户消息");
    writeLog(home, sid, oldEvents(), { dirName: sid });
    await ctx2.emitRaw("session/event", sessionStub(sid, 11), userMessageEvent(11, "后续问题"));
    g = engine2.graphs.get(sid);
    t.eq(g.rootUserNodeIds.length, 1, "根引用只指向一个起始用户节点");
    t.eq(g.nodes[g.rootUserNodeIds[0]]?.seq, freshRoot.seq, "补入更早历史后根引用与首次按序回放一致");
    const retryFirstThree = nodeList(g).filter((n) => n.kind === "user").slice(0, 3).map((n) => n.seq).join(",");
    t.eq(retryFirstThree, "2,6,10", "恢复后的节点顺序仍按 seq 排序");
    clearFlushTimers(engine1);
    clearFlushTimers(engine2);
  });
};

tests["R18 部分损坏日志保留待补标记、不重复回放，修复后补齐并限流重试"] = async (t) => {
  await withHome("r18", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "partial-corrupt-log";
    const dir = nodePath.join(home, "sessions", "--proj--", `session-${sid}`);
    nodeFs.mkdirSync(dir, { recursive: true });
    const logFile = nodePath.join(dir, "session.v4.jsonl.zstd");
    const old = oldEvents();
    const header = Buffer.from(`${JSON.stringify({ type: "session", version: 4, id: `session-${sid}`, cwd: "/tmp/fixture" })}\n`);
    const frameOf = (event) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`));
    const badFrame = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3, 4, 5]);
    // seq2 与 seq3..5、seq7..9 可解，seq6（第二条历史用户消息）所在帧损坏。
    nodeFs.writeFileSync(
      logFile,
      Buffer.concat([
        zlib.zstdCompressSync(header),
        frameOf(old[2]),
        frameOf(old[3]),
        frameOf(old[4]),
        frameOf(old[5]),
        badFrame,
        frameOf(old[7]),
        frameOf(old[8]),
        frameOf(old[9]),
      ]),
    );
    const ctx = makeCtx();
    const infos = [];
    ctx.logger.info = (m) => infos.push(String(m));
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    const session = sessionStub(sid, 10);
    await ctx.emitRaw("session/event", session, userMessageEvent(10, "当前问题"));
    let g = engine.graphs.get(sid);
    const st = engine.runtime.get(sid);
    t.eq(nodeList(g).filter((n) => n.kind === "user").map((n) => n.seq).join(","), "2,10", "可解帧先收编，当前事件正常落账");
    const seq7EdgeBefore = Object.entries(g.edges ?? {}).find(([, edge]) => edge?.evidence?.start === 7);
    t.ok(seq7EdgeBefore?.[0] !== undefined, "损坏日志里 seq7 的 tool-call 边已从可解帧落地");
    const seq7EdgeIdBefore = seq7EdgeBefore?.[0];
    t.eq(g.historyPending, 10, "有坏帧时不得关闭补历史闸门");
    t.eq(st.rehydratePending, true, "运行时也保持待补");
    t.eq(st.rehydrateRetryCount, 1, "记录一次损坏日志扫描");
    t.ok(infos.some((m) => m.includes("部分损坏")), "日志说明部分损坏与保留待补");

    // 在下一次完整基线前继续来事件：仍重复扫描损坏日志时已有 seq2 不得重复建用户节点。
    await ctx.emitRaw("session/event", sessionStub(sid, 11), userMessageEvent(11, "当前问题二"));
    g = engine.graphs.get(sid);
    t.eq(nodeList(g).filter((n) => n.kind === "user").map((n) => n.seq).join(","), "2,10,11", "重试回放不重复建已有历史节点");
    t.eq(st.rehydrateRetryCount, 2, "损坏日志再次扫描计数");

    // 达到窗口内 3 次后，下一个事件不再整扫日志，待补标记仍在。
    await ctx.emitRaw("session/event", sessionStub(sid, 12), userMessageEvent(12, "当前问题三"));
    const usersAfterThird = nodeList(engine.graphs.get(sid)).filter((n) => n.kind === "user").map((n) => n.seq).join(",");
    t.eq(st.rehydrateRetryCount, 3, "第三次损坏扫描计数到上限");
    const originalReadFileSync = nodeFs.readFileSync;
    let logReadsDuringFourth = 0;
    nodeFs.readFileSync = function countedReadFileSync(file, ...args) {
      if (String(file) === logFile) logReadsDuringFourth += 1;
      return originalReadFileSync.call(this, file, ...args);
    };
    try {
      await ctx.emitRaw("session/event", sessionStub(sid, 13), userMessageEvent(13, "当前问题四"));
    } finally {
      nodeFs.readFileSync = originalReadFileSync;
    }
    t.eq(logReadsDuringFourth, 0, "第四次事件不得再读取损坏日志");
    t.eq(st.rehydrateRetryCount, 3, "窗口内达到上限后不再重复整扫");
    t.eq(engine.graphs.get(sid).historyPending, 10, "限流期间仍保留待补标记");
    t.eq(
      nodeList(engine.graphs.get(sid)).filter((n) => n.kind === "user").map((n) => n.seq).join(","),
      `${usersAfterThird},13`,
      "限流不影响当前事件正常落账",
    );

    // 修复日志并让重试窗口滚动后，下一次事件补齐完整历史且清掉待补标记。
    writeLog(home, sid, oldEvents());
    st.rehydrateRetryWindowAt = Date.now() - 6 * 60_000;
    await ctx.emitRaw("session/event", sessionStub(sid, 14), userMessageEvent(14, "当前问题五"));
    g = engine.graphs.get(sid);
    t.eq(
      nodeList(g).filter((n) => n.kind === "user").map((n) => n.seq).join(","),
      "2,6,10,11,12,13,14",
      "日志修复后补齐缺失历史，已有节点不重复且顺序正确",
    );
    t.eq(g.historyPending, undefined, "完整解码后才清除待补标记");
    t.eq(st.rehydratePending, false, "运行时闸门关闭");
    t.eq(st.rehydrateRetryCount, undefined, "成功后清空重试预算");
    const seq7EdgeIdsAfter = Object.entries(g.edges ?? {})
      .filter(([, edge]) => edge?.evidence?.start === 7)
      .map(([edgeId]) => edgeId);
    t.eq(seq7EdgeIdsAfter, [seq7EdgeIdBefore], "补回 seq6 后 seq7 工具边 ID 列表只能包含原边 ID（不得重复建边或换 ID）");
    const seq6User = nodeList(g).find((n) => n.kind === "user" && n.seq === 6);
    t.ok(seq6User?.id !== undefined, "补回的 seq6 用户节点存在");
    t.eq(g.edges[seq7EdgeIdBefore]?.from, seq6User?.id, "补回 seq6 后 seq7 工具边 from 指向 seq6 用户节点");
    clearFlushTimers(engine);
  });
};

tests["R19 快照回放重试同样保留当前事件流游标与未结算步骤"] = async (t) => {
  await withHome("r19", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "snapshot-retry-cursor";
    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    const session = sessionStub(sid, 20);
    let snapshotReady = false;
    session.snapshotEvents = () => {
      if (!snapshotReady) throw new Error("transient snapshot error");
      return oldEvents();
    };
    await ctx.emitRaw("session/event", session, userMessageEvent(10, "当前问题一"));
    await ctx.emitRaw("session/event", session, {
      type: "assistant/message",
      seq: 11,
      data: {
        message: {
          id: "a-snap-c3",
          role: "assistant",
          content: [
            { type: "text", text: "快照重试前步骤" },
            { type: "tool-call", id: "c3", name: "write", arguments: JSON.stringify({ file_path: "/tmp/snapshot-current.js", content: "x" }) },
          ],
          source: { kind: "model", provider: "p", model: "m" },
        },
      },
    });
    const g = engine.graphs.get(sid);
    const st = engine.runtime.get(sid);
    const pendingEdgeId = st.pendingEdges.get("c3");
    const beforeCursor = st.lastNodeId;
    const beforeTouched = [...st.touched];
    t.ok(pendingEdgeId !== undefined, "当前步骤待结算边存在");
    const pendingEdge = g.edges[pendingEdgeId];
    t.eq(pendingEdge?.to, null, "快照重试前当前未结算边没有历史目标");
    snapshotReady = true;
    await ctx.emitRaw("session/event", session, {
      type: "tool/result",
      seq: 12,
      data: {
        message: {
          id: "r-snap-c3",
          role: "tool",
          toolCallId: "c3",
          source: { kind: "tool", callId: "c3" },
          content: [{ type: "text", text: "ok\n[exit code: 0]" }],
          isError: false,
        },
      },
    });
    const gAfter = engine.graphs.get(sid);
    t.eq(nodeList(gAfter).filter((n) => n.kind === "user").map((n) => n.seq).join(","), "2,6,10", "快照重试补回旧历史且不重复当前事件");
    t.eq(gAfter.edges[pendingEdgeId]?.evidence?.end, 12, "当前待结算边由结果事件正常结算");
    t.eq(gAfter.edges[pendingEdgeId]?.to, null, "快照重试后从 engine.graphs 重新取当前图当前边：to 必须仍为 null");
    t.eq(pendingEdge?.to, null, "快照重试的历史 step/end 不得污染当前工具调用边目标");
    t.eq(st.lastNodeId, beforeCursor, "快照回放重试同样不得覆盖当前游标");
    t.eq(st.touched.join("|"), beforeTouched.join("|"), "快照回放重试不污染当前触碰集合");
    clearFlushTimers(engine);
  });
};

tests["R20 部分损坏重试后补回缺失 tool/result：复用已有边结算，不重复建节点/边"] = async (t) => {
  await withHome("r20", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "missing-tool-result-reuse";
    const dir = nodePath.join(home, "sessions", "--proj--", `session-${sid}`);
    nodeFs.mkdirSync(dir, { recursive: true });
    const logFile = nodePath.join(dir, "session.v4.jsonl.zstd");
    const header = { type: "session", version: 4, id: `session-${sid}`, cwd: "/tmp/fixture" };
    const partial = [header, ...oldEvents().filter((e) => e.seq !== 4)];
    const partialFrames = partial.map((e) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(e)}\n`, "utf8")));
    // 夹一帧损坏字节，让首次回放只完成前半份历史并保留待补闸门。
    partialFrames.push(Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3, 4]));
    nodeFs.writeFileSync(logFile, Buffer.concat(partialFrames));
    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    const session = sessionStub(sid, 20);
    await ctx.emitRaw("session/event", session, userMessageEvent(10, "当前问题"));
    let g = engine.graphs.get(sid);
    let st = engine.runtime.get(sid);
    t.ok(Number(g.historyPending) > 0, "损坏日志保留待补标记");
    const edgeIdsBefore = Object.keys(g.edges).filter((id) => Number(g.edges[id]?.evidence?.start) === 3);
    t.eq(edgeIdsBefore.length, 1, "c1 已有唯一工具调用边");
    const edgeId = edgeIdsBefore[0];
    const agentSeq5 = nodeList(g).find((n) => n.kind === "agent" && n.seq === 5);
    t.ok(agentSeq5 !== undefined, "已有历史 step/end 节点");
    t.eq(g.edges[edgeId].to, agentSeq5.id, "首次部分回放时 c1 已指向已有 step/end 节点");
    t.eq(g.edges[edgeId].result, "unverified", "缺 tool/result 时先由 step/end 判 unverified");

    writeLog(home, sid, oldEvents(), { dirName: `session-${sid}` });
    await ctx.emitRaw("session/event", sessionStub(sid, 21), userMessageEvent(11, "修复后的新问题"));
    g = engine.graphs.get(sid);
    st = engine.runtime.get(sid);
    t.eq(g.historyPending, undefined, "日志干净后关闭待补闸门");
    const edgeIdsAfter = Object.keys(g.edges).filter((id) => Number(g.edges[id]?.evidence?.start) === 3);
    t.eq(edgeIdsAfter.join(","), edgeId, "补回结果复用原边，不重复建边");
    t.eq(g.edges[edgeId].evidence?.end, 4, "缺失的 tool/result 事件 seq=4 已结算到原边");
    t.eq(g.edges[edgeId].result, "success", "补回结果后边结果由 unverified 更新为 success");
    t.eq(g.edges[edgeId].to, agentSeq5.id, "历史 step/end 仍把边指向原 step 节点");
    const agentsSeq5 = nodeList(g).filter((n) => n.kind === "agent" && n.seq === 5);
    t.eq(agentsSeq5.length, 1, "历史 step/end 节点不重复创建");
    t.eq(st.pendingEdges.size, 0, "重试结束后历史 pending 不残留");
    clearFlushTimers(engine);
  });
};

tests["R21 historyPending 全量落盘失败：后续普通 flush 自动升级 full 直到提交成功"] = async (t) => {
  await withHome("r21", async (home) => {
    const { Engine } = await loadEngine();
    const root = nodePath.join(home, "chess-context");
    const sid = "full-flush-retry";
    const logFile = writeLog(home, sid, oldEvents(), { dirName: `session-${sid}` });
    nodeFs.writeFileSync(logFile, Buffer.from("not-zstd-at-all", "utf8"));
    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: root, auto: false });
    const session = sessionStub(sid, 20);
    await ctx.emitRaw("session/event", session, userMessageEvent(10, "先失败"));
    t.ok(Number(engine.graphs.get(sid).historyPending) > 0, "首次失败留下待补标记");

    writeLog(home, sid, oldEvents(), { dirName: `session-${sid}` });
    const realFlush = engine.persist.flush.bind(engine.persist);
    const calls = [];
    let failNextFull = true;
    engine.persist.flush = (target, graph, opts = {}) => {
      calls.push({ full: opts.full === true, historyPending: graph.historyPending });
      if (opts.full === true && failNextFull) {
        failNextFull = false;
        return { ok: false, error: "injected full flush failure" };
      }
      return realFlush(target, graph, opts);
    };
    await ctx.emitRaw("session/event", sessionStub(sid, 21), userMessageEvent(11, "恢复后"));
    t.eq(calls[0]?.full, true, "补回历史后首次尝试必须是 full（清除 historyPending / 重排 order）");
    t.eq(engine.fullFlushPending.has(sid), true, "full 失败后登记待提交 full");
    const g = engine.graphs.get(sid);
    t.eq(g.historyPending, undefined, "内存图已清理待补标记");

    await new Promise((resolve) => setTimeout(resolve, 1350));
    const fullCalls = calls.filter((c) => c.full === true);
    t.eq(fullCalls.length, 2, "普通 debounce flush 必须自动升级为 full 并重试");
    t.eq(engine.fullFlushPending.has(sid), false, "full 成功后清空待提交标记");
    const disk = JSON.parse(nodeFs.readFileSync(sessionPaths(root, sid).graphFile, "utf8"));
    t.eq(disk.historyPending, undefined, "磁盘基线也不带待补标记");
    const diskUserSeqs = disk.order.map((id) => disk.nodes?.[id]).filter((n) => n?.kind === "user").map((n) => n.seq).join(",");
    t.eq(diskUserSeqs, "2,6,10,11", "磁盘基线 order 中用户节点 seq 顺序为 [2,6,10,11]");
    t.ok(disk.order.some((id) => disk.nodes?.[id]?.seq === 11), "新事件节点随全量基线落盘");
    clearFlushTimers(engine);
  });
};

tests["R22 日志索引缓存未命中时强制重扫：缓存建立后新落盘的会话日志仍能被接管"] = async (t) => {
  await withHome("r22", async (home) => {
    const { Engine } = await loadEngine();
    const root = nodePath.join(home, "chess-context");
    writeLog(home, "cache-a", [userMessageEvent(1, "A 历史")], { dirName: "session-cache-a" });
    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: root, auto: false });
    const a = sessionStub("cache-a", 2);
    await ctx.emitRaw("session/event", a, userMessageEvent(2, "A 当前"));
    t.eq(nodeList(engine.graphs.get("cache-a")).filter((n) => n.kind === "user").map((n) => n.seq).join(","), "1,2", "A 建立索引缓存");
    // 索引缓存建立后才写 B 的日志（旧宿主没有 snapshotEvents）。
    writeLog(home, "cache-b", [
      userMessageEvent(1, "B 历史"),
      { seq: 2, type: "system/message", data: {} },
      { seq: 3, type: "system/message", data: {} },
      { seq: 4, type: "system/message", data: {} },
    ], { dirName: "session-cache-b" });
    const b = sessionStub("cache-b", 5);
    await ctx.emitRaw("session/event", b, userMessageEvent(5, "B 当前"));
    const gb = engine.graphs.get("cache-b");
    t.eq(nodeList(gb).filter((n) => n.kind === "user").map((n) => n.seq).join(","), "1,5", "缓存未命中后强制重扫并补回 B 的历史");
    t.eq(gb.historyPending, undefined, "B 不属于待补状态");
    clearFlushTimers(engine);
  });
};

tests["R23 读取失败计入重试预算；替换为干净空日志后确认空历史并清零预算"] = async (t) => {
  await withHome("r23", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "read-error-budget";
    const logFile = writeLog(home, sid, oldEvents(), { dirName: `session-${sid}` });
    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    const session = sessionStub(sid, 20);
    const originalRead = nodeFs.readFileSync;
    nodeFs.readFileSync = function injectedRead(file, ...args) {
      if (String(file) === logFile) {
        const error = new Error("injected EIO");
        error.code = "EIO";
        throw error;
      }
      return originalRead.call(this, file, ...args);
    };
    try {
      await ctx.emitRaw("session/event", session, userMessageEvent(10, "读失败时"));
    } finally {
      nodeFs.readFileSync = originalRead;
    }
    let g = engine.graphs.get(sid);
    let st = engine.runtime.get(sid);
    t.ok(Number(g.historyPending) > 0, "日志读取失败不能确认空历史");
    t.eq(st.rehydrateRetryCount, 1, "读取失败计入一次重试预算");
    t.eq(st.rehydratePending, true, "运行时保持待补");

    nodeFs.writeFileSync(logFile, Buffer.alloc(0));
    await ctx.emitRaw("session/event", sessionStub(sid, 21), userMessageEvent(11, "空日志后"));
    g = engine.graphs.get(sid);
    st = engine.runtime.get(sid);
    t.eq(g.historyPending, undefined, "干净的空日志确认历史为空并关闭待补闸门");
    t.eq(st.rehydrated, true, "确认空历史后标记已恢复");
    t.eq(st.rehydrateRetryCount, undefined, "成功确认后清零重试预算");
    t.eq(nodeList(g).filter((n) => n.kind === "user").map((n) => n.seq).join(","), "10,11", "空历史期间当前事件正常保留");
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

function writePartialLogWithCorruptTail(home, sid, header, events) {
  const dir = nodePath.join(home, "sessions", "--proj--", `session-${sid}`);
  nodeFs.mkdirSync(dir, { recursive: true });
  const logFile = nodePath.join(dir, "session.v4.jsonl.zstd");
  const lines = [JSON.stringify(header), ...events.map((e) => JSON.stringify(e))];
  const frames = lines.map((line) => zlib.zstdCompressSync(Buffer.from(`${line}\n`, "utf8")));
  frames.push(Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 9, 8, 7, 6]));
  nodeFs.writeFileSync(logFile, Buffer.concat(frames));
  return logFile;
}

function noopToolCall(seq, id, text) {
  return {
    type: "assistant/message",
    seq,
    data: {
      message: {
        id: `a-${id}`,
        role: "assistant",
        content: [
          { type: "text", text: text ?? "试一下不可见命令。" },
          { type: "tool-call", id, name: "bash", arguments: JSON.stringify({ command: "true" }) },
        ],
        source: { kind: "model", provider: "p", model: "m" },
      },
    },
  };
}

function noopToolResult(seq, id) {
  return {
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
  };
}

tests["R24 部分回放重试的状态哈希绑定事件 seq：缺 seq3 修复后 seq3/seq7 不合并"] = async (t) => {
  await withHome("r24", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "replay-seq-hash";
    const header = { type: "session", version: 4, id: `session-${sid}`, cwd: "/tmp/fixture" };
    const full = [
      userMessageEvent(0, "第一问"),
      noopToolCall(1, "c1"),
      noopToolResult(2, "c1"),
      { seq: 3, type: "step/end", data: { turn: 1, step: 1 } },
      userMessageEvent(4, "第二问"),
      noopToolCall(5, "c2"),
      noopToolResult(6, "c2"),
      { seq: 7, type: "step/end", data: { turn: 2, step: 1 } },
      { seq: 8, type: "turn/end", data: {} },
    ];
    const partial = full.filter((e) => e.seq !== 3);
    writePartialLogWithCorruptTail(home, sid, header, partial);
    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    const session = sessionStub(sid, 10);
    await ctx.emitRaw("session/event", session, userMessageEvent(9, "当前问题"));
    let g = engine.graphs.get(sid);
    t.ok(Number(g.historyPending) > 0, "首次部分回放保留待补标记");
    t.eq(nodeList(g).filter((n) => n.kind === "agent").map((n) => n.seq).join(","), "7", "首次回放只有 seq7 状态");

    writeLog(home, sid, full, { dirName: `session-${sid}` });
    await ctx.emitRaw("session/event", sessionStub(sid, 11), userMessageEvent(10, "修复后"));
    g = engine.graphs.get(sid);
    const agents = nodeList(g).filter((n) => n.kind === "agent");
    t.eq(agents.map((n) => n.seq).sort((a, b) => a - b).join(","), "3,7", "修复补回 seq3 后状态节点不得与 seq7 合并");
    const node3 = agents.find((n) => n.seq === 3);
    const node7 = agents.find((n) => n.seq === 7);
    t.ok(node3 && node7 && node3.id !== node7.id, "seq3/seq7 是两个独立状态节点");
    const c1 = Object.values(g.edges).find((e) => e.evidence?.start === 1);
    const c2 = Object.values(g.edges).find((e) => e.evidence?.start === 5);
    t.eq(c1?.to, node3?.id, "第一轮工具边指向补回的 seq3 状态");
    t.eq(c2?.to, node7?.id, "第二轮工具边仍指向 seq7 状态");
    t.eq(g.historyPending, undefined, "完整日志重试后关闭待补");
    clearFlushTimers(engine);
  });
};

tests["R25 重试补回更早用户消息：复用已有工具边但更新 from，保留边 id 与结算结果"] = async (t) => {
  await withHome("r25", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "replay-reuse-edge-from";
    const header = { type: "session", version: 4, id: `session-${sid}`, cwd: "/tmp/fixture" };
    const full = [
      { seq: 0, type: "permission/preset", data: { preset: "workspace-write" } },
      userMessageEvent(2, "更早的第一问"),
      noopToolCall(3, "c1"),
      noopToolResult(4, "c1"),
      { seq: 5, type: "step/end", data: { turn: 1, step: 1 } },
      { seq: 6, type: "system/message", data: {} },
      { seq: 7, type: "system/message", data: {} },
      { seq: 8, type: "turn/end", data: {} },
    ];
    const partial = full.filter((e) => e.seq !== 2);
    writePartialLogWithCorruptTail(home, sid, header, partial);
    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    const session = sessionStub(sid, 10);
    await ctx.emitRaw("session/event", session, userMessageEvent(9, "当前问题"));
    let g = engine.graphs.get(sid);
    const edgesBefore = Object.values(g.edges).filter((e) => e.evidence?.start === 3);
    t.eq(edgesBefore.length, 1, "首次部分回放已建唯一工具边");
    const edgeId = edgesBefore[0].id;
    t.eq(edgesBefore[0].from, null, "缺更早用户消息时边起点为空");
    t.eq(edgesBefore[0].result, "success", "工具结果已结算");

    writeLog(home, sid, full, { dirName: `session-${sid}` });
    await ctx.emitRaw("session/event", sessionStub(sid, 11), userMessageEvent(10, "修复后"));
    g = engine.graphs.get(sid);
    const user2 = nodeList(g).find((n) => n.kind === "user" && n.seq === 2);
    t.ok(user2 !== undefined, "补回 seq2 用户节点");
    const edgesAfter = Object.values(g.edges).filter((e) => e.evidence?.start === 3);
    t.eq(edgesAfter.length, 1, "不重复建边");
    t.eq(edgesAfter[0].id, edgeId, "复用原边 id");
    t.eq(edgesAfter[0].result, "success", "保留原结算结果");
    t.eq(edgesAfter[0].from, user2.id, "复用边起点更新为补回的用户节点");
    t.eq(g.historyPending, undefined, "关闭待补标记");
    clearFlushTimers(engine);
  });
};

tests["R26 重试预算耗尽：下一条事件不扫描 sessions/、不调用 snapshotEvents"] = async (t) => {
  await withHome("r26", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "retry-budget-exhausted";
    const logFile = writeLog(home, sid, oldEvents(), { dirName: `session-${sid}` });
    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    const session = sessionStub(sid, 20);
    const originalRead = nodeFs.readFileSync;
    nodeFs.readFileSync = function injectedRead(file, ...args) {
      if (String(file) === logFile) {
        const error = new Error("injected EIO");
        error.code = "EIO";
        throw error;
      }
      return originalRead.call(this, file, ...args);
    };
    try {
      for (let seq = 10; seq < 13; seq += 1) {
        await ctx.emitRaw("session/event", session, userMessageEvent(seq, `失败第 ${seq} 次`));
      }
    } finally {
      nodeFs.readFileSync = originalRead;
    }
    let st = engine.runtime.get(sid);
    t.eq(st.rehydrateRetryCount, 3, "三次失败耗尽预算");
    t.eq(st.rehydratePending, true, "仍保留待补");

    let sessionsReaddirCalls = 0;
    let snapshotCalls = 0;
    const sessionsDir = nodePath.join(home, "sessions");
    const originalReaddir = nodeFs.readdirSync;
    nodeFs.readdirSync = function countedReaddir(dirPath, ...args) {
      if (String(dirPath) === sessionsDir) sessionsReaddirCalls += 1;
      return originalReaddir.call(this, dirPath, ...args);
    };
    session.snapshotEvents = () => {
      snapshotCalls += 1;
      throw new Error("snapshot should not be called when retry throttled");
    };
    // 让 30s 本地日志索引缓存过期（5 分钟重试窗口仍有效）：若预算检查前先查日志，会重建索引并遍历 sessions/。
    engine.sessionLogIndexCache.clear();
    try {
      await ctx.emitRaw("session/event", session, userMessageEvent(13, "预算耗尽后的新事件"));
    } finally {
      nodeFs.readdirSync = originalReaddir;
    }
    st = engine.runtime.get(sid);
    const g = engine.graphs.get(sid);
    t.eq(sessionsReaddirCalls, 0, "预算耗尽后不得遍历 sessions/ 目录");
    t.eq(snapshotCalls, 0, "预算耗尽后不得调用宿主 snapshotEvents");
    t.eq(st.rehydrateRetryCount, 3, "节流期间不增加重试计数");
    t.ok(Number(g.historyPending) > 0, "待补标记保留");
    t.eq(nodeList(g).filter((n) => n.kind === "user").some((n) => n.seq === 13), true, "当前事件本身仍正常落账");
    clearFlushTimers(engine);
  });
};

tests["R27 错头/无头本地日志拒绝回放：不应用任何历史事件、保留待补并计入预算"] = async (t) => {
  await withHome("r27", async (home) => {
    const { Engine } = await loadEngine();
    const ctx = makeCtx();
    const warns = [];
    ctx.logger.warn = (m) => warns.push(String(m));
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });

    const sidA = "wrong-header-log";
    const fileA = nodePath.join(home, "sessions", "--proj--", `session-${sidA}`, "session.v4.jsonl.zstd");
    nodeFs.mkdirSync(nodePath.dirname(fileA), { recursive: true });
    const headerA = { type: "session", version: 4, id: "session-someone-else", cwd: "/tmp/fixture" };
    const framesA = [headerA, ...oldEvents().slice(0, 4)].map((e) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(e)}\n`, "utf8")));
    nodeFs.writeFileSync(fileA, Buffer.concat(framesA));
    await ctx.emitRaw("session/event", sessionStub(sidA, 10), userMessageEvent(9, "错头当前"));
    const gA = engine.graphs.get(sidA);
    const stA = engine.runtime.get(sidA);
    t.eq(nodeList(gA).filter((n) => n.kind === "user").map((n) => n.seq).join(","), "9", "错头日志一条历史用户事件都不能应用");
    t.eq(Object.keys(gA.edges).length, 0, "错头日志不能创建边");
    t.ok(Number(gA.historyPending) > 0, "错头日志保留待补");
    t.eq(stA.rehydrateRetryCount, 1, "错头计入重试预算");
    t.ok(warns.some((m) => m.includes("身份不匹配或缺失")), "记录身份拒绝警告");

    const sidB = "missing-header-log";
    const fileB = nodePath.join(home, "sessions", "--proj--", `session-${sidB}`, "session.v4.jsonl.zstd");
    nodeFs.mkdirSync(nodePath.dirname(fileB), { recursive: true });
    const framesB = oldEvents().slice(0, 4).map((e) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(e)}\n`, "utf8")));
    nodeFs.writeFileSync(fileB, Buffer.concat(framesB));
    await ctx.emitRaw("session/event", sessionStub(sidB, 10), userMessageEvent(9, "无头当前"));
    const gB = engine.graphs.get(sidB);
    const stB = engine.runtime.get(sidB);
    t.eq(nodeList(gB).filter((n) => n.kind === "user").map((n) => n.seq).join(","), "9", "无头日志也不能应用任何历史事件");
    t.eq(stB.rehydrateRetryCount, 1, "无头计入重试预算");
    t.ok(Number(gB.historyPending) > 0, "无头日志保留待补");
    clearFlushTimers(engine);
  });
};

tests["R28 扫描不完整不能当空历史；目录恢复可读后确认空历史并清预算"] = async (t) => {
  await withHome("r28", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "scan-incomplete-empty";
    const sessionsDir = nodePath.join(home, "sessions");
    nodeFs.mkdirSync(sessionsDir, { recursive: true });
    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    const originalReaddir = nodeFs.readdirSync;
    nodeFs.readdirSync = function injectedReaddir(dirPath, ...args) {
      if (String(dirPath) === sessionsDir) {
        const error = new Error("injected EACCES");
        error.code = "EACCES";
        throw error;
      }
      return originalReaddir.call(this, dirPath, ...args);
    };
    try {
      await ctx.emitRaw("session/event", sessionStub(sid, 10), userMessageEvent(9, "扫描失败时"));
    } finally {
      nodeFs.readdirSync = originalReaddir;
    }
    let g = engine.graphs.get(sid);
    let st = engine.runtime.get(sid);
    t.ok(Number(g.historyPending) > 0, "目录读不了时不能确认空历史");
    t.eq(st.rehydrated, false, "保持未恢复");
    t.eq(st.rehydrateRetryCount, 1, "扫描不完整计入预算");

    await ctx.emitRaw("session/event", sessionStub(sid, 11), userMessageEvent(10, "扫描恢复后"));
    g = engine.graphs.get(sid);
    st = engine.runtime.get(sid);
    t.eq(g.historyPending, undefined, "恢复可读且目录为空后确认空历史");
    t.eq(st.rehydrated, true, "标记已恢复");
    t.eq(st.rehydrateRetryCount, undefined, "确认后清零重试预算");
    t.eq(nodeList(g).filter((n) => n.kind === "user").map((n) => n.seq).join(","), "9,10", "当前事件正常保留");
    clearFlushTimers(engine);
  });
};

tests["R29 首个新事件是工具调用且历史缺失：重试补回历史后重接跨边界调用边并推进游标"] = async (t) => {
  await withHome("r29", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "cross-boundary-tool-edge";
    const logFile = writeLog(home, sid, oldEvents(), { dirName: sid });
    nodeFs.writeFileSync(logFile, Buffer.from("not-zstd-at-all", "utf8"));
    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: nodePath.join(home, "chess-context"), auto: false });
    const session = sessionStub(sid, 12);
    await ctx.emitRaw("session/event", session, noopToolCall(10, "c3"));
    let g = engine.graphs.get(sid);
    const edgeId = Object.keys(g.edges).find((id) => Number(g.edges[id]?.evidence?.start) === 10);
    t.ok(edgeId !== undefined, "历史缺失时当前工具调用先建边");
    t.eq(g.edges[edgeId].from, null, "无历史前驱时边 from 暂为空");
    t.eq(engine.runtime.get(sid).lastNodeId, null, "当前事件流尚无节点游标");

    writeLog(home, sid, oldEvents(), { dirName: sid });
    await ctx.emitRaw("session/event", sessionStub(sid, 13), noopToolResult(11, "c3"));
    g = engine.graphs.get(sid);
    const st = engine.runtime.get(sid);
    const agent9 = nodeList(g).find((n) => n.kind === "agent" && n.seq === 9);
    t.ok(agent9 !== undefined, "补回历史末尾的 step/end 节点");
    t.eq(g.edges[edgeId].from, agent9.id, "跨接管边界的工具调用边必须重接到补回的最后历史节点");
    t.eq(g.edges[edgeId].result, "success", "当前工具结果仍正常结算该边");
    t.eq(st.lastNodeId, agent9.id, "当前游标从空推进到最新历史节点，后续同步骤调用不再丢失前驱");
    t.eq(g.historyPending, undefined, "补历史完成后清待补标记");
    clearFlushTimers(engine);
  });
};

tests["R30 日志只覆盖前缀时保留待补；日志补齐后重试关闭待补"] = async (t) => {
  await withHome("r30-prefix-log", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "prefix-log-boundary";
    const root = nodePath.join(home, "chess-context");
    writeLog(home, sid, oldEvents().slice(0, 8), { dirName: sid });
    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: root, auto: false });
    await ctx.emitRaw("session/event", sessionStub(sid, 10), userMessageEvent(10, "当前问题"));
    let g = engine.graphs.get(sid);
    let st = engine.runtime.get(sid);
    t.eq(g.historyPending, 10, "日志只到 seq7、无法证明覆盖 cutoff10 时必须保留待补");
    t.eq(st.rehydratePending, true, "运行态保持待补");
    t.eq(nodeList(g).filter((n) => n.kind === "user").map((n) => n.seq).includes(2), true, "前缀候选仍可先编入已有历史");
    writeLog(home, sid, oldEvents(), { dirName: sid });
    await ctx.emitRaw("session/event", sessionStub(sid, 11), userMessageEvent(11, "日志补齐后"));
    g = engine.graphs.get(sid);
    st = engine.runtime.get(sid);
    t.eq(g.historyPending, undefined, "日志覆盖边界后重试成功关闭待补");
    t.eq(st.rehydratePending, false, "运行态不再待补");
    t.eq(nodeList(g).filter((n) => n.kind === "agent").some((n) => n.seq === 9), true, "完整日志补回末尾 step/end 节点");
    clearFlushTimers(engine);
  });
};

tests["R30 历史交接跨重启持久化：未结算历史调用与待收口边由新 Engine 继续结算"] = async (t) => {
  await withHome("r30-handoff-restart", async (home) => {
    const { Engine } = await loadEngine();
    const sid = "handoff-restart";
    const root = nodePath.join(home, "chess-context");
    writeLog(home, sid, oldEvents().slice(0, 8), { dirName: sid });
    const ctx = makeCtx();
    const engine = new Engine(ctx, { graphDir: root, auto: false });
    const session = sessionStub(sid, 9);
    await ctx.emitRaw("session/event", session, userMessageEvent(8, "接管后新事件"));
    const g1 = engine.graphs.get(sid);
    const pendingEdgeId = engine.runtime.get(sid).pendingEdges.get("c2");
    t.ok(pendingEdgeId !== undefined, "历史未结束调用 c2 已交给实时 keeper");
    t.ok(Array.isArray(g1.historyHandoffs) && g1.historyHandoffs.some((h) => h.callId === "c2"), "未结算历史调用写入图交接并随全量基线持久化");
    const flushed = engine.persist.flush({ id: sid, cwd: home }, g1, { full: true });
    t.eq(flushed.ok, true, `交接基线落盘应成功：${JSON.stringify(flushed)}`);
    clearFlushTimers(engine);

    const ctx2 = makeCtx();
    const engine2 = new Engine(ctx2, { graphDir: root, auto: false });
    await ctx2.emitRaw("session/event", sessionStub(sid, 10), noopToolResult(9, "c2"));
    let g2 = engine2.graphs.get(sid);
    t.eq(g2.edges[pendingEdgeId]?.result, "success", "重启后仍能把结果结算到已保存的历史交接边");
    t.eq(g2.edges[pendingEdgeId]?.evidence?.end, 9, "结果结束 seq 记录正确");
    await ctx2.emitRaw("session/event", sessionStub(sid, 11), { type: "step/end", seq: 10, data: { turn: 1, step: 2 } });
    g2 = engine2.graphs.get(sid);
    const agent10 = nodeList(g2).find((n) => n.kind === "agent" && n.seq === 10);
    t.ok(agent10 !== undefined, "重启后的 step/end 正常创建新状态节点");
    t.eq(g2.edges[pendingEdgeId]?.result, "success", "后续实时 step/end 不得覆盖已成功结算的结果");
    t.eq(g2.edges[pendingEdgeId]?.to, agent10?.id, "结果已结算的交接边由后续 step/end 正常绑定终点");
    t.eq(Array.isArray(g2.historyHandoffs) ? g2.historyHandoffs.length : 0, 0, "step/end 收口后清理历史交接记录");
    clearFlushTimers(engine2);
  });
};

// 能力探测：写日志夹具依赖 zlib.zstdCompressSync，回放读取依赖 zlib.zstdDecompressSync。
// 缺少任一能力时只跳过依赖 zstd 的用例；纯快照/空目录用例（R4/R9/R19/R28）继续运行。
const HAS_ZSTD = typeof zlib.zstdCompressSync === "function" && typeof zlib.zstdDecompressSync === "function";
if (!HAS_ZSTD) {
  const NO_ZSTD_PREFIXES = ["R4 ", "R9 ", "R19 ", "R28 "];
  for (const name of Object.keys(tests)) {
    if (NO_ZSTD_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    tests[name] = (t) => t.skip("当前 Node 运行时不具备 zstd 压缩/解压能力，跳过本地日志回放用例");
  }
}
